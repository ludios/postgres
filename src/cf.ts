import { connect } from "cloudflare:sockets";
import type { Socket } from "cloudflare:sockets";
import { EventEmitter } from "node:events";
import { Buffer } from "node:buffer";
import postgres, { PostgresError } from "./index.ts";
import { Errors, throw_on_casing_transforms } from "./errors.ts";
import { secured, direct } from "./socket.ts";
import type { RawSocket } from "./socket.ts";
import type { Options } from "./index.ts";

export default function Postgres(
	a?: string | Record<string, unknown>,
	b?: Record<string, unknown>,
) {
	return typeof a === "string" || !a ? postgres(a, { socket, ...b }) : postgres({ socket, ...a });
}

Object.assign(Postgres, postgres);
throw_on_casing_transforms(Postgres);

export { PostgresError };

export async function socket(options: Options, host: string, port: number): Promise<RawSocket> {
	if (direct(options)) {
		throw Errors.generic(
			"SSL_NEGOTIATION_NOT_SUPPORTED",
			"sslnegotiation: direct needs ALPN, which Cloudflare Workers sockets do not offer",
		);
	}

	const tls = secured(options);
	let raw = connect(
		{ hostname: host, port },
		{ secureTransport: tls ? "starttls" : "off", allowHalfOpen: false },
	);
	await raw.opened;

	let secure = false;
	if (tls) {
		const writer = raw.writable.getWriter(),
			reader = raw.readable.getReader();
		await writer.write(ssl_request);
		const { value, done } = await reader.read();
		writer.releaseLock();
		reader.releaseLock();

		if (done) {
			throw Errors.connection("CONNECTION_CLOSED", options, host, port);
		}

		if (value[0] === 83) {
			raw = raw.startTls();
			await raw.opened;
			secure = true;
		} else if (options.ssl !== "prefer" && options.ssl !== "allow") {
			raw.close().catch(() => {});
			throw Errors.generic("SSL_NOT_SUPPORTED", "The server does not support SSL connections");
		}
	}

	// A Stream has what the Socket class (socket.ts) reads of a net.Socket
	return new Stream(raw, secure, host, port) as unknown as RawSocket;
}

const ssl_request = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]),
	chunk = 16384;

/**
 * A Cloudflare Workers socket that looks like a net.Socket, as far as the Socket class (socket.ts)
 * reads one: it emits "data", "drain", "error" and "close"
 */
class Stream extends EventEmitter {
	/** Whether the socket carries TLS */
	readonly secure: boolean;
	readonly negotiated = true;
	// Hyperdrive hangs on a query that comes together with the rest of a described one
	readonly serial = true;
	destroyed = false;
	readonly #raw: Socket;
	readonly #host: string;
	readonly #port: number;
	readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
	readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
	#paused = false;
	/** Resumes #read(), while it waits because the stream is paused */
	#wake: (() => void) | null = null;
	#closed = false;
	/** How many writes the socket has not finished */
	#pending = 0;
	/** Whether the server has sent anything, or the socket doesn't carry TLS: see #handshake() */
	#answered: boolean;

	/**
	 * @param raw - the open socket, after its TLS upgrade (if any)
	 * @param secure - whether `raw` carries TLS
	 * @param host - the server's host, for an error's message
	 * @param port - the server's port, for an error's message
	 */
	constructor(raw: Socket, secure: boolean, host: string, port: number) {
		super();
		this.secure = secure;
		this.#raw = raw;
		this.#host = host;
		this.#port = port;
		this.#writer = raw.writable.getWriter();
		this.#reader = raw.readable.getReader();
		this.#answered = !secure;
		void this.#read();
	}

	/**
	 * Writes `data`, in pieces of at most `chunk` bytes.
	 * @returns whether the caller may write more now; if not, it is to wait for "drain"
	 */
	write(data: Buffer) {
		if (this.#closed) {
			return false;
		}

		for (let i = 0; i < data.length; i += chunk) {
			this.#pending++;
			this.#writer.write(data.subarray(i, i + chunk)).then(this.#written, this.#fail);
		}
		return this.#pending < 16;
	}

	/** Writes `data`, if given, and then closes the socket's writing side. */
	end(data?: Buffer) {
		if (data) {
			this.write(data);
		}
		this.#writer.close().catch(() => {});
	}

	destroy() {
		this.destroyed = true;
		this.#raw.close().catch(() => {});
		this.#finish();
	}

	pause() {
		this.#paused = true;
	}

	resume() {
		this.#paused = false;
		if (this.#wake) {
			this.#wake();
			this.#wake = null;
		}
	}

	setKeepAlive() {}

	setNoDelay() {}

	// The two handlers of each write's promise are fields, so that every write shares them
	readonly #written = () => {
		if (--this.#pending === 0) {
			this.emit("drain");
		}
	};

	readonly #fail = (error: unknown) => {
		if (!this.#closed) {
			this.emit("error", this.#handshake(error));
		}
		this.destroy();
	};

	#resumed() {
		return new Promise<void>((r) => (this.#wake = r));
	}

	async #read() {
		try {
			while (true) {
				if (this.#paused) {
					await this.#resumed();
				}
				const { value, done } = await this.#reader.read();

				if (done) {
					break;
				}

				this.#answered = true;
				this.emit("data", Buffer.from(value.buffer, value.byteOffset, value.byteLength));
			}
		} catch (error) {
			if (!this.#closed) {
				this.emit("error", this.#handshake(error));
			}
		}
		this.#finish();
	}

	#finish() {
		if (this.#closed) {
			return;
		}

		if (!this.#answered && !this.destroyed) {
			this.emit("error", this.#handshake());
		}
		this.#closed = true;
		this.emit("close");
	}

	/**
	 * @param error - what failed, if something did
	 * @returns the error to emit: `error`, if the server has sent something already; otherwise
	 *   TLS_HANDSHAKE_FAILED, with `error` as its cause
	 */
	#handshake(error?: unknown) {
		if (this.#answered) {
			return error;
		}

		this.#answered = true;

		return Object.assign(
			Errors.generic(
				"TLS_HANDSHAKE_FAILED",
				"The TLS connection to " +
					this.#host +
					":" +
					this.#port +
					" was lost before the server answered. " +
					"Workers could not complete the TLS handshake, most often because the server certificate is not trusted by a public CA",
			),
			{ cause: error },
		);
	}
}
