import os from "os";
import fs from "fs";

import { Types, Parameter } from "./types.ts";
import type { PostgresType } from "./types.ts";

import { Identifier, Builder } from "./build.ts";
import { Query, CLOSE, is_template } from "./query.ts";
import type { Handler, QueryOptions } from "./query.ts";
import { Pool, backoff_seconds } from "./pool.ts";
import { Errors, PostgresError, query_error, throw_on_casing_transforms } from "./errors.ts";
import Subscribe from "./subscribe.ts";
import largeObject from "./large.ts";
import { channels, active, start, finish, user_name } from "./diagnostics.ts";
import { guarded, log, log_at, reason, target, tenths } from "./log.ts";
import type postgres from "../types/index.js";
import type { open } from "./startup.ts";
import type { RawSocket } from "./socket.ts";
import type { Lease } from "./pool.ts";
import type { Failure } from "./errors.ts";

/** A host of the url or the options, with its port if the text gave one */
type Target = [host: string, port: number | null];

/** The callback of a transaction or a savepoint, called with the transaction's `sql` */
type Body = (sql: any) => unknown;

/**
 * A channel that the pool listens on: its `listeners`; its `state`, the connection's `{ pid, secret }`,
 * which is one object for the channel's lifetime, so that a listener sees reconnects in it; `result`,
 * the promise of the latest LISTEN, and `query`, that LISTEN; `listening`, whether it succeeded, and onclose() has not
 * seen the listener connection close since; `retries`, how many of the LISTENs that #relisten() sent
 * have failed in a row; and `timer`, the timer of the next retry of a failed LISTEN, if one is pending.
 */
type Channel = {
	listeners: Set<Listener>;
	state: { pid?: number; secret?: number };
	result: Promise<unknown> | null;
	query: { cancel(): Promise<unknown> } | null;
	listening: boolean;
	retries: number;
	timer: Timer | null;
};

/** A listener of a channel: `fn` gets each notification's payload; `onlisten` is called once listening */
type Listener = { fn: (payload: string) => void; onlisten?: () => void };

/** An entry of `option_rules`: see there */
type Rule = {
	default: unknown;
	variable?: string;
	parameter?: string;
	read?: (value: unknown, source: string) => unknown;
};

/**
 * @param types - the custom types (of `options.types`), by name
 * @returns `sql.types`: a function that makes a Parameter of a type that is given by its OID, with
 *   a function (for each custom type) that makes a Parameter of that custom type
 */
function typed_parameters(types: Record<string, PostgresType>) {
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- a new function for each pool, since properties are defined on it below
	const typed = (value: unknown, type: number | string) => new Parameter(value, type);

	// Defined, not assigned: assigning throws for `name` and `length` (read-only properties of
	// every function; `name` is also a PostgreSQL type) and for `arguments` and `caller` (whose
	// inherited setters throw in strict mode), and assigning `__proto__` would replace the
	// prototype of `typed`.
	Object.entries(types).forEach(([name, type]) =>
		Object.defineProperty(typed, name, {
			value: (x: unknown) => new Parameter(x, type.to),
			writable: true,
			enumerable: true,
			configurable: true,
		}),
	);
	return typed;
}

function json(x: unknown) {
	return new Parameter(x, 3802);
}

function array() {
	throw Errors.generic("ARRAY_REMOVED", "sql.array() is removed in v4, pass the array as it is");
}

function rolled_back() {
	return Errors.generic(
		"TRANSACTION_ROLLED_BACK",
		"The query was not sent, the transaction was rolled back with sql.rollback()",
	);
}

/**
 * @param x - the mode of a transaction, such as "read write", or undefined for none
 * @returns `x` in lower case, with only the letters a to z and whitespace, each run of whitespace
 *   made one space, and no space at either end, so that a mode compares equal to itself written
 *   with other case, whitespace or punctuation; "" for none
 */
