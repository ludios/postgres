import { own } from "./connection.ts";
import { log_at, log, reason, target } from "./log.ts";
import type { LogLevel } from "@logtape/logtape";
import type postgres from "../types/index.js";
import type { Duplex } from "stream";
import type { Options, Timer, Timers } from "./index.ts";
import type { Failure } from "./errors.ts";

/** A subscriber of an event: `fn` gets each change; `onsubscribe` is called once the stream is up */
type Subscriber = {
	fn: (row: postgres.Row | null, info: postgres.ReplicationEvent, event: string) => unknown;
	onsubscribe: () => void;
	onerror?: (error: Error) => void;
};

/** A Begin message, as parse() reports it */
type Begin = { lsn: bigint; time: Date; xid: number };

/** A Commit message, as parse() reports it */
type Commit = { lsn: bigint; end: bigint };

/**
 * A change of a row, as parse() reports it: a public ReplicationEvent, before #change() adds the
 * transaction's `lsn`, `time` and `xid`
 */
type Change = {
	command: "insert" | "update" | "delete" | "truncate";
	relation: postgres.RelationInfo;
	key?: boolean;
	old?: postgres.Row | null;
	cascade?: boolean;
	restartIdentity?: boolean;
} & Partial<postgres.TransactionInfo>;

/** Gets each message that parse() reads: a Begin, a Commit, or a change of a row */
type Message = {
	begin(x: Begin): void;
	commit(x: Commit): void;
	change(row: postgres.Row | null, info: Change): void;
};

const noop = (..._: any[]) => {},
	status_interval = 10000,
	epoch = BigInt(Date.UTC(2000, 0, 1)) * 1000n;

const lsn_to_string = (x: bigint) =>
	(x >> 32n).toString(16).toUpperCase() + "/" + (x & 0xffffffffn).toString(16).toUpperCase();

/** @returns whether `x` is a thenable: a promise of any realm or implementation, as a handler may return */
function thenable(x: unknown): x is PromiseLike<unknown> {
	return x !== null && x !== undefined && typeof (x as { then?: unknown }).then === "function";
}

/**
 * A pool's subscriptions to logical replication: the subscribers of each event, and the pool of one
 * connection that streams the replication to them, which starts a new stream when one ends
 */
export default class Subscribe {
	readonly #options: Options;
	readonly #subscribers = new Map<string, Set<Subscriber>>();
	readonly #persistent: boolean;
	readonly #slot: string;
	// The pid and secret key of the backend that streams the replication. `subscribe`
	// returns this object to its caller.
	readonly #state: { pid?: number; secret?: number } = {};
	readonly #timers: Timers;
	// The pool's target, as the log lines name it
	readonly #where: string;
	/** The promise of the stream's start, or of its restart; null before the first subscribe() */
	#connection: Promise<unknown> | null = null;
	/** The stream, while there is one */
	#current: Stream | null = null;
	#ended = false;
	#retries = 0;
	// How many times in a row the stream restarted to deliver again a transaction that a subscriber
	// failed (see Stream's #fail()); the backoff of the restarts counts these too, so that a subscriber that
	// fails the same transaction every time does not restart the stream at once, forever
	#replays = 0;
	// The LSN of the latest transaction that a subscriber failed, until it is handled; the replays
	// end then, not when an earlier transaction, delivered again before it, is handled
	#poison: bigint | null = null;
	/** The pool that streams the replication */
	readonly sql: any;
	readonly #owner: Owner;

