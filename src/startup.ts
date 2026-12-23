import crypto from "crypto";
import fs from "fs";
import * as p from "./protocol.ts";
import type { Backend } from "./protocol.ts";
import { open_socket, secured, secure_options } from "./socket.ts";
import type { RawSocket, Socket } from "./socket.ts";
import type { Options } from "./index.ts";
import { Errors } from "./errors.ts";
import { guarded, log, notice as log_notice, once, reason, target, tls_refused } from "./log.ts";
import {
	channels,
	active,
	start as trace_start,
	finish as trace_finish,
	user_name,
} from "./diagnostics.ts";

const R = 82,
	S = 83,
	K = 75,
	E = 69,
	N = 78,
	D = 68,
	Z = 90;

/**
 * Lets the pool stop its open() calls: each function in `attempts` gives up one attempt in progress,
 * and destroys its socket, also one that hasn't connected yet (but one that `options.socket` still
 * has to return is destroyed only then). If `aborted` is true by then, open() doesn't go on to
 * another host.
 */
export type Signal = { aborted: boolean; attempts: Set<() => void> };

function unsupported(type: number) {
	throw Errors.generic(
		"AUTH_TYPE_NOT_IMPLEMENTED",
		"Authentication type " + type + " is not supported",
	);
}

function unbound(why: string) {
	return Errors.generic("CHANNEL_BINDING_REQUIRED", "channel_binding is require, but " + why);
}

/** The hash of a certificate's signature algorithm, by the algorithm's OID (as hex) */
const signatures: Record<string, string> = {
	"2a864886f70d010104": "sha256",
	"2a864886f70d010105": "sha256",
	"2a864886f70d01010e": "sha224",
	"2a864886f70d01010b": "sha256",
	"2a864886f70d01010c": "sha384",
	"2a864886f70d01010d": "sha512",
	"2a8648ce3d0401": "sha256",
	"2a8648ce3d040301": "sha224",
	"2a8648ce3d040302": "sha256",
	"2a8648ce3d040303": "sha384",
	"2a8648ce3d040304": "sha512",
	"2a8648ce380403": "sha256",
	"608648016503040302": "sha256",
};

/** The hash of a digest algorithm, by the algorithm's OID (as hex), for RSA-PSS signatures */
const digests: Record<string, string> = {
	"2b0e03021a": "sha256",
	"608648016503040201": "sha256",
	"608648016503040202": "sha384",
	"608648016503040203": "sha512",
	"608648016503040204": "sha224",
};

function der(x: Buffer, start: number) {
	let length = x[start + 1],
		body = start + 2;

	if (length & 0x80) {
		const n = length & 0x7f;
		length = 0;
		for (let i = 0; i < n; i++) {
			length = length * 256 + x[body + i];
		}
		body += n;
	}

	if (body + length > x.length) {
		throw new Error("Truncated certificate");
	}

	return { start, body, end: body + length };
}

function signature_algorithm(x: Buffer) {
	const certificate = der(x, 0),
		tbs = der(x, certificate.body),
		algorithm = der(x, tbs.end),
		oid = der(x, algorithm.body),
		name = x[oid.start] === 0x06 && x.toString("hex", oid.body, oid.end);

	if (name !== "2a864886f70d01010a") {
		return name ? signatures[name] : undefined;
	}

	if (oid.end >= algorithm.end) {
		return "sha256";
	}

	const params = der(x, oid.end),
		first = params.body < params.end && der(x, params.body);

	if (!first || x[first.start] !== 0xa0) {
		return "sha256";
	}

	const hash = der(x, der(x, first.body).body);
	return digests[x.toString("hex", hash.body, hash.end)];
}

function endpoint(certificate: Buffer) {
	try {
		const x = Buffer.from(certificate),
			algorithm = signature_algorithm(x);
		return algorithm ? crypto.createHash(algorithm).update(x).digest() : null;
	} catch {
		return null;
	}
}

function md5(x: crypto.BinaryLike) {
	return crypto.createHash("md5").update(x).digest("hex");
}