function normal(x: string | undefined) {
	return (x || "")
		.toLowerCase()
		.replace(/[^a-z\s]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * @param x - a name, such as a channel's
 * @returns `x` quoted as an SQL identifier
 */
function identifier(x: string) {
	return '"' + x.replace(/"/g, '""') + '"';
}

/** A pool's LISTENs: its channels and their listeners, and the connection that listens */
class Listen {
	readonly #options: Options;
	readonly #timers: Timers;
	// Channel name → channel
	readonly #channel_by_name = new Map<string, Channel>();
	// The pool's target, as the log lines name it
	readonly #where: string;
	// The listener connection: a pool of one connection, opened when a channel is listened on
	#sql: postgres.Sql | null = null;
	// The promise that end() returns (null until end() is called)
	#closing: Promise<unknown> | null = null;
	// The channels whose LISTEN is sent again since the listener connection closed (at
	// `since`), so that one line can say when all of them listen again; null outside that
	#relistening: { channels: Set<Channel>; since: number } | null = null;

	/** @param options - the pool's options, which the listener connection gets too */
	constructor(options: Options) {
		this.#options = options;
		this.#timers = options.timers;
		this.#where = target(options);
	}

	/** @returns the listener connection, opened if there is none */
	#connection(): postgres.Sql {
		if (this.#sql) {
			return this.#sql;
		}
		// oxlint-disable-next-line local/declaration-order -- Postgres() makes the Listen, which needs a pool of its own
		const pool = Postgres({
			...this.#options,
			max: 1,
			idle_timeout: null,
			max_lifetime: null,
			// LISTEN and UNLISTEN need no custom types, and a custom type given by name would need
			// fetch_types
			types: {},
			fetch_types: false,
			no_subscribe: true,
			role: "LISTEN",
			onclose: (id: number) => {
				// Not after end(), and not for a connection that #retire() ended, which may close
				// after a LISTEN on its replacement succeeded
				if (this.#closing || this.#sql !== pool) {
					return;
				}

				// Only a channel that was listening on the closed connection needs a new LISTEN. A
				// channel whose LISTEN is in flight sees it fail, which rejects the listen() calls
				// that await it, and makes #relisten() retry if the LISTEN was its own. A channel
				// that waits to retry is on its way already. A second chain of retries would send a
				// second LISTEN, call each onlisten twice, and leave a timer that end() cannot clear.
				const lost = [...this.#channel_by_name].filter(([, channel]) => channel.listening);
				if (lost.length) {
					log.listen.warn(
						"LISTEN connection {id} to {target} closed; sending LISTEN again for {n} channels; notifications sent until the new LISTENs succeed are lost",
						{ id, target: this.#where, n: lost.length },
					);
					// A close while channels of an earlier close still retry adds to that set, so
					// that the line about all of them comes once the last of them listens again
					if (this.#relistening === null) {
						this.#relistening = { channels: new Set(), since: this.#timers.now() };
					}
					for (const [, channel] of lost) {
						this.#relistening.channels.add(channel);
					}
				}
				lost.forEach(([name, channel]) => this.#relisten(channel, name));
			},
			onnotify: (channel: string, payload: string) => {
				const listening = this.#channel_by_name.get(channel);
				if (listening) {
					// One listener's error must not stop the calls of the others
					[...listening.listeners].forEach((l) =>
						guarded(
							log.listen,
							"listener of channel {channel} at {target} threw",
							{ channel, target: this.#where },
							l.fn,
							payload,
						),
					);
				}
			},
		});
		this.#sql = pool;
		return pool;
	}

	/**
	 * Sends LISTEN for a channel, as its latest LISTEN.
	 * @param channel - the channel
	 * @param name - the channel's name
	 * @returns the LISTEN's result, once `channel` has recorded the success (also `channel.result`)
	 */
	#send_listen(channel: Channel, name: string) {
		const x = this.#connection(),
			query = x`listen ${x.unsafe(identifier(name))}`;
		channel.listening = false;
		channel.query = query;
		const sent = query.then((result) => {
			channel.listening = true;
			Object.assign(channel.state, result.state);
			return result;
		});
		channel.result = sent;
		return sent;
	}

	/**
	 * Takes `channel` off the channels whose LISTEN is sent again since the listener connection
	 * closed, and logs once the last of them listens again.
	 */
	#relistened(channel: Channel) {
		if (this.#relistening === null || !this.#relistening.channels.delete(channel)) {
			return;
		}
		if (this.#relistening.channels.size === 0) {
			log.listen.info(
				"listening again on all channels at {target}, {secs} s after their connection closed",
				{ target: this.#where, secs: tenths(this.#timers.now() - this.#relistening.since) },
			);
			this.#relistening = null;
		}
	}

	/**
	 * Sends UNLISTEN for a channel on the listener connection, if it has one. A failure, as when the
	 * connection is lost, which ends every LISTEN anyway, is only logged.
	 * @param name - the channel's name
	 */
	async #unlisten_quietly(name: string) {
		const x = this.#sql;
		if (this.#closing || !x) {
			return;
		}
		try {
			await x`unlisten ${x.unsafe(identifier(name))}`;
			log.listen.debug(
				"stopped listening on channel {channel} at {target}: its last listener left",
				{ channel: name, target: this.#where },
			);
		} catch (error) {
			log.listen.debug("UNLISTEN {channel} at {target} failed: {reason}", {
				channel: name,
				target: this.#where,
				reason: reason(error),
				error,
			});
		}
	}

	/**
	 * Sends LISTEN for a channel again, and if that fails, again after `options.backoff`, until it
	 * succeeds, the channel has no listeners left, or the listener connection is ending.
	 * @param channel - the channel
	 * @param name - the channel's name
	 */
	#relisten(channel: Channel, name: string) {
		// A listener that joins while this LISTEN is in flight gets its onlisten call from listen()
		const listeners = [...channel.listeners];
		channel.timer = null;
		this.#send_listen(channel, name).then(
			() => {
				channel.retries = 0;
				if (this.#closing) {
					return;
				}
				if (!this.#channel_by_name.has(name)) {
					// Its last listener left while this LISTEN was in flight, and #retire() sent no
					// UNLISTEN, which would have waited for it. A new channel of the same name would
					// want this LISTEN.
					void this.#unlisten_quietly(name);
					return;
				}
				log.listen.debug("listening on channel {channel} at {target} again", {
					channel: name,
					target: this.#where,
				});
				this.#relistened(channel);
				listeners.forEach((l) => {
					if (channel.listeners.has(l) && l.onlisten) {
						// As for a listener's fn in onnotify: one listener's error must not stop the
						// calls of the others, or reject this promise, which nothing handles
						guarded(
							log.listen,
							"onlisten of channel {channel} at {target} threw",
							{ channel: name, target: this.#where },
							l.onlisten,
						);
					}
				});
			},
			(error: unknown) => {
				if (this.#closing || this.#channel_by_name.get(name) !== channel) {
					return;
				}

				channel.retries++;
				const delay = backoff_seconds(this.#options.backoff, channel.retries);
				channel.timer = this.#timers.setTimeout(() => {
					if (!this.#closing && this.#channel_by_name.get(name) === channel) {
						this.#relisten(channel, name);
					}
				}, delay * 1000);
				// At warning only if the server refused the LISTEN itself (an ERROR); a FATAL or PANIC
				// error failed the LISTEN connection's own attempt to connect, which the pool's line reports
				log_at(
					log.listen,
					error instanceof PostgresError && error.severity !== "FATAL" && error.severity !== "PANIC"
						? "warning"
						: "debug",
					"LISTEN {channel} at {target} failed ({retries} in a row); next attempt in {delay} ms: {reason}",
					{
						channel: name,
						target: this.#where,
						retries: channel.retries,
						delay: Math.round(delay * 1000),
						reason: reason(error),
						error,
					},
				);
			},
		);
	}

	/**
	 * Forgets a channel that has no listeners left, and ends the listener connection if no channel
	 * remains. The server gets an UNLISTEN only if the channel's latest LISTEN succeeded on the
	 * connection that is open: a LISTEN that failed, or that a lost connection ended, left nothing to
	 * UNLISTEN, and one in flight is followed by an UNLISTEN once it succeeds (see #relisten()).
	 * @param channel - the channel
	 * @param name - the channel's name
	 */
	async #retire(channel: Channel, name: string) {
		if (this.#channel_by_name.get(name) === channel) {
			this.#channel_by_name.delete(name);
		}
		if (channel.timer !== null) {
			this.#timers.clearTimeout(channel.timer);
		}
		if (this.#relistening !== null) {
			this.#relistening.channels.delete(channel);
			if (this.#relistening.channels.size === 0) {
				this.#relistening = null;
			}
		}
		const x = this.#sql;
		if (this.#closing || !x) {
			return;
		}

		if (channel.listening) {
			await this.#unlisten_quietly(name);
		}
		if (this.#channel_by_name.size === 0 && this.#sql === x) {
			this.#sql = null;
			// At once, since nothing needs the connection now: an attempt to connect again, to a server
			// that doesn't answer, would hold unlisten() until connect_timeout. The channel's LISTEN,
			// which may wait for that attempt, is canceled first, so that the end doesn't fail it
			if (!channel.listening && channel.query) {
				void channel.query.cancel();
			}
			await x.end({ timeout: 0 });
		}
	}

	/** @returns a new channel named `name`, with its LISTEN sent, and recorded in `#channel_by_name` */
	#opened(name: string) {
		const channel: Channel = {
			listeners: new Set(),
			state: {},
			result: null,
			query: null,
			listening: false,
			retries: 0,
			timer: null,
		};
		// Not stored if the LISTEN cannot be sent, which #connection() may throw for
		this.#send_listen(channel, name).then(
			() =>
				log.listen.debug("listening on channel {channel} at {target}", {
					channel: name,
					target: this.#where,
				}),
			() => {},
		);
		this.#channel_by_name.set(name, channel);
		return channel;
	}

	/**
	 * Listens on a channel, on the listener connection, which is opened if there is none.
	 * @param name - the channel's name
	 * @param fn - called with the payload of each notification on the channel
	 * @param onlisten - called once the channel is listening, and again each time it is listening
	 *   again, after its connection closed. If the first call throws, listen() removes the listener
	 *   and rejects with the error.
	 * @returns the channel's `state` (see `#channel_by_name`) and `unlisten()`, which removes this listener
	 */
	async listen(name: string, fn: Listener["fn"], onlisten?: Listener["onlisten"]) {
		if (this.#closing) {
			throw Errors.connection(
				"CONNECTION_ENDED",
				this.#options,
				this.#options.host[0],
				this.#options.port[0],
			);
		}

		const listener = { fn, onlisten },
			channel = this.#channel_by_name.get(name) ?? this.#opened(name),
			unlisten = async () => {
				if (!channel.listeners.delete(listener) || channel.listeners.size) {
					return;
				}

				await this.#retire(channel, name);
			};
		if (channel.timer !== null) {
			// The channel's latest LISTEN failed, and the channel waits to send it again. Sending it
			// now makes this listen() await a new attempt, instead of rejecting with the failed
			// LISTEN's error. #relisten() runs before this listener joins, so that only listen() calls
			// this listener's onlisten.
			this.#timers.clearTimeout(channel.timer);
			this.#relisten(channel, name);
		}

		channel.listeners.add(listener);
		try {
			await channel.result;
		} catch (error) {
			channel.listeners.delete(listener);
			if (channel.listeners.size === 0) {
				await this.#retire(channel, name);
			}
			throw error;
		}
		if (onlisten) {
			try {
				onlisten();
			} catch (error) {
				// As when the LISTEN fails, a listen() that rejects leaves no listener behind. It
				// rejects with onlisten's error even if the UNLISTEN fails.
				await unlisten().catch(() => {});
				throw error;
			}
		}

		return { state: channel.state, unlisten };
	}

	/** Ends the listener connection, if there is one. @returns a promise of its end */
	end() {
		this.#channel_by_name.forEach((channel) => {
			if (channel.timer !== null) {
				this.#timers.clearTimeout(channel.timer);
			}
		});
		if (!this.#closing) {
			this.#closing = this.#sql ? this.#sql.end({ timeout: 0 }) : Promise.resolve();
		}
		return this.#closing;
	}
}