	/**
	 * @param postgres - makes a pool from options: the library's default export
	 * @param options - the options of the pool that the subscriptions belong to
	 */
	constructor(postgres: (options: Record<string, any>) => any, options: Options) {
		this.#options = options;
		this.#persistent = !!options.slot;
		this.#slot = options.slot || "postgresjs_" + Math.random().toString(36).slice(2);
		this.#timers = options.timers;
		this.#where = target(options);
		this.sql = postgres({
			...options,
			transform: { column: {}, value: {}, row: {} },
			max: 1,
			idle_timeout: null,
			max_lifetime: null,
			connection: {
				...options.connection,
				replication: "database",
			},
			onclose: () => {
				if (this.#current) {
					this.#current.stop();
				}
				this.#current = null;
				this.#state.pid = this.#state.secret = undefined;
				if (!this.#ended) {
					this.#restart();
				}
			},
			no_subscribe: true,
			role: "replication",
		});
		const sql = this.sql,
			end = sql.end,
			close = sql.close;
		this.sql.end = async () => {
			this.#ended = true;
			if (this.#current) {
				await this.#current.finish();
			}
			return end();
		};
		this.sql.close = async () => {
			if (this.#current) {
				await this.#current.finish();
			}
			return close();
		};
		this.#owner = {
			subscribers: this.#subscribers,
			persistent: this.#persistent,
			slot: this.#slot,
			where: this.#where,
			timers: this.#timers,
			// Read at each message, as the application may replace it
			get parsers() {
				return sql.options.parsers;
			},
			transform: options.transform,
			handled: (lsn) => {
				if (this.#poison === null || lsn >= this.#poison) {
					this.#replays = 0;
					this.#poison = null;
				}
			},
			failed: (lsn) => {
				this.#replays++;
				if (lsn !== null && (this.#poison === null || lsn > this.#poison)) {
					this.#poison = lsn;
				}
			},
			close,
		};
	}

	async subscribe(
		event: string,
		fn: Subscriber["fn"],
		onsubscribe: () => void = noop,
		onerror?: Subscriber["onerror"],
	) {
		event = parse_event(event);

		if (!this.#connection) {
			this.#connection = this.#init();
		}

		const subscriber = { fn, onsubscribe, onerror },
			fns = this.#subscribers.get(event) ?? new Set<Subscriber>();
		fns.add(subscriber);
		this.#subscribers.set(event, fns);

		const unsubscribe = () => {
			fns.delete(subscriber);
			if (fns.size === 0) {
				this.#subscribers.delete(event);
			}
		};

		return this.#connection.then(
			() => {
				onsubscribe();
				return { unsubscribe, state: this.#state, sql: this.sql };
			},
			(error: Error) => {
				unsubscribe();
				this.#connection = null;
				throw error;
			},
		);
	}