function hmac(key: crypto.BinaryLike, x: crypto.BinaryLike) {
	return crypto.createHmac("sha256", key).update(x).digest();
}

function sha256(x: crypto.BinaryLike) {
	return crypto.createHash("sha256").update(x).digest();
}

function xor(a: Buffer, b: Buffer) {
	const x = Buffer.allocUnsafe(a.length);
	for (let i = 0; i < a.length; i++) {
		x[i] = a[i] ^ b[i];
	}
	return x;
}

/** The salted passwords of SCRAM, by the hash of the password, the salt and the iterations */
const salted = new Map<string, Buffer>();

/**
 * The client's side of one connection's authentication: answers each authentication message of the
 * server, and knows whether the server has accepted the client
 */
class Auth {
	readonly #user: string;
	readonly #pass: Options["pass"];
	readonly #binding: Options["channel_binding"];
	readonly #socket: Socket;
	// The client nonce of SCRAM, made now, as one authentication needs at most one
	readonly #nonce = crypto.randomBytes(18).toString("base64");
	#signature: string | undefined;
	#verified = true;
	#bound: Buffer | false = false;
	#header = "n,,";
	/** Whether the server has accepted the authentication, and the client has accepted the server's */
	authenticated = false;
	/**
	 * The method that the server asked for: "cleartext", "md5", "scram-sha-256" or
	 * "scram-sha-256-plus"; or "not asked", while the server has asked for none (as with trust,
	 * peer and certificate authentication)
	 */
	method = "not asked";

	/**
	 * @param user - the role to log in as
	 * @param pass - the password, or a function that gives it
	 * @param binding - the `channel_binding` option
	 * @param socket - the connection's socket, whose certificate SCRAM's channel binding hashes
	 */
	constructor({
		user,
		pass,
		binding,
		socket,
	}: {
		user: string;
		pass: Options["pass"];
		binding: Options["channel_binding"];
		socket: Socket;
	}) {
		this.#user = user;
		this.#pass = pass;
		this.#binding = binding;
		this.#socket = socket;
	}

	/**
	 * Starts SCRAM: chooses a mechanism of those that the server offers.
	 * @param x - AuthenticationSASL
	 * @returns the SASLInitialResponse
	 */
	#start(x: Buffer) {
		const offered = x.toString("utf8", 9).split("\0"),
			certificate =
				this.#binding !== "disable" &&
				this.#socket &&
				this.#socket.certificate &&
				this.#socket.certificate(),
			hash = certificate && endpoint(certificate),
			plus = !!hash && offered.includes("SCRAM-SHA-256-PLUS");

		if (this.#binding === "require" && !plus) {
			throw unbound(
				offered.includes("SCRAM-SHA-256-PLUS")
					? "the server certificate could not be hashed for it"
					: "the server did not offer it",
			);
		}

		if (!plus && !offered.includes("SCRAM-SHA-256")) {
			throw Errors.generic(
				"SASL_MECHANISM_NOT_SUPPORTED",
				"The server offered no supported SASL mechanism",
			);
		}