/** The longest delay, in milliseconds (about 24.8 days), that `setTimeout` waits for. */
const max_delay = 2 ** 31 - 1;

/**
 * @returns the timers to use when the options give none: the global timer functions as they are
 *          now, taken together so that a timer is always cleared by the implementation that set
 *          it, with a `setTimeout` that waits at most `max_delay`, because Node.js runs a timer
 *          whose delay is longer than `max_delay` after 1 ms instead
 */
function default_timers() {
	const set_timeout = setTimeout,
		clear_timeout = clearTimeout,
		set_immediate = setImmediate,
		clear_immediate = clearImmediate;
	// Each is a function of our own, which calls the global one as a plain function: the pool
	// calls these as methods of this object, and a runtime may refuse a global timer function that
	// is called as a method of anything but the global object
	return {
		setTimeout: (fn: (...args: any[]) => void, ms: number, ...args: any[]) =>
			set_timeout(fn, Math.min(ms, max_delay), ...args),
		clearTimeout: (timer: Parameters<typeof clearTimeout>[0]) => clear_timeout(timer),
		setImmediate: (fn: (...args: any[]) => void, ...args: any[]) => set_immediate(fn, ...args),
		clearImmediate: (immediate: Parameters<typeof clearImmediate>[0]) => clear_immediate(immediate),
		now: () => performance.now(),
	};
}

/**
 * @param value - the value of an option
 * @returns `value` as an error shows it: text in double quotes, and anything else as `String()`
 *          writes it
 */