	#restart() {
		// At once the first time; then, after a failed restart or for a replay, with an exponential
		// backoff of at most 10 s
		const delay =
			this.#retries === 0 && this.#replays === 0
				? 0
				: Math.min(100 * 2 ** (this.#retries + this.#replays), 10000);
		this.#retries++;
		log.subscribe.warn(
			"restarting replication from slot {slot} on {target} in {delay} ms (attempt {retries}" +
				(this.#replays ? ", replay {replays} of a transaction that a subscriber failed)" : ")") +
				(this.#persistent
					? ""
					: "; the temporary slot was dropped with its connection, so changes committed before the new one exists are not delivered"),
			{
				slot: this.#slot,
				target: this.#where,
				delay,
				retries: this.#retries,
				replays: this.#replays,
			},
		);
		this.#connection = new Promise<void>((r) => this.#timers.setTimeout(r, delay))
			.then(() => (this.#ended ? null : this.#init()))
			.then(
				(x) => {
					this.#retries = 0;
					if (!this.#ended) {
						this.#subscribers.forEach((event) => event.forEach(({ onsubscribe }) => onsubscribe()));
					}
					return x;
				},
				(error: Error) => {
					report(
						this.#subscribers,
						error,
						"replication from slot {slot} on {target} failed",
						"",
						"warning",
						{
							slot: this.#slot,
							target: this.#where,
						},
					);
					if (!this.#ended) {
						this.#restart();
					}
				},
			);
		this.#connection.catch(noop);
	}

	async #init() {
		if (!this.#options.publications) {
			throw new Error("Missing publication names");
		}

		await this.sql
			.unsafe(
				`CREATE_REPLICATION_SLOT ${this.#slot}${this.#persistent ? "" : " TEMPORARY"} LOGICAL pgoutput NOEXPORT_SNAPSHOT`,
			)
			.then(
				() => {
					log_at(
						log.subscribe,
						this.#persistent ? "info" : "debug",
						this.#persistent
							? "created replication slot {slot} on {target}"
							: "created temporary replication slot {slot} on {target}",
						{ slot: this.#slot, target: this.#where },
					);
				},
				(error: Failure) => {
					if (!this.#persistent || error.code !== "42710") {
						throw error;
					}
					log.subscribe.debug("using existing replication slot {slot} on {target}", {
						slot: this.#slot,
						target: this.#where,
					});
				},
			);

		const query = this.sql.unsafe(
			`START_REPLICATION SLOT ${this.#slot} LOGICAL 0/0 (proto_version '1', publication_names '${this.#options.publications}')`,
		);
		query.catch(noop);
		const stream = await query.writable();
		this.#current = new Stream(stream, this.#owner);
		this.#state.pid = query.state && query.state.pid;
		this.#state.secret = query.state && query.state.secret;
		log.subscribe.info(
			"replication stream started from slot {slot} on {target} for publications {publications} (backend pid {pid})",
			{
				slot: this.#slot,
				target: this.#where,
				publications: this.#options.publications,
				pid: this.#state.pid,
			},
		);
		return this.#current;
	}
}

/**
 * Gives `error` to the onerror handlers (`subscriber`'s, or every subscriber's for an error of
 * the stream), and logs it: at `level`, or at error if no handler got it, as this line is then
 * the only report.
 * @param subscribers - the subscribers of each event
 * @param what - what failed, with `{name}` placeholders of `properties`
 * @param then - what follows, such as `; restarting ...`; "" for nothing
 */
function report(
	subscribers: Map<string, Set<Subscriber>>,
	error: unknown,
	what: string,
	then: string,
	level: LogLevel,
	properties: Record<string, unknown>,
	subscriber?: Subscriber,
) {
	const handlers = subscriber
		? [subscriber.onerror]
		: [...subscribers.values()].flatMap((subs) => [...subs].map((s) => s.onerror));

	const listeners = handlers.filter((fn): fn is (error: Error) => void => typeof fn === "function");
	listeners.forEach((fn) => fn(error as Error));
	log_at(
		log.subscribe,
		listeners.length ? level : "error",
		what + (listeners.length ? "" : " (no onerror handler)") + then + ": {reason}",
		{ ...properties, reason: reason(error), error },
	);
}

/** What a Stream needs of the Subscribe that started it */
type Owner = {
	/** The subscribers of each event */
	subscribers: Map<string, Set<Subscriber>>;
	/** Whether the slot outlives its connection (`options.slot`), so that a failed transaction is delivered again */
	persistent: boolean;
	slot: string;
	/** The pool's target, as the log lines name it */
	where: string;
	timers: Timers;
	/** The parsers of the pool that streams the replication, by type OID */
	parsers: Options["parsers"];
	transform: Options["transform"];
	/** Called once the subscribers have handled the transaction that committed at `lsn` */
	handled(lsn: bigint): void;
	/**
	 * Called when a subscriber failed and the stream ends, so that the transaction is delivered again.
	 * @param lsn - the LSN of the transaction that the stream was in; null if it was in none
	 */
	failed(lsn: bigint | null): void;
	/** Closes the connection of the stream, after which the Subscribe starts a new stream */
	close(): unknown;
};

/**
 * One replication stream: gives each change to its subscribers, a transaction at a time, and
 * tells the server how far the subscribers have got
 */
class Stream {
	readonly #stream: Duplex;
	readonly #owner: Owner;
	/** What parse() calls for the messages of a transaction; made once, as parse() runs for each message */
	readonly #handlers: Message;
	readonly #relations: Record<number, postgres.RelationInfo> = {};
	#acked = 0n;
	#received = 0n;
	#transaction: Transaction | null = null;
	// The promise of the subscribers' handling of the changes so far, while one is pending
	#queue: Promise<unknown> | null = null;
	#failed = false;
	#stopped = false;
	#timer: Timer | null;
	#soon: ReturnType<Timers["setImmediate"]> | null = null;

	/**
	 * @param stream - the COPY stream of a START_REPLICATION query
	 * @param owner - the Subscribe that started the query
	 */
	constructor(stream: Duplex, owner: Owner) {
		this.#stream = stream;
		this.#owner = owner;
		this.#handlers = {
			begin: (x) => this.#begin(x),
			commit: (x) => this.#commit(x),
			change: (row, info) => this.#change(row, info),
		};
		this.#timer = owner.timers.setTimeout(() => this.#tick(), status_interval);
		stream.on("data", (x: Buffer) => this.#data(x));
		stream.on("error", (error: Error) => {
			if (!this.#failed) {
				report(
					this.#owner.subscribers,
					error,
					"replication from slot {slot} on {target} failed",
					"",
					"warning",
					{
						slot: this.#owner.slot,
						target: this.#owner.where,
					},
				);
			}
		});
		stream.on("close", () => {
			const unexpected = !this.#stopped;
			this.stop();
			if (unexpected) {
				this.#owner.close();
			}
		});
	}

	#data(x: Buffer) {
		if (x[0] === 0x77) {
			this.#received = max(this.#received, x.readBigUInt64BE(9));
			parse(
				x.subarray(25),
				this.#relations,
				this.#owner.parsers,
				this.#handlers,
				this.#owner.transform,
			);
		} else if (x[0] === 0x6b) {
			this.#received = max(this.#received, x.readBigUInt64BE(1));
			if (this.#idle()) {
				this.#acked = max(this.#acked, this.#received);
			}
			if (x[17]) {
				this.#status();
			}
		}
	}

	#begin(x: Begin) {
		this.#transaction = { lsn: x.lsn, time: x.time, xid: x.xid };
	}

	#commit(x: Commit) {
		if (this.#began("a Commit")) {
			this.#transaction = null;
			this.#run(() => {
				this.#owner.handled(x.lsn);
				this.#confirm(x.end);
			});
		}
	}

	#change(row: postgres.Row | null, info: Change) {
		const open = this.#began("a change");
		if (open) {
			info.lsn = lsn_to_string(open.lsn);
			info.time = open.time;
			info.xid = open.xid;
			this.#run(() => this.#handle(row, info));
		}
	}

	/**
	 * @param what - the message that came, for the error
	 * @returns the transaction that the stream is in; or null, having failed the stream, as the
	 *   message came outside one
	 */
	#began(what: string) {
		if (this.#transaction === null) {
			this.#stream.destroy(new Error("The replication stream sent " + what + " before a Begin"));
		}
		return this.#transaction;
	}

	#run(fn: () => unknown) {
		if (this.#failed || this.#stopped) {
			return;
		}

		if (this.#queue) {
			this.#queue = this.#queue.then(() => (this.#failed || this.#stopped ? null : fn()));
			return;
		}

		const result = fn();
		if (result instanceof Promise) {
			this.#queue = result;
			this.#stream.pause();
			this.#drain(result);
		}
	}

	/** Resumes the stream once `at` (the `#queue`), and what queued behind it, have settled */
	#drain(at: Promise<unknown>) {
		at.then(() => {
			if (this.#queue !== at) {
				if (this.#queue) {
					this.#drain(this.#queue);
				}
				return;
			}

			this.#queue = null;
			if (!this.#stopped && !this.#failed) {
				this.#stream.resume();
			}
		}, noop);
	}

	/** Confirms the transaction whose changes the subscribers have handled, up to `lsn`, the LSN of its end */
	#confirm(lsn: bigint) {
		this.#acked = max(this.#acked, lsn);
		if (this.#owner.persistent && !this.#soon) {
			this.#soon = this.#owner.timers.setImmediate(() => {
				this.#soon = null;
				this.#status();
			});
		}
	}

	#handle(row: postgres.Row | null, info: Change) {
		const path = info.relation.schema + "." + info.relation.table,
			key =
				row && info.relation.keys.length ? "=" + info.relation.keys.map((x) => row[x.name]) : "",
			pending: Promise<unknown>[] = [];

		this.#call(pending, "*", row, info);
		this.#call(pending, "*:" + path, row, info);
		if (key) {
			this.#call(pending, "*:" + path + key, row, info);
		}
		this.#call(pending, info.command, row, info);
		this.#call(pending, info.command + ":" + path, row, info);
		if (key) {
			this.#call(pending, info.command + ":" + path + key, row, info);
		}
		return pending.length ? Promise.all(pending) : null;
	}

	#call(pending: Promise<unknown>[], event: string, row: postgres.Row | null, info: Change) {
		const fns = this.#owner.subscribers.get(event);
		if (fns) {
			fns.forEach((subscriber) => {
				let result: unknown;
				try {
					// The change has the transaction's fields by now: it is a ReplicationEvent
					result = subscriber.fn(row, info as postgres.ReplicationEvent, event);
				} catch (error) {
					return this.#fail(error, subscriber, event);
				}
				if (thenable(result)) {
					pending.push(
						Promise.resolve(result).catch((error) => this.#fail(error, subscriber, event)),
					);
				}
			});
		}
	}

	/**
	 * Reports that `subscriber` (of `event`) threw or rejected, and, with a owner.persistent slot, ends
	 * the stream so that the transaction is delivered again, once the stream has restarted.
	 */
	#fail(error: unknown, subscriber: Subscriber, event: string) {
		const retrying = this.#owner.persistent && !this.#failed;
		report(
			this.#owner.subscribers,
			error,
			"subscriber of {event} on {target} failed",
			retrying
				? "; restarting replication from slot {slot} to deliver the transaction again"
				: this.#owner.persistent
					? ""
					: "; the callback is not retried",
			this.#owner.persistent ? "warning" : "error",
			{ event, target: this.#owner.where, slot: this.#owner.slot },
			subscriber,
		);
		if (!retrying) {
			return;
		}

		this.#failed = true;
		this.#owner.failed(this.#transaction === null ? null : this.#transaction.lsn);
		this.#queue = null;
		this.stop();
		this.#stream.destroy(new Error("A subscriber failed, so the transaction is delivered again"));
		this.#owner.close();
	}

	#idle() {
		return !this.#transaction && !this.#queue;
	}

	#tick() {
		this.#timer = null;
		if (this.#stopped) {
			return;
		}

		this.#status();
		this.#timer = this.#owner.timers.setTimeout(() => this.#tick(), status_interval);
	}

	#status() {
		if (this.#stopped || this.#stream.destroyed || !this.#stream.writable) {
			return;
		}

		const x = Buffer.alloc(34);
		x[0] = 0x72;
		x.writeBigUInt64BE(this.#acked, 1);
		x.writeBigUInt64BE(this.#acked, 9);
		x.writeBigUInt64BE(this.#acked, 17);
		x.writeBigInt64BE(BigInt(Date.now()) * 1000n - epoch, 25);
		this.#stream.write(x);
	}

	async finish() {
		if (this.#queue) {
			await this.#queue.catch(noop);
		}
		if (!this.#failed) {
			if (this.#idle()) {
				this.#acked = max(this.#acked, this.#received);
			}
			this.#status();
		}
		this.stop();
		if (!this.#stream.destroyed) {
			await new Promise((r) => {
				this.#stream.once("close", r);
				this.#stream.end();
			});
		}
		log.subscribe.debug("replication from slot {slot} on {target} stopped", {
			slot: this.#owner.slot,
			target: this.#owner.where,
		});
	}

	stop() {
		if (this.#stopped) {
			return;
		}

		this.#stopped = true;
		if (this.#timer) {
			this.#owner.timers.clearTimeout(this.#timer);
		}
		if (this.#soon) {
			this.#owner.timers.clearImmediate(this.#soon);
		}
		this.#timer = this.#soon = null;
	}
}

/** The transaction that the replication messages are part of, from its Begin to its Commit */
type Transaction = {
	lsn: bigint;
	/** When it committed */
	time: Date;
	xid: number;
};

function max(a: bigint, b: bigint) {
	return a > b ? a : b;
}

function Time(x: bigint) {
	return new Date(Date.UTC(2000, 0, 1) + Number(x / 1000n));
}

function parse(
	x: Buffer,
	relations: Record<number, postgres.RelationInfo>,
	parsers: Options["parsers"],
	message: Message,
	transform: Options["transform"],
) {
	const type = x[0];
	if (type === 82) {
		let i = 1;
		const r: postgres.RelationInfo = (relations[x.readUInt32BE(i)] = {
			schema: x.toString("utf8", (i += 4), (i = x.indexOf(0, i))) || "pg_catalog",
			table: x.toString("utf8", i + 1, (i = x.indexOf(0, i + 1))),
			columns: Array(x.readUInt16BE((i += 2))),
			keys: [],
		});
		i += 2;

		let column_index = 0,
			column: postgres.ColumnInfo;

		while (i < x.length) {
			column = r.columns[column_index++] = {
				key: x[i++],
				name: transform.column.from
					? transform.column.from(x.toString("utf8", i, (i = x.indexOf(0, i))))
					: x.toString("utf8", i, (i = x.indexOf(0, i))),
				type: x.readUInt32BE((i += 1)),
				parser: parsers[x.readUInt32BE(i)],
				atttypmod: x.readUInt32BE((i += 4)),
			};

			if (column.key) {
				r.keys.push(column);
			}
			i += 4;
		}
	} else if (type === 66) {
		message.begin({
			lsn: x.readBigUInt64BE(1),
			time: Time(x.readBigInt64BE(9)),
			xid: x.readUInt32BE(17),
		});
	} else if (type === 67) {
		message.commit({ lsn: x.readBigUInt64BE(2), end: x.readBigUInt64BE(10) });
	} else if (type === 73) {
		const relation = relations[x.readUInt32BE(1)];
		message.change(tuples(x, relation.columns, 8, transform).row, {
			command: "insert",
			relation,
		});
	} else if (type === 68) {
		let i = 1;
		const relation = relations[x.readUInt32BE(i)];
		i += 4;
		const key = x[i] === 75;
		message.change(
			key || x[i] === 79 ? tuples(x, relation.columns, (i += 3), transform).row : null,
			{ command: "delete", relation, key },
		);
	} else if (type === 85) {
		let i = 1;
		const relation = relations[x.readUInt32BE(i)];
		i += 4;
		const key = x[i] === 75;
		const xs = key || x[i] === 79 ? tuples(x, relation.columns, (i += 3), transform) : null;

		if (xs) {
			i = xs.i;
		}

		const { row } = tuples(x, relation.columns, i + 3, transform);
		message.change(row, { command: "update", relation, key, old: xs && xs.row });
	} else if (type === 84) {
		const count = x.readUInt32BE(1),
			flags = x[5];
		for (let i = 0; i < count; i++) {
			message.change(null, {
				command: "truncate",
				relation: relations[x.readUInt32BE(6 + i * 4)],
				cascade: (flags & 1) === 1,
				restartIdentity: (flags & 2) === 2,
			});
		}
	}
}

function tuples(
	x: Buffer,
	columns: postgres.ColumnInfo[],
	xi: number,
	transform: Options["transform"],
) {
	let type: number, column: postgres.ColumnInfo, value: unknown;

	const row: Record<string, unknown> = {};
	for (let i = 0; i < columns.length; i++) {
		type = x[xi++];
		column = columns[i];
		value =
			type === 110
				? null
				: type === 117
					? undefined
					: column.parser(x.toString("utf8", xi + 4, (xi += 4 + x.readUInt32BE(xi))));

		// The transform gets the replication's column record, not a query's Column, which it is declared for
		value = transform.value.from
			? transform.value.from(value, column as unknown as postgres.Column<string>)
			: value;
		if (column.name === "__proto__") {
			own(row, column.name, value);
		} else {
			row[column.name] = value;
		}
	}

	return { i: xi, row: transform.row.from ? transform.row.from(row) : row };
}

/**
 * @param x - a pattern of sql.subscribe(): `operation:schema.table=primary_key`, each part optional
 * @returns the pattern as the events are keyed: the operation in lower case, or `*`; then `:`, the
 *          schema (`public` by default) and the table, if a table is given; then `=` and the key
 */
export function parse_event(x: string) {
	// Every part is optional, so any string matches. An operation ends with ":" or the pattern, so
	// that a table named like `deleted_items` is not read as `delete` and `d_items`.
	const [, command, path, key] =
		x.match(/^(?:(\*|insert|update|delete|truncate)?(?::|$))?([^=]+)?(?:=(.+))?/i) ?? [];

	return (
		// Events come with the command in lower case
		(command ? command.toLowerCase() : "*") +
		(path ? ":" + (path.indexOf(".") === -1 ? "public." + path : path) : "") +
		(key ? "=" + key : "")
	);
}