		this.#header = plus ? "p=tls-server-end-point,," : hash ? "y,," : "n,,";
		this.#bound = plus ? hash : false;
		this.#verified = false;
		this.method = plus ? "scram-sha-256-plus" : "scram-sha-256";
		return p.SASL(
			plus ? "SCRAM-SHA-256-PLUS" : "SCRAM-SHA-256",
			this.#header + "n=*,r=" + this.#nonce,
		);
	}

	/**
	 * @param x - AuthenticationSASLContinue, with the server's nonce, salt and iteration count
	 * @returns the SASLResponse, with the client's proof that it knows the password
	 */
	#proceed(x: Buffer, password_text: string) {
		const res = x
				.toString("utf8", 9)
				.split(",")
				.reduce<Record<string, string>>((acc, attr) => {
					acc[attr[0]] = attr.slice(2);
					return acc;
				}, {}),
			key = sha256(password_text + "\0" + res.s + "\0" + res.i).toString("base64");

		if (!res.r.startsWith(this.#nonce)) {
			throw Errors.generic(
				"SASL_NONCE_MISMATCH",
				"The server nonce does not start with the client nonce",
			);
		}

		let salted_password = salted.get(key);
		if (salted_password === undefined) {
			if (salted.size >= 64) {
				for (const oldest of salted.keys()) {
					salted.delete(oldest);
					break;
				}
			}
			salted_password = crypto.pbkdf2Sync(
				password_text,
				Buffer.from(res.s, "base64"),
				+res.i,
				32,
				"sha256",
			);
			salted.set(key, salted_password);
		}

		const client_key = hmac(salted_password, "Client Key"),
			channel = (
				this.#bound
					? Buffer.concat([Buffer.from(this.#header), this.#bound])
					: Buffer.from(this.#header)
			).toString("base64"),
			auth =
				"n=*,r=" +
				this.#nonce +
				",r=" +
				res.r +
				",s=" +
				res.s +
				",i=" +
				res.i +
				",c=" +
				channel +
				",r=" +
				res.r;

		this.#signature = hmac(hmac(salted_password, "Server Key"), auth).toString("base64");
		return p.SASLResponse(
			"c=" +
				channel +
				",r=" +
				res.r +
				",p=" +
				xor(client_key, hmac(sha256(client_key), auth)).toString("base64"),
		);
	}

	/**
	 * Checks the server's proof that it knows the password too; throws if it is wrong.
	 * @param x - AuthenticationSASLFinal
	 */
	#finish(x: Buffer): null {
		if (!this.#signature || x.toString("utf8", 9).split("\0", 1)[0].slice(2) !== this.#signature) {
			throw Errors.generic(
				"SASL_SIGNATURE_MISMATCH",
				"The server did not return the correct signature",
			);
		}

		this.#verified = true;
		return null;
	}

	/**
	 * Accepts AuthenticationOk; throws if the server ended SCRAM without its proof, or if the channel
	 * binding that the options require was not done.
	 */
	#ok(): null {
		if (!this.#verified) {
			throw Errors.generic(
				"SASL_SIGNATURE_MISMATCH",
				"The server ended SCRAM authentication without proving it knows the password",
			);
		}

		if (this.#binding === "require" && !this.#bound) {
			throw unbound("the server authenticated without it");
		}

		this.authenticated = true;
		return null;
	}

	#password() {
		// A local, so that the application's function is not called with this object as its `this`
		const pass = this.#pass;
		return Promise.resolve(typeof pass === "function" ? pass() : pass);
	}

	/**
	 * @param x - an authentication message of the server
	 * @returns the message that answers it; null if the server's message doesn't need an answer
	 */
	async respond(x: Buffer) {
		const type = x.readInt32BE(5);
		if ((type === 3 || type === 5) && this.#binding === "require") {
			throw unbound(
				"the server asked for " + (type === 3 ? "a cleartext" : "an MD5") + " password",
			);
		}

		if (type === 3) {
			this.method = "cleartext";
			return p.Password(await this.#password());
		}
		if (type === 5) {
			this.method = "md5";
			return p.Password(
				"md5" +
					md5(
						Buffer.concat([
							Buffer.from(md5((await this.#password()) + this.#user)),
							x.subarray(9, 13),
						]),
					),
			);
		}
		return type === 0
			? this.#ok()
			: type === 10
				? this.#start(x)
				: type === 11
					? this.#proceed(x, await this.#password())
					: type === 12
						? this.#finish(x)
						: unsupported(type);
	}
}

function split(line: string) {
	const fields: string[] = [];
	let field = "";
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === "\\" && i + 1 < line.length) {
			field += line[++i];
		} else if (c === ":" && fields.length < 4) {
			fields.push(field);
			field = "";
		} else {
			field += c;
		}
	}
	fields.push(field);
	return fields;
}

/**
 * @param options - the options of the pool, with the password file in `passfile`
 * @returns the password that the file gives for the connection, or null if the file gives none, is
 *   missing, is not a file, or (except on Windows) lets other users access it, as libpq refuses it
 */
function pgpass(
	options: Options,
	host: string | null,
	port: number,
	database: string,
	user: string,
) {
	const file = options.passfile;
	if (!file) {
		return null;
	}

	let text: string;
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile()) {
			return null;
		}
		if (process.platform !== "win32" && stat.mode & 0o077) {
			if (once(options, "pgpass")) {
				log.pool.warn(
					"ignoring password file {file}: its mode {mode} gives group or others access; it should be 0600 or stricter",
					{ file, mode: (stat.mode & 0o777).toString(8).padStart(4, "0") },
				);
			}
			return null;
		}
		text = fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
	const wanted = [host, String(port), database, user];
	for (const line of text.split(/\r?\n/)) {
		const fields = line && line[0] !== "#" ? split(line) : [];
		if (fields.length === 5 && wanted.every((x, i) => fields[i] === "*" || fields[i] === x)) {
			return fields[4];
		}
	}
	return null;
}

async function negotiate(socket: Socket, options: Options) {
	if (!secured(options) || socket.negotiated) {
		return;
	}

	const ssl = options.ssl,
		tls = secure_options(ssl);

	if (options.sslnegotiation === "direct") {
		await socket.upgrade({ ...tls, ALPNProtocols: ["postgresql"] });
		return;
	}

	const answer = new Promise<number>((r) => (socket.ondata = (x: Buffer) => r(x[0])));
	socket.write(p.SSLRequest());

	if ((await answer) === S) {
		await socket.upgrade(tls);
		return;
	}

	if (ssl !== "prefer" && ssl !== "allow") {
		throw Errors.generic("SSL_NOT_SUPPORTED", "The server does not support SSL connections");
	}
}

/**
 * Sends a CancelRequest over a new connection to the server at `host` and `port`,
 * and waits for the server to close that connection.
 *
 * @param pid the process ID of the backend whose statement to cancel
 * @param secret that backend's secret key, from its BackendKeyData
 * @returns a promise that resolves once the server has closed the connection,
 *   and rejects if the CancelRequest could not be sent, or with CONNECT_TIMEOUT
 *   after `connect_timeout` seconds, when the CancelRequest may still reach the
 *   server
 */
function cancel(options: Options, host: string | null, port: number, { pid, secret }: Backend) {
	const { setTimeout, clearTimeout } = options.timers;

	return new Promise<void>((resolve, reject) => {
		// The socket, once connected; the raw socket while it connects
		let opened: Socket | null = null,
			raw: RawSocket | null = null,
			settled = false;
		const timer =
			options.connect_timeout &&
			setTimeout(
				() => settle(Errors.connection("CONNECT_TIMEOUT", options, host, port)),
				options.connect_timeout * 1000,
			);

		send().then(
			() => settle(null),
			(error) => settle(error),
		);

		async function send() {
			const socket = await open_socket(options, host, port, (x) => (raw = x));
			opened = socket;
			// Before the CancelRequest is written, a close means that it never will be
			socket.onclose = (error) =>
				settle(
					error && error.code ? error : Errors.connection("CONNECTION_CLOSED", options, host, port),
				);
			if (!settled) {
				await negotiate(socket, options);
			}
			// The timeout or a close may have settled the request meanwhile; then send nothing
			if (settled) {
				socket.destroy();
				return;
			}
			// A socket from options.socket may still be connecting, so an error here can also mean
			// that the CancelRequest never left
			await new Promise<void>((closed, failed) => {
				socket.onclose = (error) => {
					if (error) {
						failed(error);
					} else {
						closed();
					}
				};
				socket.end(p.Cancel(pid, secret));
			});
		}

		function settle(error: Error | null) {
			if (settled) {
				return;
			}
			settled = true;
			if (timer) {
				clearTimeout(timer);
			}
			if (!error) {
				resolve();
				return;
			}
			if (opened) {
				opened.destroy();
			} else if (raw) {
				raw.destroy();
			}
			reject(error);
		}
	});
}

/** A connection that is ready for queries, as attempt() resolves it */
export type Ready = {
	socket: Socket;
	/** What the socket had read after ReadyForQuery, which the connection's frames get first */
	rest: Buffer;
	/** The backend's key data; null if the server sent none before ReadyForQuery (PostgreSQL always does) */
	backend: Backend | null;
	/** The server's ParameterStatus values, by name */
	parameters: Record<string, string>;
	/** The transaction status of ReadyForQuery: "I", "T" or "E" */
	status: string;
	attributes: { readOnly: boolean; standby: boolean };
	host: string | null;
	port: number;
	/** The index of the host (in `options.host`) that the connection went to; open() sets it */
	index?: number;
	/** Sends a cancel request for the connection's backend */
	cancel: () => ReturnType<typeof cancel>;
	/** How long the attempt took, from before the socket connected to ReadyForQuery, in ms */
	elapsed: number;
	/** How the server authenticated the connection: Auth's `method` */
	auth: string;
	/**
	 * "verified" (TLS, and the certificate checked), "unverified" (TLS, but not checked), "on"
	 * (TLS by a socket of the application's, which checks as it likes) or "off"
	 */
	tls: string;
};

function attempt(options: Options, host: string | null, port: number, signal: Signal) {
	const { setTimeout, clearTimeout, now } = options.timers,
		since = now(),
		where = target(options, host, port),
		fail = (code: string) => Errors.connection(code, options, host, port);

	return new Promise<Ready>((resolve, reject) => {
		const timer =
			options.connect_timeout &&
			setTimeout(() => give_up(fail("CONNECT_TIMEOUT")), options.connect_timeout * 1000);
		// See let_go()
		if (timer && options.unref_sockets && typeof timer.unref === "function") {
			timer.unref();
		}

		// The socket, once connected; the raw socket while it connects
		let opened: Socket | null = null,
			raw: RawSocket | null = null,
			settled = false;

		signal.attempts.add(abort);
		session().then(fulfil, give_up);

		/** @returns whether the attempt was still unsettled: then it is settled now, and its timer cleared */
		function settle() {
			if (settled) {
				return false;
			}
			settled = true;
			if (timer) {
				clearTimeout(timer);
			}
			signal.attempts.delete(abort);
			return true;
		}

		function fulfil(ready: Ready) {
			if (!settle()) {
				return;
			}
			ready.socket.onclose = () => {};
			resolve(ready);
		}

		function give_up(error: Error) {
			if (!settle()) {
				return;
			}
			destroy();
			reject(error);
		}

		function abort() {
			give_up(fail("CONNECTION_DESTROYED"));
		}

		/**
		 * With `unref_sockets`, has the attempt's socket not keep the process alive, since the pool also
		 * makes attempts that nobody waits for; whoever waits for the connection keeps it alive. This
		 * counts from when the socket has connected: a pending connect() keeps the process alive
		 * anyway, and Node may replace the socket's handle until then, to try the host's next address.
		 */
		function let_go(x: RawSocket) {
			if (!options.unref_sockets || typeof x.unref !== "function") {
				return;
			}
			if (x.connecting) {
				x.once("connect", () => x.unref());
			} else {
				x.unref();
			}
		}

		/** Destroys the socket, or the raw socket that is still connecting */
		function destroy() {
			if (opened) {
				opened.destroy();
			} else if (raw) {
				raw.destroy();
			}
		}

		async function session() {
			const socket = await open_socket(options, host, port, (x) => {
				raw = x;
				// Now, as open_socket() returns a direct TLS socket only after the handshake
				let_go(x);
			});
			opened = socket;
			if (settled) {
				socket.destroy();
				throw fail("CONNECTION_DESTROYED");
			}

			socket.onclose = (error) => give_up(error && error.code ? error : fail("CONNECTION_CLOSED"));
			if (options.socket) {
				let_go(socket.raw);
			}
			socket.keep_alive(options.keep_alive);
			await negotiate(socket, options);
			if (secured(options) && !socket.encrypted) {
				tls_refused(options, host, port);
			}
			const user = typeof options.user === "function" ? await options.user() : options.user;
			return startup(socket, user, options.database || user);
		}

		function startup(socket: Socket, user: string, database: string) {
			return new Promise<Ready>((succeed, refuse) => {
				const stored = () =>
						pgpass(options, options.path ? "localhost" : host, port, database, user) || "",
					auth = new Auth({
						user,
						pass: options.pass || stored,
						binding: options.channel_binding,
						socket,
					}),
					parameters: Record<string, string> = {},
					// Only refused: the attempt destroys the socket once it has settled with the error. A
					// socket destroyed first may close at once (as on Cloudflare Workers), which settles the
					// attempt with CONNECTION_CLOSED instead
					frames = new p.Frames(frame, false, refuse),
					rows: string[] = [];

				let probing = false,
					status: string | null = null,
					backend: Backend | null = null,
					authing: Promise<unknown> = Promise.resolve();

				socket.ondata = (x) => frames.push(x);
				socket.write(p.Startup({ user, database, client_encoding: "UTF8", ...options.connection }));

				function frame(type: number, x: Buffer, start: number, end: number) {
					try {
						if (type === R) {
							authenticate(Buffer.from(x.subarray(start, end)));
						} else if (type === S) {
							const [k, v] = p.parameter_status(x, start);
							parameters[k] = v;
						} else if (type === K) {
							backend = p.backend_key_data(x, start);
						} else if (type === E) {
							refuse(Errors.postgres(p.error(x, start, end)));
						} else if (type === N) {
							notice(p.error(x, start, end));
						} else if (type === D) {
							rows.push(x.toString("utf8", start + 11, start + 11 + x.readInt32BE(start + 7)));
						} else if (type === Z) {
							once_authenticated(p.ready_for_query(x, start), Buffer.from(x.subarray(end)));
						}
					} catch (error) {
						refuse(error);
					}
				}

				function notice(x: Record<string, string>) {
					if (options.onnotice) {
						guarded(
							log.connection,
							"onnotice handler threw during the startup of a connection to {target}",
							{ target: where },
							options.onnotice,
							x,
						);
					} else if (options.onnotice !== false) {
						log_notice(x, "from {target} during startup", { target: where });
					}
				}

				function authenticate(x: Buffer) {
					// Not over a Unix-domain socket, which crosses no network
					if (
						x.readInt32BE(5) === 3 &&
						!socket.encrypted &&
						!options.path &&
						once(options, "cleartext")
					) {
						log.pool.warn(
							"{target} asked for the password in cleartext over an unencrypted connection; sending it",
							{ target: where },
						);
					}
					authing = authing
						.then(() => auth.respond(x))
						.then((reply) => reply && socket.write(reply));
					authing.catch(refuse);
				}

				function once_authenticated(x: string, rest: Buffer) {
					authing.then(
						() => ready(x, rest),
						() => {},
					);
				}

				function ready(x: string, rest: Buffer) {
					if (!auth.authenticated) {
						refuse(
							Errors.generic(
								"AUTHENTICATION_INCOMPLETE",
								"The server was ready before it accepted the authentication",
							),
						);
						return;
					}

					status = x;
					const known =
						"in_hot_standby" in parameters && "default_transaction_read_only" in parameters;

					if (options.target_session_attrs && !known && !probing) {
						probing = true;
						socket.write(
							p.Query("show transaction_read_only; select pg_catalog.pg_is_in_recovery()"),
						);
						return;
					}

					// Holds what arrives until the connection takes the socket over, instead of pausing
					// the socket: node:tls in Deno (2.1 at least) corrupts what it reads after a pause and a
					// resume (#1346). A chunk is copied, since `onread` may reuse its buffer.
					const later: Buffer[] = [];
					frames.pause();
					socket.ondata = (chunk) => later.push(Buffer.from(chunk));
					succeed({
						socket,
						get rest() {
							return later.length ? Buffer.concat([rest, ...later]) : rest;
						},
						backend,
						parameters,
						status,
						attributes: {
							readOnly: (known ? parameters.default_transaction_read_only : rows[0]) === "on",
							standby: known ? parameters.in_hot_standby === "on" : rows[1] === "t",
						},
						host,
						port,
						cancel: () => (backend ? cancel(options, host, port, backend) : Promise.resolve()),
						elapsed: now() - since,
						auth: auth.method,
						// TLS that the library put on the socket, it checked as the TLS options say; TLS that a
						// socket of the application's brought (Cloudflare Workers give one), it knows nothing of
						tls: !socket.encrypted
							? "off"
							: !socket.upgraded && options.socket
								? "on"
								: (secure_options(options.ssl) as { rejectUnauthorized?: boolean })
											.rejectUnauthorized === false
									? "unverified"
									: "verified",
					});
				}
			});
		}
	});
}

function traced(options: Options, host: string | null, port: number, signal: Signal) {
	const t = channels.connect;
	if (!t || !active(t)) {
		return attempt(options, host, port, signal);
	}

	const context = {
		host: options.path ? null : host,
		port: options.path ? null : port,
		path: options.path || null,
		database: options.database,
		user: user_name(options),
		ssl: secured(options),
		sslnegotiation: options.sslnegotiation || "postgres",
	};
	const promise = trace_start(t, context, () => attempt(options, host, port, signal));

	return promise.then(
		(ready) => {
			trace_finish(t, context, null, {
				pid: ready.backend ? ready.backend.pid : null,
				status: ready.status,
				readOnly: ready.attributes.readOnly,
				standby: ready.attributes.standby,
			});
			return ready;
		},
		(error) => {
			trace_finish(t, context, error);
			throw error;
		},
	);
}

function fits(want: string | null, { readOnly, standby }: Ready["attributes"]) {
	return (
		want === "any" ||
		(want === "read-write" && !readOnly) ||
		(want === "read-only" && readOnly) ||
		(want === "primary" && !standby) ||
		(want === "standby" && standby)
	);
}

/**
 * @param want - the kind of server that a pass of open() wants, which the server does not fit
 * @param attributes - what the server is
 * @returns how a log line describes the server: "read-only", "read-write", "a standby" or "a primary"
 */
function actual(want: string | null, { readOnly, standby }: Ready["attributes"]) {
	if (want === "read-write" || want === "read-only") {
		return readOnly ? "read-only" : "read-write";
	}
	return standby ? "a standby" : "a primary";
}

export async function open(
	options: Options,
	signal: Signal = { aborted: false, attempts: new Set() },
	first = 0,
) {
	const hosts = options.path ? [null] : options.host,
		wanted = options.target_session_attrs,
		passes = wanted === "prefer-standby" ? ["standby", "any"] : [wanted || "any"];

	let last: Error | undefined;

	for (const want of passes) {
		for (let n = 0; n < hosts.length; n++) {
			const i = (first + n) % hosts.length,
				host = hosts[i],
				port = options.port[i] || options.port[0],
				[failed, error, ready] = await traced(options, host, port, signal).then(
					(x): [false, null, Ready] => [false, null, x],
					(x: Error): [true, Error, null] => [true, x, null],
				);
			if (!failed && fits(want, ready.attributes)) {
				ready.index = i;
				return ready;
			}
			if (!failed) {
				log.pool.debug(
					wanted === "prefer-standby"
						? "{target} is {actual}; trying the other hosts first, as target_session_attrs is {wanted}"
						: "{target} is {actual}, but target_session_attrs is {wanted}; skipping it",
					{
						target: target(options, host, port),
						actual: actual(want, ready.attributes),
						wanted,
					},
				);
				ready.socket.end(p.Terminate());
			} else if (n + 1 < hosts.length && !signal.aborted) {
				log.pool.debug("connecting to {target} failed; trying the next host: {reason}", {
					target: target(options, host, port),
					reason: reason(error),
					error,
				});
			}
			last = failed ? error : Errors.connection("CONNECTION_DESTROYED", options, host, port);
			if (signal.aborted) {
				throw last;
			}
		}
	}

	throw last;
}