function shown(value: unknown) {
	// oxlint-disable-next-line typescript/no-base-to-string -- an option's value may be anything; String() shows it as the errors always have
	return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/**
 * Reads an option that may be turned off, and that has no other checks.
 *
 * @param value - the value of the option
 * @returns `false` if `value` is the text `disable` or `false`, which turn an option off;
 *          otherwise `value`
 */
function off(value: unknown) {
	return value === "disable" || value === "false" ? false : value;
}

/**
 * @param value - the value of an option that is on or off, among other things that it may be
 * @returns `true` for the text `true`; `false` for `null`, which turns an option off, as it turns
 *          off an option that is a number of seconds; otherwise what `off` returns for `value`
 */
function on_or_off(value: unknown) {
	if (value === null) {
		return false;
	}
	return value === "true" ? true : off(value);
}

/**
 * @param value - the value of a numeric option
 * @returns `value` if it is a number; the number that `value` writes if it is the text of a
 *          non-negative decimal number, with or without whitespace around it; otherwise NaN
 */
function number(value: unknown) {
	if (typeof value === "number") {
		return value;
	}
	return typeof value === "string" && /^\s*\d+(\.\d+)?\s*$/.test(value) ? +value : NaN;
}

/**
 * Reads an option that is a number of seconds.
 *
 * @param value  - the value of the option
 * @param source - where the value comes from, such as `The option idle_timeout`, which begins the
 *                 message of the error
 * @returns the number of seconds; `false` for the text `disable` or `false`; and `value` itself
 *          if it is neither a number nor text, such as `null` or a function that computes the
 *          number
 * @throws if `value` is a number that is NaN, negative or infinite, or text that is not a
 *         non-negative decimal number
 */
function seconds(value: unknown, source: string) {
	const x = off(value);
	if (typeof x !== "string" && typeof x !== "number") {
		return x;
	}
	const n = number(x);
	if (!Number.isFinite(n) || n < 0) {
		throw new Error(source + " must be a non-negative decimal number, but it is " + shown(value));
	}
	return n;
}

/**
 * @param least - the least value that the option may have
 * @returns a reader of an option that counts something; the reader takes the value of the option
 *          and where it comes from (as `seconds` does), returns the option's integer, and throws if
 *          the value is neither an integer of at least `least` nor the text of one
 */
function integer(least: number) {
	return (value: unknown, source: string) => {
		const n = number(value);
		if (!Number.isInteger(n) || n < least) {
			throw new Error(
				source + " must be an integer of at least " + least + ", but it is " + shown(value),
			);
		}
		return n;
	};
}

/**
 * @param allowed - every value that the option may have
 * @returns a reader that takes the value of the option and where it comes from (as `seconds`
 *          does), returns the value if it is one of `allowed`, and throws otherwise
 */
function one_of(...allowed: unknown[]) {
	return (value: unknown, source: string) => {
		if (!allowed.includes(value)) {
			throw new Error(
				source + " must be one of " + allowed.map(shown).join(", ") + ", but it is " + shown(value),
			);
		}
		return value;
	};
}

/**
 * @param other     - tells whether a value is one of the other things, besides on or off, that the
 *                    option may be; such a value is used as it is
 * @param described - every kind of value that the option may have, as an error lists them
 * @returns a reader of an option that is on or off, or else one of the other things: the reader
 *          takes the value of the option and where it comes from (as `seconds` does), returns the
 *          value if `other` accepts it, and otherwise `true` or `false` as `on_or_off` reads it,
 *          and throws for any other value
 */
function on_off_or(other: (value: unknown) => boolean, described: string) {
	return (value: unknown, source: string) => {
		if (other(value)) {
			return value;
		}
		const x = on_or_off(value);
		if (typeof x !== "boolean") {
			throw new Error(source + " must be " + described + ", but it is " + shown(value));
		}
		return x;
	};
}

/**
 * Reads an option that is on or off: `true` for `true` and the text `true`, and `false` for
 * `false`, `null`, and the texts `false` and `disable`
 */
const boolean = on_off_or(() => false, "true or false");

/** Reads an option that is on or off, as `boolean` does, or a function, such as `debug` */
const boolean_or_function = on_off_or(
	(value) => typeof value === "function",
	"true, false or a function",
);

/** The modes of ssl besides `disable`, as libpq names them, but without `verify-ca` */
const ssl_modes = ["allow", "prefer", "require", "verify-full"];

/** Reads any ssl except `verify-ca`: on or off, as `boolean` does, TLS options, or one of `ssl_modes` */
const ssl_mode = on_off_or(
	(value) => (value !== null && typeof value === "object") || ssl_modes.includes(value as string),
	"true, false, an object of TLS options, or one of " +
		["disable", ...ssl_modes].map(shown).join(", "),
);

/**
 * Reads ssl, which says whether and how to encrypt the connection.
 *
 * @param value  - the value of the option
 * @param source - where the value comes from (as for `seconds`)
 * @returns what `ssl_mode` returns for `value`
 * @throws for `verify-ca`, which would check only that one of the certificate authorities that
 *         the runtime trusts by default signed the certificate (libpq refuses `verify-ca` with
 *         `sslrootcert=system` for this reason), and for any value that `ssl_mode` throws for
 */
function ssl_option(value: unknown, source: string) {
	if (value === "verify-ca") {
		throw new Error(
			source +
				' is "verify-ca", which would check only that a certificate authority signed the ' +
				"certificate. A mode can check it only against the certificate authorities that the " +
				"runtime trusts by default, and they sign a certificate for any host name that its " +
				'requester controls. Use "verify-full", or ' +
				"ssl: { ca, checkServerIdentity: () => undefined } with a certificate authority of your own",
		);
	}
	return ssl_mode(value, source);
}

/** Reads the value of target_session_attrs, which may be `any` too, as in libpq. */
const session_attrs = one_of(
	null,
	"any",
	"read-write",
	"read-only",
	"primary",
	"standby",
	"prefer-standby",
);

/**
 * Reads target_session_attrs, the kind of server to settle on when there are several hosts.
 *
 * @param value  - the value of the option
 * @param source - where the value comes from (as for `seconds`)
 * @returns `value`, or `null` for `any`, as `null` already means that any server will do
 * @throws if `value` is not one of the kinds that `session_attrs` allows
 */
function target_session_attrs(value: unknown, source: string) {
	const x = session_attrs(value, source);
	return x === "any" ? null : x;
}

/**
 * @param retries - how many tries in a row have failed
 * @returns the number of seconds to wait before the next try: 3^retries / 100, but at most 20,
 *          times a random factor from 0.5 to 1
 */
function backoff(retries: number) {
	return (0.5 + Math.random() / 2) * Math.min(3 ** retries / 100, 20);
}

/** @returns the number of seconds that a connection may be open, between 30 and 60 minutes */
function max_lifetime() {
	return 60 * (30 + Math.random() * 30);
}

/**
 * The options that the url and environment variables can set too. Each has its value when nothing
 * sets it (`default`); its environment variable, if that is not `PG` followed by its name in upper
 * case (`variable`); its other name in the url, as libpq names it, if it has one (`parameter`); and
 * the reader that checks a value of it and turns text into what the option holds (`read`), if the
 * option has one. An option without a reader, such as the name of a replication slot, is used as
 * it is given.
 */
const option_rules: Record<string, Rule> = {
	max: { default: (globalThis as { Cloudflare?: unknown }).Cloudflare ? 3 : 10, read: integer(1) },
	min: { default: 0, read: integer(0) },
	max_pipeline: { default: 100, read: integer(0) },
	idle_timeout: { default: null, read: seconds },
	connect_timeout: { default: 30, read: seconds },
	queue_timeout: { default: 0, read: seconds },
	max_lifetime: { default: max_lifetime, read: seconds },
	backoff: { default: backoff, read: seconds },
	keep_alive: { default: 60, read: seconds },
	scheduler: { default: true, read: boolean },
	prepare: { default: true, read: boolean },
	fetch_types: { default: true, read: boolean },
	infer: { default: false, read: boolean },
	// parse_options gives the default: verify-full when sslrootcert, or else PGSSLROOTCERT, is
	// "system", and otherwise false
	ssl: { default: undefined, variable: "PGSSLMODE", parameter: "sslmode", read: ssl_option },
	// Or a function that is called with every query
	debug: { default: false, read: boolean_or_function },
	sslnegotiation: { default: null, read: one_of(null, "postgres", "direct") },
	channel_binding: {
		default: "prefer",
		variable: "PGCHANNELBINDING",
		read: one_of("disable", "prefer", "require"),
	},
	target_session_attrs: {
		default: null,
		variable: "PGTARGETSESSIONATTRS",
		read: target_session_attrs,
	},
	publications: { default: "alltables" },
	slot: { default: null },
};

/** The parameters of a url that the client reads, and so does not send to the server */
const client_parameters = new Set([
	"host",
	"port",
	"user",
	"password",
	"dbname",
	...Object.entries(option_rules).flatMap(([k, rule]) =>
		rule.parameter ? [k, rule.parameter] : [k],
	),
]);

/**
 * Reads an option from the first of these places that sets it: the options object, the query of
 * the url (by the option's name, or else by its other name there), and the option's environment
 * variable.
 *
 * @param k     - the name of the option
 * @param rule  - the option's entry in `option_rules`
 * @param o     - the options object given to `postgres()`
 * @param query - the parameters in the query of the url, by name
 * @param env   - the environment variables
 * @returns the value of the option, as `rule.read` returns it if the option has a reader, or
 *          `rule.default` if no place sets the option
 * @throws whatever `rule.read` throws for a value that the option may not have
 */
function read_option(
	k: string,
	rule: Rule,
	o: Record<string, any>,
	query: Record<string, string>,
	env: NodeJS.ProcessEnv,
) {
	const variable = rule.variable || "PG" + k.toUpperCase(),
		parameter = Object.hasOwn(query, k) ? k : rule.parameter;
	let value: unknown, source: string;
	if (o[k] !== undefined) {
		value = o[k];
		source = "The option " + k;
	} else if (parameter !== undefined && Object.hasOwn(query, parameter)) {
		value = query[parameter];
		source = "The url parameter " + parameter;
	} else if (env[variable]) {
		value = env[variable];
		source = "The environment variable " + variable;
	} else {
		return rule.default;
	}
	return rule.read ? rule.read(value, source) : value;
}

/** The timer functions that a pool uses: the globals, unless the options gave others (tests do) */
export type Timers = ReturnType<typeof default_timers>;
/** A timer of Timers' setTimeout() */
export type Timer = ReturnType<Timers["setTimeout"]>;

/**
 * The options of a pool, as parse_options() makes them from the url, the options object and the
 * environment: every option has its value or its default. The public ParsedOptions, plus what only
 * the library reads.
 */
export type Options = postgres.ParsedOptions<Record<string, any>> & {
	onnotice?: false | ((notice: postgres.Notice) => void);
	onnotify?: (channel: string, payload: string, pid: number) => void;
	onparameter?: (key: string, value: string) => void;
	onclose?: (connection: number) => void;
	/** Opens the socket of a connection instead of socket.ts; Cloudflare Workers give one */
	socket?: (options: Options, host: string | null, port: number) => RawSocket | Promise<RawSocket>;
	/** Opens a connection instead of startup.ts's open(); tests give one */
	open?: typeof open;
	/** Whether the pool makes no Subscribe (which would make a pool of its own) */
	no_subscribe?: boolean;
	/** What the pool is for, if not for the application's queries: "LISTEN" or "replication"; log lines say so */
	role?: string;
	/** The password file (PGPASSFILE, or ~/.pgpass) */
	passfile: string | undefined;
	/** The types of the pool that made this one (a Subscribe's), so that they are looked up once */
	shared_types?: Types;
	/** What the pools made from one set of options share: the keys of the log lines that are logged once (see log.ts's once()) */
	shared: { once: Set<string> };
	timers: Timers;
	/** Resolves a type given by name to its oid, once the types are loaded */
	resolve: Types["resolve"];
};

/** A transform's `from` and `to` */
type Pair = { from?: (...args: any[]) => any; to?: (...args: any[]) => any };

/**
 * @returns the `from` and `to` of transform `x`, which a user gives as an object, or as a function:
 *   its `from`, and its `to` property, if it has one, as the `to`
 */
function pair(x: (((...args: any[]) => any) & { to?: Pair["to"] }) | Pair | undefined): Pair {
	return typeof x === "function" ? { from: x, to: x.to } : { from: x && x.from, to: x && x.to };
}

function parse_transform(x: NonNullable<postgres.Options["transform"]>) {
	return { undefined: x.undefined, column: pair(x.column), value: pair(x.value), row: pair(x.row) };
}

function decode(x: string) {
	try {
		return decodeURIComponent(x);
	} catch {
		return x;
	}
}

/**
 * @param search - the query of a url, after its "?"
 * @returns its parameters by name, the last of each name, decoded as libpq decodes them: a percent
 *          escape is its character, and a "+" stays a "+" (and does not become a space, as in a form)
 */
function parameters(search: string) {
	const x = new Map<string, string>();
	for (const parameter of search.split("&")) {
		if (parameter) {
			const eq = parameter.indexOf("=");
			x.set(
				decode(eq === -1 ? parameter : parameter.slice(0, eq)),
				eq === -1 ? "" : decode(parameter.slice(eq + 1)),
			);
		}
	}
	return x;
}

function split(x: string, decoded = (s: string) => s) {
	return x
		.split(",")
		.filter(Boolean)
		.map((item): Target => {
			const m = item.match(/^\[([^\]]*)\](?::(\d*))?$/) ||
				item.match(/^([^:]*)(?::(\d*))?$/) || [item, item];
			return [decoded(m[1]), m[2] ? +m[2] : null];
		});
}

