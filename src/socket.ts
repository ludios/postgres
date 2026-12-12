import net from "net";
import tls from "tls";
import type { Options } from "./index.ts";

/**
 * @param agent - the runtime's `navigator.userAgent`, or "" if it has none (Node.js before 21)
 * @returns whether the runtime's net.connect reads into the buffer of an `onread` option. Deno
 *          implements it from 2.8; before, a connection with it throws `Not implemented:
 *          LibuvStreamWrap.prototype.useUserBuffer`.
 */
export function reads_onread(agent: string) {
	const deno = /^Deno\/(\d+)\.(\d+)/.exec(agent);
	return (
		!agent ||
		agent.startsWith("Node.js") ||
		agent.startsWith("Bun") ||
		(deno !== null && +deno[1] * 1000 + +deno[2] >= 2008)
	);
}

const noop = (..._: any[]) => {},
	agent = (globalThis.navigator && globalThis.navigator.userAgent) || "",
	workers = agent.startsWith("Cloudflare-Workers"),
	onread_safe = reads_onread(agent),
	node = !agent || agent.startsWith("Node.js"),
	contexts = new WeakMap<
		object,
		{ values: tls.ConnectionOptions; secureContext: tls.SecureContext }
	>();

/**
 * A net.Socket as connect() sets it up, with the properties that the Socket class reads.
 * Cloudflare Workers imitate it (cf.ts).
 */
export type RawSocket = net.Socket & {
	/** Whether `onread` reads into one buffer that is reused, so that a chunk kept must be copied */
	shared?: boolean;
	/**
	 * Whether the socket carries TLS. The sockets of socket.ts and cf.ts set it; a socket of the
	 * application's leaves it unset, and says that it negotiated TLS itself with `negotiated`.
	 */
	secure?: boolean;
	/**
	 * Whether startup is to send no SSLRequest: a socket of the application's negotiated TLS
	 * itself (types/index.d.ts documents this), or cf.ts did (or the server refused it: `secure`
	 * says which)
	 */
	negotiated?: boolean;
	/**
	 * Whether the connection is to write nothing after a query that waited for its parameter types
	 * until that query is done, because the other end hangs when the query's Bind, Execute and Sync
	 * come together with the next query, as Cloudflare Hyperdrive does. Always on Cloudflare Workers.
	 */
	serial?: boolean;
	/** Called with each chunk that `onread` reads */
	ondata?: (x: Buffer) => void;
	getPeerCertificate?: tls.TLSSocket["getPeerCertificate"];
};

/**
 * Opens a socket to the server: the application's (`options.socket`), if it gives one.
 * @param track - called with a socket of our own as soon as it exists, before it has connected
 * @returns the socket, wrapped
 */
export async function open_socket(
	options: Options,
	host: string | null,
	port: number,
	track: (socket: RawSocket) => void = noop,
) {
	const raw = options.socket
		? await options.socket(options, host, port)
		: await connect(options, host, port, track);

	return new Socket(raw, host);
}

export function secure_options(ssl: Options["ssl"]) {
	return ssl === "require" || ssl === "allow" || ssl === "prefer"
		? workers
			? {}
			: { rejectUnauthorized: false }
		: typeof ssl === "object"
			? context(ssl)
			: {};
}

function context(ssl: tls.ConnectionOptions) {
	if (!node || ssl.secureContext || !ssl.ca) {
		return ssl;
	}

	const values = { ...ssl };
	let last = contexts.get(ssl);
	if (!last || !same(values, last.values)) {
		contexts.set(ssl, (last = { values, secureContext: tls.createSecureContext(values) }));
	}
	return { ...values, secureContext: last.secureContext };
}

/** @returns whether `a` and `b` have the same keys, with identical values */
function same(a: object, b: object) {
	const x = a as Record<string, unknown>,
		y = b as Record<string, unknown>;
	return [...Object.keys(x), ...Object.keys(y)].every((k) => x[k] === y[k]);
}

/**
 * @param options - the options of the pool
 * @returns whether a connection asks for TLS: when `ssl` is set, except over a Unix-domain socket,
 *          where libpq never asks for it, and the server always says no
 */
export const secured = (options: Options) => !!options.ssl && !options.path;

export const direct = (options: Options) => secured(options) && options.sslnegotiation === "direct";

function connect(
	options: Options,
	host: string | null,
	port: number,
	track: (socket: RawSocket) => void,
) {
	return new Promise<RawSocket>((resolve, reject) => {
		const tls_now = direct(options),
			plain = !secured(options),
			reads: net.OnReadOpts | false = (plain || tls_now) &&
				onread_safe &&
				options.onread && {
					buffer: Buffer.allocUnsafe(65536),
					// `b` is `buffer`, the Buffer above; true keeps the socket reading (false would pause it)
					callback: (n, b) => {
						socket.ondata?.((b as Buffer).subarray(0, n));
						return true;
					},
				},
			target: net.NetConnectOpts = options.path
				? { path: options.path }
				: { port, host: host ?? undefined };
		if (reads) {
			target.onread = reads;
		}
		const socket: RawSocket = tls_now
			? tls.connect({
					...target,
					servername: net.isIP(host || "") || options.path ? undefined : (host ?? undefined),
					...secure_options(options.ssl),
					ALPNProtocols: ["postgresql"],
				})
			: net.connect(target);
		track(socket);
		socket.shared = !!reads;
		socket.secure = tls_now;
		socket.ondata = noop;
		socket.once("error", reject);
		socket.once(tls_now ? "secureConnect" : "connect", () => {
			socket.off("error", reject);
			socket.setNoDelay(true);
			resolve(socket);
		});
	});
}