function parse_url(url: unknown) {
	if (!url || typeof url !== "string") {
		return { url: { searchParams: new Map() }, targets: [] as Target[] };
	}

	const rest = url.slice(url.indexOf("://") + 3),
		end = rest.search(/[/?]/),
		authority = end === -1 ? rest : rest.slice(0, end),
		at = authority.lastIndexOf("@"),
		userinfo = at === -1 ? "" : authority.slice(0, at),
		colon = userinfo.indexOf(":"),
		tail = new URL("postgres://x" + (end === -1 ? "" : rest.slice(end)));

	return {
		url: {
			username: decode(colon === -1 ? userinfo : userinfo.slice(0, colon)),
			password: colon === -1 ? "" : decode(userinfo.slice(colon + 1)),
			pathname: decode(tail.pathname),
			searchParams: parameters(tail.search.slice(1)),
		},
		targets: authority.slice(at + 1) ? split(authority.slice(at + 1), decode) : [],
	};
}

function hosts(
	o: Record<string, any>,
	query: Record<string, string>,
	url: ReturnType<typeof parse_url>,
	env: NodeJS.ProcessEnv,
): Target[] {
	const given = o.hostname || o.host || query.host;
	if (given) {
		return Array.isArray(given) ? given.map((x: string): Target => [x, null]) : split(given);
	}

	if (url.targets.some(([x]) => x)) {
		return url.targets;
	}

	return split(env.PGHOST || "localhost").map(([x, p], i): Target => [
		x,
		p || (url.targets[i] && url.targets[i][1]) || null,
	]);
}

function passfile(env: NodeJS.ProcessEnv) {
	try {
		return (
			env.PGPASSFILE ||
			(process.platform === "win32"
				? (env.APPDATA || "") + "\\postgresql\\pgpass.conf"
				: os.homedir() + "/.pgpass")
		);
	} catch {
		return null;
	}
}

function os_username() {
	try {
		return os.userInfo().username;
	} catch {
		return process.env.USERNAME || process.env.USER || process.env.LOGNAME;
	}
}

/**
 * Reads the options of a pool from the url, the options object and the environment variables.
 *
 * @param a - the url; or the options object, if there is no url; or options that this function
 *            returned before, which it returns as they are
 * @param b - the options object, if `a` is the url
 * @returns the options of the pool
 * @throws if an option has a value that it may not have
 */
function parse_options(a?: string | Record<string, any>, b?: Record<string, any>): Options {
	if (a && typeof a === "object" && a.shared) {
		return a as Options;
	}

	const env = process.env,
		o = (!a || typeof a === "string" ? b : a) || {},
		url = parse_url(a),
		query = Object.fromEntries(url.url.searchParams),
		targets = hosts(o, query, url, env),
		port = o.port || query.port || env.PGPORT || 5432,
		user =
			o.user ||
			o.username ||
			query.user ||
			url.url.username ||
			env.PGUSERNAME ||
			env.PGUSER ||
			os_username();

	// v3 read ssl from PGSSL, which only postgres.js read. If it were ignored without a word now, a
	// pool that it gave TLS would connect without TLS.
	if (env.PGSSL && !env.PGSSLMODE) {
		throw new Error(
			"The environment variable PGSSL is not read any more; set PGSSLMODE, which libpq reads " +
				"too, instead",
		);
	}
	if (o.no_prepare) {
		o.prepare = false;
	}
	if ("timeout" in o) {
		log.pool.warn('option "timeout" is deprecated and sets idle_timeout; set idle_timeout instead');
		o.idle_timeout = o.timeout;
	}
	// As in libpq, the url's sslrootcert, or else PGSSLROOTCERT, names the certificate authorities
	// to check the server's certificate against. With "system", verify-full is the mode when
	// nothing gives one, and any other mode is an error. A file is not read here, so any mode that
	// encrypts is an error with a file: libpq would check the certificate against the file in each
	// of those modes. TLS options in ssl replace both. Both are handled below, once ssl is read.
	const [roots_source, roots] = Object.hasOwn(query, "sslrootcert")
		? ["The url parameter sslrootcert", query.sslrootcert]
		: ["The environment variable PGSSLROOTCERT", env.PGSSLROOTCERT];
	delete query.sslrootcert;

	const options: Record<string, any> = {
		host: targets.map((x) => x[0]),
		port: Array.isArray(port)
			? port
			: targets.map((x) => (o.port || query.port ? +port : x[1] || +port)),
		path:
			o.path ||
			(targets[0][0].indexOf("/") > -1 && targets[0][0] + "/.s.PGSQL." + (targets[0][1] || port)),
		database:
			o.database ||
			o.db ||
			query.dbname ||
			(url.url.pathname || "").slice(1) ||
			env.PGDATABASE ||
			(typeof user === "function" ? null : user),
		user: user,
		pass: o.pass || o.password || query.password || url.url.password || env.PGPASSWORD || "",
		...Object.fromEntries(
			Object.entries(option_rules).map(([k, rule]) => [k, read_option(k, rule, o, query, env)]),
		),
		connection: {
			application_name: env.PGAPPNAME || "postgres.js",
			...o.connection,
			...Object.fromEntries(Object.entries(query).filter(([k]) => !client_parameters.has(k))),
		},
		types: o.types || {},
		onnotice: o.onnotice,
		onnotify: o.onnotify,
		onclose: o.onclose,
		onparameter: o.onparameter,
		socket: o.socket,
		onread: o.onread !== false,
		open: o.open,
		no_subscribe: o.no_subscribe,
		unref_sockets: !!o.unref_sockets,
		passfile: passfile(env),
		shared_types: o.shared_types,
		transform: parse_transform(o.transform || { undefined: undefined }),
		parameters: {},
		shared: { once: new Set() },
		timers: o.timers || default_timers(),
	};

	if (options.ssl === undefined) {
		options.ssl = roots === "system" ? "verify-full" : false;
	}
	// TLS options give their own certificate authorities, or none
	const tls_options = options.ssl !== null && typeof options.ssl === "object";
	// true checks the certificate as verify-full does
	if (roots === "system" && !tls_options && options.ssl !== "verify-full" && options.ssl !== true) {
		throw new Error(
			roots_source +
				' is "system", which, as in libpq, needs the ssl mode "verify-full", but ssl is ' +
				shown(options.ssl),
		);
	}
	// ssl is now false, true or a mode that encrypts, unless it is TLS options; a Unix-domain
	// socket has no TLS
	if (roots && roots !== "system" && options.ssl !== false && !tls_options && !options.path) {
		throw new Error(
			roots_source +
				" is " +
				shown(roots) +
				", a file of certificate authorities, which postgres.js does not read, so the " +
				"server's certificate could not be checked against them. Pass them as ssl: { ca } " +
				"instead, with checkServerIdentity: () => undefined if the host name is not to be " +
				"checked, as libpq's require and verify-ca do not check it",
		);
	}
	// As in libpq, direct needs a mode that never connects without TLS
	const always_tls =
		options.ssl === true ||
		options.ssl === "require" ||
		options.ssl === "verify-full" ||
		tls_options;
	if (options.sslnegotiation === "direct" && !always_tls) {
		throw new Error(
			'sslnegotiation is "direct", which, as in libpq, needs an ssl that always encrypts: true, ' +
				'"require", "verify-full" or TLS options, but ssl is ' +
				shown(options.ssl),
		);
	}
	if (options.max === 1) {
		options.scheduler = false;
	}
	return options as Options;
}