/**
 * A connected socket, as the startup and the connection use it: it calls `ondata`, `ondrain` and
 * `onclose` (one function each, which its user assigns), and can put TLS on itself
 */
export class Socket {
	ondata = noop;
	ondrain = noop;
	/** Called once, when the socket has closed or failed, with its first error; null if it had none */
	onclose = noop;
	/** The net.Socket, or (since upgrade()) the TLSSocket on it */
	#socket: RawSocket;
	readonly #host: string | null;
	readonly #serial: boolean;
	#closed = false;
	#failure: Error | null = null;
	/** Whether upgrade() has put TLS on the socket */
	#upgraded = false;

	/**
	 * @param socket - a connected socket
	 * @param host - the server's host, which upgrade() checks the certificate against; null for a
	 *   Unix socket
	 */
	constructor(socket: RawSocket, host: string | null) {
		this.#socket = socket;
		this.#host = host;
		// Read before upgrade() puts a TLSSocket, which doesn't have it, in place of `socket`
		this.#serial = workers || socket.serial === true;
		if (socket.shared) {
			socket.ondata = this.#data;
		}
		this.#listen();
	}

	get raw() {
		return this.#socket;
	}

	get closed() {
		return this.#closed;
	}

	get shared() {
		return this.#socket.shared === true;
	}

	get negotiated() {
		return this.#socket.secure === true || this.#socket.negotiated === true;
	}

	get serial() {
		return this.#serial;
	}

	/**
	 * Whether the socket carries TLS: since upgrade(), as `secure` says, or (a socket of the
	 * application's, which says nothing in `secure`) as `negotiated` says
	 */
	get encrypted() {
		const socket = this.#socket;
		return (
			this.#upgraded || (socket.secure !== undefined ? socket.secure : socket.negotiated === true)
		);
	}

	/** Whether upgrade() put the TLS on the socket, so the TLS options say how the certificate was checked */
	get upgraded() {
		return this.#upgraded;
	}

	/** @returns the server's certificate, in DER; null if the socket has none */
	certificate() {
		const socket = this.#socket,
			cert = typeof socket.getPeerCertificate === "function" && socket.getPeerCertificate();
		return (cert && cert.raw) || null;
	}

	/** @returns whether the caller may write more now: false once closed, or until `ondrain` is called */
	write(chunk: Buffer | string) {
		return !this.#closed && this.#socket.write(chunk);
	}

	/**
	 * Puts TLS on the socket.
	 * @param options - the TLS options, which override the host and the server name
	 * @returns this socket, once the TLS handshake is done
	 */
	upgrade(options: tls.ConnectionOptions = {}) {
		return new Promise<Socket>((resolve, reject) => {
			this.#unlisten();
			const host = this.#host,
				secure = tls.connect({
					socket: this.#socket,
					// The name to check the certificate against when `servername` is left out, as for an IP
					host: host ?? undefined,
					servername: net.isIP(host || "") ? undefined : (host ?? undefined),
					...options,
				});
			const ready = () => {
				secure.off("error", fail);
				this.#socket = secure;
				this.#upgraded = true;
				this.#listen();
				resolve(this);
			};
			const fail = (err: Error) => {
				secure.off("secureConnect", ready);
				reject(err);
			};
			secure.once("secureConnect", ready);
			secure.once("error", fail);
		});
	}

	pause() {
		return this.#socket.pause();
	}

	resume() {
		return this.#socket.resume();
	}

	ref() {
		return this.#socket.ref && this.#socket.ref();
	}

	unref() {
		return this.#socket.unref && this.#socket.unref();
	}

	end(chunk?: Buffer | string) {
		if (!this.#closed) {
			if (chunk) {
				this.#socket.end(chunk);
			} else {
				this.#socket.end();
			}
		}
	}

	/** @param reason - the error that `onclose` gets, unless the socket had an error before */
	destroy(reason?: Error) {
		if (reason && !this.#failure) {
			this.#failure = reason;
		}
		this.#socket.destroy();
	}

	/** @param seconds - how long the socket idles before TCP keepalive probes it; null or 0 changes nothing */
	keep_alive(seconds: number | null) {
		if (seconds && this.#socket.setKeepAlive) {
			this.#socket.setKeepAlive(true, 1000 * seconds);
		}
	}

	#listen() {
		this.#socket.on("data", this.#data);
		this.#socket.on("drain", this.#drain);
		this.#socket.on("error", this.#error);
		this.#socket.on("close", this.#close);
	}

	#unlisten() {
		this.#socket.off("data", this.#data);
		this.#socket.off("drain", this.#drain);
		this.#socket.off("error", this.#error);
		this.#socket.off("close", this.#close);
	}

	// The four listeners are fields, so that #unlisten() removes the functions that #listen() added
	readonly #data = (buffer: Buffer) => {
		this.ondata(buffer);
	};

	readonly #drain = () => {
		this.ondrain();
	};

	readonly #error = (err: Error) => {
		if (!this.#failure) {
			this.#failure = err;
		}
		this.#socket.destroy();
		this.#close();
	};

	readonly #close = () => {
		if (this.#closed) {
			return;
		}

		this.#closed = true;
		this.onclose(this.#failure);
	};
}