/** @returns `known` seen through `get`: reading an oid gives what get() gives for it */
function view<T extends object>(known: T, get: (oid: number) => unknown) {
	return new Proxy(known, {
		get: (x, oid) => (typeof oid === "symbol" ? Reflect.get(x, oid) : get(+oid)),
	});
}

function Postgres(a?: string | Record<string, any>, b?: Record<string, any>) {
	const options = parse_options(a, b),
		types = options.shared_types || new Types(options),
		pool = new Pool(options, types),
		subscriptions = options.no_subscribe
			? null
			: new Subscribe(Postgres, { ...options, shared_types: types }),
		listener = new Listen(options);

	if (types.named && !options.fetch_types) {
		throw Errors.generic(
			"TYPE_NOT_FOUND",
			"Custom types given by name need fetch_types to look them up",
		);
	}

	options.resolve = (type) => types.resolve(type);
	options.parsers = view(types.parsers, (oid) => types.parser(oid));
	options.serializers = view(types.serializers, (oid) => types.serializer(oid));

	const typed = typed_parameters(options.types),
		// A query's handler has the pool's cancel() as a function of its own
		cancel = (q: Query) => pool.cancel(q),
		sql = Sql(handler);

	Object.defineProperties(sql, {
		parameters: { get: () => options.parameters, enumerable: true },
		stats: { get: () => pool.stats, enumerable: true },
	});

	Object.assign(sql, {
		largeObject: largeObject.bind(null, sql),
		// The replication pool is a property of the function too, as it always was
		subscribe: subscriptions
			? Object.assign(
					(...args: Parameters<Subscribe["subscribe"]>) => subscriptions.subscribe(...args),
					{ sql: subscriptions.sql },
				)
			: null,
		CLOSE,
		END: CLOSE,
		PostgresError,
		options,
		reserve,
		listen: (name: string, fn: Listener["fn"], onlisten?: Listener["onlisten"]) =>
			listener.listen(name, fn, onlisten),
		begin,
		close,
		end,
	});

	if (Symbol.asyncDispose) {
		sql[Symbol.asyncDispose] = () => end();
	}

	return sql;

	function handler(q: Query) {
		pool.query(q);
	}

	/**
	 * @param fn - called with each Query that the returned `sql` makes, to run it; its `cancel`
	 *   property, if it has one, cancels a Query (else the pool's does)
	 * @returns a new `sql`, without the properties that only some `sql`s have (such as `begin`
	 *   or `release`), which the callers add
	 */
	function Sql(fn: ((q: Query) => void) & { cancel?: Handler["cancel"] }): any {
		const handle: Handler = Object.assign(fn, {
			debug: options.debug,
			options,
			cancel: fn.cancel || cancel,
		});

		Object.assign(sql, {
			types: typed,
			typed,
			unsafe,
			notify,
			array,
			json,
			file,
		});

		return sql;

		function sql(strings: TemplateStringsArray, ...args: any[]): Query;
		function sql(identifier: string): Identifier;
		function sql(first: any, ...rest: any[]): Builder;
		function sql(strings: unknown, ...args: unknown[]) {
			return is_template(strings)
				? new Query(strings, args, handle)
				: typeof strings === "string" && !args.length
					? new Identifier(
							options.transform.column.to ? options.transform.column.to(strings) : strings,
						)
					: new Builder(strings, args);
		}

		function unsafe(string: string, args: unknown[] = [], query_options: QueryOptions = {}) {
			if (arguments.length === 2 && !Array.isArray(args)) {
				query_options = args;
				args = [];
			}
			return new Query([string], args, handle, {
				prepare: false,
				...query_options,
				simple: "simple" in query_options ? query_options.simple : args.length === 0,
			});
		}

		async function notify(channel: string, payload: string) {
			// oxlint-disable-next-line typescript/no-unnecessary-type-conversion -- a JavaScript caller may pass a number, which pg_notify(text, text) would refuse
			return await sql`select pg_notify(${channel}, ${"" + payload})`;
		}

		function file(path: string, args: unknown[] = [], query_options: QueryOptions = {}) {
			if (arguments.length === 2 && !Array.isArray(args)) {
				query_options = args;
				args = [];
			}
			// Runs the query once the file is read; otherwise the handler
			const file_handler: Handler = Object.assign((query: Query) => {
				fs.readFile(path, "utf8", (err, string) => {
					if (err) {
						query.reject(err);
						return;
					}
					query.strings = [string];
					handle(query);
				});
			}, handle);
			return new Query([], args, file_handler, {
				...query_options,
				simple: "simple" in query_options ? query_options.simple : args.length === 0,
			});
		}
	}

	async function reserve() {
		const lease = await pool.acquire("reserve"),
			reserved = Sql(Object.assign((q: Query) => lease.send(q), { cancel }));

		reserved.release = () => lease.release();
		if (Symbol.dispose) {
			reserved[Symbol.dispose] = reserved.release;
		}
		if (Symbol.asyncDispose) {
			reserved[Symbol.asyncDispose] = async () => reserved.release();
		}
		return reserved;
	}

	function begin(first: string | Body, second?: Body) {
		const [mode, fn] = second ? [first as string, second] : ["", first as Body],
			t = channels.transaction;
		if (!t || !active(t)) {
			return transaction(mode, fn, null);
		}

		const context: postgres.TransactionTrace = {
			mode,
			database: options.database,
			user: user_name(options),
			connection: null,
			host: null,
			port: null,
			outcome: null,
		};
		const promise = start(t, context, () => transaction(mode, fn, context));

		return promise.then(
			(result) => {
				finish(t, context, null, result);
				return result;
			},
			(error) => {
				finish(t, context, error);
				throw error;
			},
		);
	}

	async function transaction(mode: string, fn: Body, context: postgres.TransactionTrace | null) {
		const lease = await pool.acquire("transaction");

		let savepoints = 0,
			prepare: string | null = null;

		if (context) {
			Object.assign(context, {
				connection: lease.connection.id,
				host: lease.connection.host,
				port: lease.connection.port,
			});
		}

		try {
			await control(lease, "begin " + mode.replace(/[^a-z ]/gi, ""));
			const done = scope(fn);
			done.catch(() => {});
			return await Promise.race([done, lease.closed]);
		} finally {
			lease.release();
		}

		/**
		 * Runs `body` in the transaction, or in a savepoint named `name`; `inside` says whether a
		 * nested begin() is the caller, `above` whether an outer savepoint was rolled back, and `outer`
		 * whether the transaction or an outer savepoint is ending
		 */
		async function scope(
			body: Body,
			name?: string | null,
			inside?: boolean,
			above = () => false,
			outer = () => false,
		) {
			// What the callback does through `scoped`, which its callbacks record: the rollback that
			// sql.rollback() sent; the error of a query of the callback's that failed; the error that the
			// queries after the rollback are rejected with
			const did: { rolled: Promise<void> | null; uncaught: unknown; after: Failure | null } = {
				rolled: null,
				uncaught: null,
				after: null,
			};
			let result: unknown,
				// Whether this scope's COMMIT, PREPARE TRANSACTION, ROLLBACK or ROLLBACK TO is to be
				// sent, or its callback (a savepoint's) has returned, after which a query of the
				// callback's would run outside the scope
				ending = false;

			if (above()) {
				throw rolled_back();
			}
			if (outer()) {
				throw Errors.generic(
					"UNSAFE_TRANSACTION",
					"The transaction or savepoint that this savepoint would be in has ended",
				);
			}

			const stopped = () => !!did.rolled || above(),
				over = () => ending || outer(),
				// A savepoint ends with the scope that it is in, too
				ended = () =>
					Errors.generic(
						"UNSAFE_TRANSACTION",
						name ? "The savepoint has ended" : "The transaction has ended",
					),
				scoped = Sql(
					Object.assign(
						(q: Query) => {
							if (stopped()) {
								q.reject(did.after || (did.after = rolled_back()));
								return;
							}
							if (over()) {
								q.reject(query_error(ended(), q, options.debug));
								return;
							}
							q.catch((e) => {
								if (!did.uncaught) {
									did.uncaught = e;
								}
							});
							lease.send(q);
						},
						{ cancel },
					),
				);

			scoped.savepoint = savepoint;
			scoped.begin = nested;
			scoped.rollback = () => {
				if (!did.rolled) {
					// A ROLLBACK TO of a savepoint that the server has destroyed would fail, which aborts
					// the transaction; and one of a savepoint that has ended would undo what came after
					if (above()) {
						return Promise.reject(rolled_back());
					}
					if (over()) {
						return Promise.reject(ended());
					}
					did.rolled = control(lease, name ? "rollback to " + identifier(name) : "rollback").then(
						() => {},
					);
				}
				return did.rolled;
			};
			scoped.prepare = (x: string) => {
				if (inside) {
					throw Errors.generic(
						"NESTED_TRANSACTION_MODE",
						"A nested transaction can not be prepared, only the outermost one",
					);
				}
				prepare = x.replace(/[^a-z0-9$\-_. ]/gi, "");
			};

			if (name) {
				await control(lease, "savepoint " + identifier(name));
			}
			try {
				result = await new Promise((resolve, reject) => {
					const x = body(scoped);
					Promise.resolve(Array.isArray(x) ? Promise.all(x) : x).then(resolve, reject);
				});
				if (did.uncaught && !stopped()) {
					throw did.uncaught;
				}
				if (lease.connection.closed) {
					throw lease.error || lease.connection.closed;
				}
			} catch (error) {
				ending = true;
				if (context && !name) {
					context.outcome = "rollback";
				}
				if (stopped()) {
					if (did.rolled) {
						await did.rolled.catch(() => {});
					}
				} else if (!lease.connection.closed && !outer()) {
					// With outer() true, the scope that this savepoint is in has ended it already, and
					// a ROLLBACK TO would fail, which aborts the transaction
					try {
						await control(lease, name ? "rollback to " + identifier(name) : "rollback");
					} catch (failure) {
						log.connection.warn(
							"{rollback} on connection {id} to {target} failed, so the caller gets its error ({reason}) instead of the one that caused the rollback: {original}",
							{
								rollback: name ? "ROLLBACK TO SAVEPOINT " + name : "ROLLBACK",
								id: lease.connection.id,
								target: target(options, lease.connection.host, lease.connection.port),
								original: reason(error),
								reason: reason(failure),
								error: failure,
							},
						);
						throw failure;
					}
				}
				throw (error instanceof PostgresError && error.code === "25P02" && did.uncaught) || error;
			}

			if (stopped()) {
				if (did.rolled) {
					await did.rolled;
				}
				if (context && !name) {
					context.outcome = "rollback";
				}

				if (did.after) {
					throw did.after;
				}

				return result;
			}

			if (!name) {
				ending = true;
				const done = await control(
					lease,
					prepare ? "prepare transaction '" + prepare.replace(/'/g, "''") + "'" : "commit",
				);
				if (context) {
					context.outcome = prepare ? "prepare" : done.command === "COMMIT" ? "commit" : "rollback";
				}

				if (!prepare && done.command !== "COMMIT") {
					throw Errors.generic(
						"TRANSACTION_ROLLED_BACK",
						"The server rolled back the transaction instead of committing it",
					);
				}
			} else {
				// A savepoint ends with its callback: what its `sql` sends later would run outside it
				ending = true;
			}

			return result;

			function savepoint(label: unknown, callback?: Body) {
				if (is_template(label)) {
					return savepoint((sp: any) => sp.apply(sp, arguments));
				}

				// With one argument, that is the callback, and there is no label; a falsy label is none too
				const inner = callback === undefined ? (label as Body) : callback,
					suffix = callback !== undefined && label ? "_" + (label as string) : "";
				return scope(inner, "s" + savepoints++ + suffix, false, stopped, over);
			}

			async function nested(first: string | Body, second?: Body) {
				const [inner, callback] = second ? [first as string, second] : ["", first as Body];

				if (normal(inner) && normal(inner) !== normal(mode)) {
					throw Errors.generic(
						"NESTED_TRANSACTION_MODE",
						"A nested transaction runs in a savepoint, which can not change the transaction mode",
					);
				}

				return scope(callback, "s" + savepoints++, true, stopped, over);
			}
		}
	}

	function control(lease: Lease, text: string) {
		const q = new Query(
			[text],
			[],
			Object.assign((query: Query) => lease.send(query), { options, cancel }),
			{ simple: true },
		);
		return q.execute();
	}

	async function end(end_options?: { timeout?: number | null }) {
		await Promise.all([
			listener.end(),
			subscriptions ? subscriptions.sql.end({ timeout: 0 }) : null,
		]);
		return pool.end(end_options);
	}

	function close() {
		return pool.close();
	}
}

export default Object.assign(Postgres, {
	PostgresError,
	BigInt: {
		to: 20,
		from: [20],
		parse: (x: string) => BigInt(x),
		serialize: (x: bigint) => x.toString(),
	},
});

throw_on_casing_transforms(Postgres);

export { PostgresError };
