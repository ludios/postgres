import { open as startup } from "./startup.ts";
import type { Signal } from "./startup.ts";
import { Connection } from "./connection.ts";
import type { Events } from "./connection.ts";
import { Query } from "./query.ts";
import { Errors, PostgresError, copy_error, query_error } from "./errors.ts";
import { channels, listened } from "./diagnostics.ts";
import {
	Throttle,
	guarded,
	lease_name,
	log,
	log_at,
	logged_every_ms,
	reason,
	slow_query_ms,
	target,
	tenths,
} from "./log.ts";
import type { Options, Timer, Timers } from "./index.ts";
import type { Ready } from "./startup.ts";
import type { Built } from "./build.ts";
import type { Failure } from "./errors.ts";
import type { Types } from "./types.ts";

/**
 * Milliseconds. A query estimated to take at least this long is slow, and the scheduler keeps slow
 * queries together, so that quick queries don't wait behind them.
 */
const slow = 100;

/**
 * Milliseconds. A query estimated to take less than this long is quick, and the pool places it
 * without the scheduler, unless a connection that can take it has an exchange estimated to take at
 * least this long.
 */
export const notable = 5;

/**
 * Milliseconds that the queue of requests waiting for a connection stays non-empty before the pool
 * logs it: a shorter wait is a burst that the pool absorbs.
 */
const congested_after = 1000;

/** Milliseconds between the watchdog's checks: see #watch() */
const watch_every = 10_000;

/**
 * A congestion of the pool (a time in which requests wait for a connection without a break): when
 * it began, and when it was last logged (null before the first line)
 */
type Congestion = { since: number; logged: number | null };

/**
 * An outage of the pool: the time in which its attempts to open a connection fail, from the first
 * failed attempt until #recovered() ends it, because a new connection can take queries or the types
 * have loaded. Connections opened before the outage may serve queries throughout it.
 */
type Outage = {
	/** When the first attempt failed, or a connection closed while it waited for the pool's types */
	since: number;
	/**
	 * How many attempts have failed in a row in the outage; at least 1 (after #attempted() has counted
	 * the first). Attempts that were in progress together count as one: see `retrying`.
	 */
	attempts: number;
	/**
	 * Whether an attempt has begun since the latest failure that `attempts` counts. The next failure
	 * is counted only if one has: a failure of an attempt that began earlier, alongside the counted
	 * one, doesn't show that the server is still down.
	 */
	retrying: boolean;
	/** How many of the latest attempts in a row got a FATAL error after the login, while loading the types */
	stopped: number;
	/** When the next attempt may be made */
	next_attempt: number;
	/** The timer of the next attempt, while one is scheduled */
	timer: Timer | null;
	/** The error that new jobs may fail with at once (see #fail_fast()), in a box since it may be falsy; null while the failures look transient */
	failure: { error: Failure } | null;
	/** How many requests the pool has rejected during the outage */
	rejected: number;
};

/** A Connection, with the fields that the pool keeps on it, all of which `opened` sets */
type Pooled = Connection & {
	/** The index of the host (in `options.host`) that the connection went to. */
	index: number;
	/**
	 * Whether the connection waits for the pool's types to load (on this connection or on
	 * another one) before it takes queries.
	 */
	loading: boolean;
	/** When the connection last became idle; 0 if never. */
	idle_since: number;
	/** Closes the connection after `idle_timeout`. */
	idle_timer: Timer | null;
	/** Retires the connection after `max_lifetime`. */
	life_timer: Timer | null;
	/**
	 * The kind of the lease ("transaction" or "reserve") that released the connection while queries
	 * were still in flight; null if none did.
	 */
	releasing: string | null;
	/** Why the connection closes as soon as it has no lease and nothing in flight; null if it does not */
	retiring: string | null;
	/** Called once the connection closes. */
	retired: Array<() => void>;
};

/**
 * A connection leased to one job (a transaction, or a reserve()) until released; the job's queries
 * are sent through it.
 */
export type Lease = {
	/** The job's kind: "transaction" or "reserve" */
	kind: string;
	/** The error that closed the connection while it was leased, if any */
	error: Error | null;
	connection: Pooled;
	/** Rejects with the error that closed the connection while it was leased; never resolves */
	closed: Promise<never>;
	readonly released: boolean;
	/** Sends `q` on the connection, once the queries sent before it have been written */
	send(q: Query): void;
	/** Gives the connection back to the pool, or closes it if it is not idle */
	release(): void;
	onclose(error: Error): void;
};

/** The scheduler's knowledge of a statement text */
export type Cost = {
	/** The estimated time that the text takes to run, in ms; undefined until it has run */
	est: number | undefined;
};

/** A statement text that the scheduler knows */
type Known = Cost & {
	text: string;
	/** Whether the text opens a transaction, so that its query must run alone; undefined until tested */
	alone: boolean | undefined;
};

/** What waits for a connection: a query to run on one, a describe, or a lease */
type Job = Waiting & (QueryJob | DescribeJob | LeaseJob);

/** What every job has while it waits */
type Waiting = {
	/** The `queue_timeout` timer, while the job waits with a `queue_timeout` */
	timer: Timer | null;
	/** When the job began to wait for a connection; 0 while it has not waited */
	since: number;
};

/** A query to send on a connection */
type QueryJob = {
	kind: "query";
	q: Query;
	/** The text, for a query of the simple protocol; null for one of the extended protocol */
	simple: string | null;
	/** The statement, for a query of the extended protocol, which #pick() prefers a connection that has prepared */
	statement: Statement | null;
	/** Whether the query needs the connection to itself */
	exclusive: boolean;
};

/** A Describe of query `q`: `run` sends it on the connection */
type DescribeJob = {
	kind: "describe";
	q: Query;
	run: (c: Pooled) => void;
};

/** A lease of a connection, for a transaction or a reserve() */
type LeaseJob = {
	kind: "lease";
	/** The lease's kind: "transaction" or "reserve" */
	lease: Lease["kind"];
	resolve: (lease: Lease) => void;
	reject: (error: Error) => void;
	/** When the job was queued, for the "lease" event; 0 if nobody listens to the pool channel */
	queued: number;
};

/** A statement text's entry in the cache of prepared statements */
export type Statement = {
	/** The parameter types and the text, which the cache is keyed by; null for an unnamed statement */
	key: string | null;
	/** Whether the entry is still in the cache */
	live: boolean;
	/** The statement's name on the server; "" for an unnamed statement */
	name: string;
	text: string;
	/** Whether the text ends a transaction; undefined until tested */
	ends: boolean | undefined;
	/** The parameter and column types that the server described last; undefined until described */
	shape: string | undefined;
	/** Counts the changes of `shape`, so that a connection's entry for an older shape is stale */
	version: number;
	/** The cache's clock when the statement was last used, for eviction */
	used: number;
	/** The scheduler's cost of the text, or null without the scheduler */
	cost: Cost | null;
	/** Whether the text opens a transaction, so that its query must run alone; undefined until tested */
	alone?: boolean | undefined;
};

/** A statement of the cache, which is keyed by `key`: the parameter types and the text */
type Named = Statement & { key: string };

/**
 * @param backoff - the `backoff` option: a function of how many attempts have failed in a row, or
 *   the seconds to wait, or false for no wait
 * @param retries - how many attempts have failed in a row (the pool counts attempts that were in
 *   progress together as one)
 * @returns how many seconds to wait before the next attempt
 */
export function backoff_seconds(backoff: Options["backoff"], retries: number) {
	return typeof backoff === "function" ? backoff(retries) : Number(backoff);
}

const begins = /\bbegin\b/i,
	starts = /\bstart\b/gi,
	transaction = /^transaction\b/i;

function opens(text: string) {
	if (begins.test(text)) {
		return true;
	}

	starts.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = starts.exec(text))) {
		const from = match.index + 5;
		let i = from;
		while (true) {
			while (i < text.length && /\s/.test(text[i])) {
				i++;
			}

			if (text[i] !== "/" || text[i + 1] !== "*") {
				break;
			}

			const end = text.indexOf("*/", i + 2);
			if (end === -1) {
				return false;
			}

			i = end + 2;
		}

		if (i > from && transaction.test(text.slice(i, i + 12))) {
			return true;
		}

		starts.lastIndex = Math.max(starts.lastIndex, i);
	}

	return false;
}

function alone(x: Known | Statement) {
	return x.alone === undefined ? (x.alone = opens(x.text)) : x.alone;
}

/**
 * A cancel request for a query with another written behind it isn't sent, since the request could
 * cancel that one instead (see stop() in connection.ts). So a query that may be canceled runs alone:
 * the pool gives it a connection with nothing in flight (see plain()), and the connection writes
 * nothing behind it until it has finished. On a lease, the connection also waits for what is in
 * flight to end before it writes the query (see release() in connection.ts).
 *
 * @param q - a query, whose `cost` is set if the scheduler is on
 * @returns whether `q` has a signal (see Query.signal()), unless the scheduler's estimate of its
 *   statement is under `slow` milliseconds: such a statement is pipelined as usual, and a cancel of
 *   it is refused if another query was written behind it
 */
function lonely(q: Query) {
	return q.aborts !== null && !(q.cost && q.cost.est !== undefined && q.cost.est < slow);
}

/** @returns whether `job` is a query that may be pipelined behind other queries on a connection */
function plain(job: Job | undefined): job is Waiting & QueryJob {
	return job !== undefined && job.kind === "query" && !job.exclusive && !lonely(job.q);
}

/**
 * @returns whether `job` may go on a connection that has queries in flight: it is not a lease, not
 *   exclusive, and not a query that must run alone (see lonely())
 */
function pipelined(job: Job) {
	return job.kind === "describe" || plain(job);
}

function usable(c: Pooled) {
	return (
		!c.closed && !c.closing && !c.lease && !c.releasing && !c.retiring && !c.exclusive && !c.loading
	);
}

/**
 * @returns whether `error`, which failed a query, is the server's answer to it, and not the end of
 * its session: a FATAL or PANIC error is the latter, as when the backend was terminated (57P01)
 */
function answered(error: unknown) {
	return error instanceof PostgresError && error.severity !== "FATAL" && error.severity !== "PANIC";
}

function ended(lease: Lease) {
	return Errors.generic("UNSAFE_TRANSACTION", "The " + lease.kind + " has ended");
}

/** How a Queue emptied: by shift() (an element was handed out), by take(), or by remove() */
export type Emptied = "served" | "taken" | "removed";

/**
 * A FIFO queue of T, whose shift() is O(1). An element is never undefined, which marks an emptied
 * slot.
 */
export class Queue<T extends {}> {
	readonly #onempty: (how: Emptied) => void;
	// Shifted slots are cleared, so that the queue does not keep what it gave out
	#xs: (T | undefined)[] = [];
	#head = 0;

	/** @param onempty - called whenever shift(), take() or remove() empties the queue, with which of them did */
	constructor(onempty: (how: Emptied) => void = () => {}) {
		this.#onempty = onempty;
	}

	get length() {
		return this.#xs.length - this.#head;
	}

	push(x: T) {
		this.#xs.push(x);
	}

	/** @returns the first element, or undefined if the queue is empty */
	peek() {
		return this.#xs[this.#head];
	}

	/** @returns the first element, which the queue drops; throws if the queue is empty */
	shift() {
		const x = this.#xs[this.#head];
		if (x === undefined) {
			throw new Error("Bug: shift() of an empty Queue");
		}
		this.#xs[this.#head++] = undefined;
		if (this.#head === this.#xs.length) {
			this.#xs = [];
			this.#head = 0;
			this.#onempty("served");
		} else if (this.#head > 1024 && this.#head * 2 > this.#xs.length) {
			this.#xs = this.#xs.slice(this.#head);
			this.#head = 0;
		}
		return x;
	}

	/** @returns every element, in order; the queue drops them all */
	take() {
		const all = this.#xs.slice(this.#head).filter((x): x is T => x !== undefined);
		this.#xs = [];
		this.#head = 0;
		if (all.length) {
			this.#onempty("taken");
		}
		return all;
	}

	/**
	 * Drops the first element that `fn` returns true for.
	 * @returns whether there was one
	 */
	remove(fn: (x: T) => boolean) {
		for (let i = this.#head; i < this.#xs.length; i++) {
			const x = this.#xs[i];
			if (x !== undefined && fn(x)) {
				this.#xs.splice(i, 1);
				if (this.#head === this.#xs.length) {
					this.#xs = [];
					this.#head = 0;
					this.#onempty("removed");
				}
				return true;
			}
		}
		return false;
	}
}

const limit = 2000;

/** A pool's statements: the cache of its prepared statements, and what its scheduler knows of each text */
class Statements {
	readonly #scheduler: boolean;
	readonly #prefix = Math.random().toString(36).slice(2, 10);
	readonly #map = new Map<string, Named>();
	readonly #templates = new WeakMap<TemplateStringsArray | string[], Map<string, Statement>>();
	#counter = 1;
	#clock = 0;
	readonly #texts = new Map<string, Known>();

	/**
	 * @param scheduler - whether the pool's scheduler is on, so that an unnamed statement has the
	 *   cost of its text
	 */
	constructor(scheduler: boolean) {
		this.#scheduler = scheduler;
	}

	/**
	 * @returns what the scheduler knows of `text`: one record for each text, which this makes if
	 *   there is none
	 */
	known(text: string) {
		let x = this.#texts.get(text);
		if (x) {
			return x;
		}

		this.#texts.set(text, (x = { text, est: undefined, alone: undefined }));
		if (this.#texts.size > limit) {
			for (const oldest of this.#texts.keys()) {
				this.#texts.delete(oldest);
				break;
			}
		}
		return x;
	}

	#unnamed(text: string): Statement {
		return {
			key: null,
			live: false,
			name: "",
			text,
			ends: undefined,
			shape: undefined,
			version: 0,
			used: 0,
			cost: this.#scheduler ? this.known(text) : null,
		};
	}

	#evict() {
		let oldest: Named | undefined;
		for (const x of this.#map.values()) {
			if (oldest === undefined || x.used < oldest.used) {
				oldest = x;
			}
		}
		if (oldest !== undefined) {
			oldest.live = false;
			this.#map.delete(oldest.key);
		}
	}

	#add(key: string, text: string) {
		const statement: Named = {
			key,
			live: true,
			name: this.#prefix + this.#counter++,
			text,
			ends: undefined,
			shape: undefined,
			version: 0,
			used: this.#clock++,
			cost: { est: undefined },
			alone: undefined,
		};
		this.#map.set(key, statement);
		if (this.#map.size > limit) {
			this.#evict();
		}
		return statement;
	}

	#set(strings: TemplateStringsArray | string[]) {
		const x = new Map<string, Statement>();
		this.#templates.set(strings, x);
		return x;
	}

	/**
	 * @param built - a query as built: its text and parameter types
	 * @param prepare - whether the query runs as a prepared statement
	 * @returns the statement for the query: the cache's entry for its text and parameter types, which
	 *   this makes if there is none; or, without `prepare`, a new unnamed statement
	 */
	get(built: Built, prepare: boolean) {
		if (!prepare) {
			return this.#unnamed(built.text);
		}

		const tagged =
				!built.dynamic && (this.#templates.get(built.strings) || this.#set(built.strings)),
			cached = tagged && tagged.get(built.types);

		if (cached && cached.live) {
			cached.used = this.#clock++;
			return cached;
		}

		const key = built.types + "\0" + built.text;
		let statement = this.#map.get(key);
		if (statement) {
			statement.used = this.#clock++;
		} else {
			statement = this.#add(key, built.text);
		}
		if (tagged) {
			tagged.set(built.types, statement);
		}
		return statement;
	}

	/** Empties the cache of prepared statements; the pool calls this once it has no connection left. */
	clear() {
		this.#map.forEach((x) => (x.live = false));
		this.#map.clear();
	}
}

/**
 * The connections to one target: opens and closes them, places each query on one of them (behind
 * the queries in flight, or alone) or queues it, leases one for a transaction or a reservation,
 * and loads the types
 */
export class Pool {
	readonly #options: Options;
	readonly #types: Types;
	readonly #timers: Timers;
	readonly #statements: Statements;
	readonly #connections = new Set<Pooled>();
	readonly #waiting: Queue<Job>;
	/** What each connection gets of the pool */
	readonly #events: Events;
	readonly #work = { fast: 0, slow: 0, at: 0 };
	// How many queries a connection may have in flight before the pool places no more queries on
	// it: max_pipeline, but at least 1. A lease's queries go to its connection without this limit.
	readonly #max_inflight: number;
	readonly #signal: Signal = { aborted: false, attempts: new Set() };
	// The indexes of the hosts that the next connections try first, the next connection's first: see
	// #replace()
	readonly #replacing: number[] = [];
	// The pool's target, as its log lines name it
	readonly #where: string;
	// Counts the waits for a connection that timed out, for the lines about them
	readonly #queue_timeouts = new Throttle();
	#opening = 0;
	#ending: Promise<void> | null = null;
	// Resolves `#ending`, once the pool has finished ending.
	#resolve_ending: (() => void) | null = null;
	#used = false;
	#end_timer: Timer | null = null;
	// The outage that the pool is in, if any: see #attempted() and #recovered()
	#outage: Outage | null = null;
	#types_loaded: boolean;
	#types_error: Failure | null = null;
	#types_failed = 0;
	#types_loading = false;
	// Whether the pool has had a connection
	#ever = false;
	// Whether the pool lost its last connection (not through an orderly close) since it last had one
	#reconnect = false;
	// The congestion that the pool is in, if any: see #congested()
	#congestion: Congestion | null = null;
	// The timer of the watchdog, while it runs: see #watch()
	#watchdog: Timer | null = null;
	// When end() was called, and when the watchdog last logged that the pool is still ending
	#ending_since = 0;
	#ending_logged = 0;

	/**
	 * @param options - the pool's options
	 * @param types - the pool's types, which the pool loads from the server (with `fetch_types`)
	 */
	constructor(options: Options, types: Types) {
		this.#options = options;
		this.#types = types;
		this.#timers = options.timers;
		this.#statements = new Statements(options.scheduler);
		this.#waiting = new Queue<Job>((how) => this.#queue_emptied(how));
		this.#events = {
			types,
			onready: (c: Pooled) => this.#onready(c),
			onclose: (c: Pooled, error: Failure, lease_error: Failure | null, orderly: boolean) =>
				this.#onclose(c, error, lease_error, orderly),
			onnotify: options.onnotify,
			onparameter: (k: string, v: string, c: Connection) => this.#onparameter(k, v, c),
			ontimed: (sample: number, t: number) => this.#ontimed(sample, t),
			trouble: new Throttle(),
		};
		this.#max_inflight = Math.max(1, options.max_pipeline);
		this.#where = target(options);
		this.#types_loaded = !options.fetch_types;
	}

	/** The pool's counts, which `sql.stats` gives */
	get stats() {
		return {
			connections: this.#connections.size,
			opening: this.#opening,
			idle: [...this.#connections].filter((x) => x.inflight === 0 && !x.lease).length,
			leased: [...this.#connections].filter((x) => x.lease).length,
			waiting: this.#waiting.length,
		};
	}

	#started(job: Job) {
		if (job.timer) {
			this.#timers.clearTimeout(job.timer);
			job.timer = null;
		}
	}

	#reject(job: Job, error: Error) {
		this.#started(job);
		if (job.kind === "lease") {
			job.reject(error);
		} else {
			job.q.reject(query_error(error, job.q, this.#options.debug));
		}
	}

	#hold(c: Pooled) {
		if (this.#options.unref_sockets) {
			c.ref();
		}
	}

	#unref<T extends { unref?: () => unknown } | null | undefined>(timer: T): T {
		if (this.#options.unref_sockets && timer && typeof timer.unref === "function") {
			timer.unref();
		}
		return timer;
	}

	/** @returns how many exchanges the connections have in flight, in all */
	#inflight() {
		let n = 0;
		this.#connections.forEach((c) => (n += c.inflight));
		return n;
	}

	/** @returns how many connections are leased */
	#leased() {
		let n = 0;
		this.#connections.forEach((c) => (n += c.lease ? 1 : 0));
		return n;
	}

	/**
	 * Publishes a message on the pool channel, if anyone listens to it.
	 * @param name - the event
	 * @param c - the connection that the event is about, or null
	 * @param extra - more fields for the message
	 */
	#event(name: string, c: Pooled | null, extra?: Record<string, unknown>) {
		const channel = channels.pool;
		if (!channel || !listened(channel)) {
			return;
		}

		channel.publish({
			event: name,
			connection: c ? c.id : null,
			host: c ? c.host : null,
			port: c ? c.port : null,
			database: this.#options.database,
			stats: this.stats,
			...extra,
		});
	}

	/**
	 * Logs waits for a connection that timed out.
	 * @param x - what the throttle reports: how many, in the last how many seconds
	 * @param kind - for the line of one request's own: what it was (`a query`, `sql.begin()` or
	 *   `sql.reserve()`); undefined for a flush, whose requests may be seconds old
	 */
	#log_timeouts(x: { count: number; since: number }, kind?: string) {
		if (kind !== undefined) {
			log.pool.warn(
				"{kind} waited {queue_timeout} s for a connection to {target} and was rejected with QUEUE_TIMEOUT",
				{ kind, queue_timeout: this.#options.queue_timeout, target: this.#where },
			);
		} else if (x.count === 1) {
			log.pool.warn(
				"one more request for a connection to {target} timed out in the last {since} s (queue_timeout {queue_timeout} s) and was rejected with QUEUE_TIMEOUT",
				{ since: x.since, queue_timeout: this.#options.queue_timeout, target: this.#where },
			);
		} else {
			log.pool.warn(
				"{count} requests for a connection to {target} timed out in the last {since} s (queue_timeout {queue_timeout} s) and were rejected with QUEUE_TIMEOUT",
				{
					count: x.count,
					since: x.since,
					queue_timeout: this.#options.queue_timeout,
					target: this.#where,
				},
			);
		}
	}

	/**
	 * Counts a wait for a connection that timed out, and logs it: at once, or, within
	 * `logged_every_ms` of the last such line, with the ones that came since (see Throttle).
	 * @param job - the request that timed out
	 */
	#timed_out(job: Job) {
		const x = this.#queue_timeouts.hit(this.#timers.now());
		if (x === null) {
			return;
		}
		this.#log_timeouts(x, job.kind === "lease" ? lease_name(job.lease) : "a query");
	}

	/**
	 * Logs the throttled counts that are due (see Throttle.flush()), or, at the pool's end, all of
	 * them (Throttle.drain()), as no line would come for them after it.
	 * @param t - now
	 * @param final - whether the pool ends
	 */
	#report_counts(t: number, final: boolean) {
		const timeouts = final ? this.#queue_timeouts.drain(t) : this.#queue_timeouts.flush(t);
		if (timeouts !== null) {
			this.#log_timeouts(timeouts);
		}
		const trouble = final ? this.#events.trouble.drain(t) : this.#events.trouble.flush(t);
		if (trouble !== null) {
			log.connection.error(
				trouble.count === 1
					? "one more server error about the server's own trouble (SQLSTATE class 53, 58 or XX) came from {target} in the last {since} s"
					: "{count} more server errors about the server's own trouble (SQLSTATE classes 53, 58 and XX) came from {target} in the last {since} s",
				{ count: trouble.count, target: this.#where, since: trouble.since },
			);
		}
	}

	/**
	 * Logs that requests wait for a connection, once the queue has been non-empty for
	 * `congested_after` without a break, and again every `logged_every_ms` while it stays so; the
	 * queue's emptying ends the congestion (see #queue_emptied()). The line gives the counts that
	 * tell a pool too small for its load, or a server too slow, from one that cannot connect.
	 * #drain() and #tick() call this, so the first line comes between `congested_after` and a
	 * watchdog period after the first wait.
	 */
	#congested() {
		const t = this.#timers.now();
		if (this.#waiting.length === 0) {
			return;
		}

		if (this.#congestion === null) {
			this.#congestion = { since: t, logged: null };
			return;
		}
		if (
			t - this.#congestion.since < congested_after ||
			(this.#congestion.logged !== null && t - this.#congestion.logged < logged_every_ms)
		) {
			return;
		}

		this.#congestion.logged = t;
		const oldest = this.#waiting.peek();
		log.pool.warn(
			"queue for a connection to {target} not empty for {secs} s: {waiting} requests waiting, the oldest for {oldest} s; {open} of {max} connections open ({leased} leased), {opening} opening",
			{
				target: this.#where,
				secs: tenths(t - this.#congestion.since),
				waiting: this.#waiting.length,
				oldest: tenths(oldest === undefined ? 0 : t - oldest.since),
				open: this.#connections.size,
				max: this.#options.max,
				leased: this.#leased(),
				opening: this.#opening,
			},
		);
	}

	/**
	 * Ends the congestion, if any, as the queue has emptied (the queue calls this), and logs that
	 * if the congestion was logged: with how the queue emptied, as only "served" means that the
	 * pool kept up again.
	 * @param how - how the queue emptied
	 */
	#queue_emptied(how: Emptied) {
		if (this.#congestion !== null && this.#congestion.logged !== null) {
			log.pool.info(
				how === "served"
					? "queue for a connection to {target} empty again after {secs} s"
					: how === "taken"
						? "queue for a connection to {target} empty after {secs} s, its requests rejected"
						: "queue for a connection to {target} empty after {secs} s, its last request timed out or cancelled",
				{ target: this.#where, secs: tenths(this.#timers.now() - this.#congestion.since) },
			);
		}
		this.#congestion = null;
		this.#keep_alive();
	}

	/**
	 * Starts the watchdog, unless it runs: every `watch_every`, while connections are open or
	 * opening, requests wait, or throttled counts wait to be reported, it checks for congestion
	 * (#congested()), for unfinished queries (each connection's unanswered()), for an end() that
	 * does not finish, and reports the counts.
	 */
	#watch() {
		this.#watchdog ??= this.#timers.setTimeout(() => this.#tick(), watch_every);
		this.#keep_alive();
	}

	/**
	 * With `unref_sockets`, has the watchdog's timer keep the process alive while requests wait for a
	 * connection, or for the pool to end: the timers and sockets of the attempts to connect don't, as
	 * the pool also makes attempts that nobody waits for. Otherwise the timer keeps no process alive.
	 */
	#keep_alive() {
		const timer = this.#watchdog;
		if (timer === null || typeof timer.unref !== "function") {
			return;
		}
		if (
			this.#options.unref_sockets &&
			(this.#waiting.length > 0 || this.#resolve_ending !== null)
		) {
			timer.ref();
		} else {
			timer.unref();
		}
	}

	#tick() {
		this.#watchdog = null;
		this.#congested();
		const t = this.#timers.now();
		this.#connections.forEach((c) => c.unanswered(t));
		this.#report_counts(t, false);
		if (this.#ending && this.#resolve_ending && t - this.#ending_logged >= logged_every_ms) {
			this.#ending_logged = t;
			log.pool.warn(
				"pool for {target} still ending after {secs} s: {connections} connections open ({leased} leased), {inflight} operations in flight, {waiting} requests waiting for a connection",
				{
					target: this.#where,
					secs: tenths(t - this.#ending_since),
					connections: this.#connections.size,
					leased: this.#leased(),
					inflight: this.#inflight(),
					waiting: this.#waiting.length,
				},
			);
		}
		if (
			this.#connections.size ||
			this.#opening ||
			this.#waiting.length ||
			this.#queue_timeouts.pending ||
			this.#events.trouble.pending
		) {
			this.#watch();
		}
	}

	#unwatch() {
		if (this.#watchdog !== null) {
			this.#timers.clearTimeout(this.#watchdog);
			this.#watchdog = null;
		}
	}

	/**
	 * Whether the pool may put one more query on connection `c`, behind the exchanges in flight:
	 * `c` is usable() and has fewer than `#max_inflight` exchanges in flight. A job that asks for a
	 * lease, and an exclusive job, also need `c` to have nothing in flight (see #pick()).
	 *
	 * @param c - One of `#connections`, in any state.
	 */
	#has_room(c: Pooled) {
		return c.inflight < this.#max_inflight && usable(c);
	}

	/**
	 * Whether the scheduler should place `job`, rather than leaving it on the connection with the
	 * fewest exchanges. It should when `job` isn't known to be quick, or when a connection that can
	 * take `job` has a notable exchange that `job` could wait behind.
	 *
	 * Only the connections where #has_room() is true are scanned: any other connection can't take
	 * `job`, so it can't make `job` wait. The connections skipped this way are also the ones that
	 * would cost the most to scan: a reserved connection has no limit on its exchanges, and in a
	 * saturated pool, most connections are full.
	 *
	 * @param job - A job that #pick() would pipeline on a busy connection (so it is not a lease and
	 *   not exclusive). #needed() reads only the estimate in `job.q.cost`.
	 */
	#needed(job: QueryJob | DescribeJob) {
		if (!job.q.cost || job.q.cost.est === undefined || job.q.cost.est >= notable) {
			return true;
		}

		for (const c of this.#connections) {
			if (this.#has_room(c) && c.costly(notable)) {
				return true;
			}
		}

		return false;
	}

	#soonest(t: number, most: number, heavy: boolean) {
		let best: Pooled | null = null,
			value = Infinity,
			ties = 0;

		for (const c of this.#connections) {
			const v = this.#has_room(c) && (!heavy || c.costly(slow)) ? c.backlog(t) : Infinity;
			if (v <= most && v < value) {
				best = c;
				value = v;
				ties = 1;
			} else if (v <= most && v === value && v !== Infinity && Math.random() * ++ties < 1) {
				best = c;
			}
		}

		return best;
	}

	#decay(t: number) {
		const d = Math.exp((this.#work.at - t) / 2000);
		this.#work.fast *= d;
		this.#work.slow *= d;
		this.#work.at = t;
	}

	#scheduled(job: QueryJob | DescribeJob) {
		const t = this.#timers.now(),
			e = job.q.cost ? job.q.cost.est : undefined;

		if (e === undefined || e < slow) {
			return this.#soonest(t, Infinity, false);
		}

		let heavy = 0;
		for (const c of this.#connections) {
			if (c.inflight && c.costly(slow)) {
				heavy++;
			}
		}

		this.#decay(t);
		const reserve = Math.max(
			1,
			Math.min(
				Math.ceil((this.#work.fast / 2000) * 1.5) + 1,
				this.#connections.size - Math.ceil(this.#work.slow / 2000),
			),
		);
		return heavy < this.#connections.size - reserve
			? this.#soonest(t, Infinity, false)
			: this.#soonest(t, 2 * e, true) || this.#soonest(t, Infinity, false);
	}

	#ontimed(sample: number, t: number) {
		this.#decay(t);
		if (sample < slow) {
			this.#work.fast += sample;
		} else {
			this.#work.slow += sample;
		}
	}

	/**
	 * @returns the connection that `job` should go on now, or null if it should wait. If every
	 *   connection is busy, a job that may be pipelined waits for a new connection while the pool can
	 *   open one, but not in an outage, whose next attempt may well fail or hang: it goes on a busy
	 *   connection then, and the caller has #grow() make that attempt.
	 */
	#pick(job: Job) {
		const statement = job.kind === "query" ? job.statement : null,
			any = !statement || !statement.name;

		let best: Pooled | null = null;

		for (const c of this.#connections) {
			const room = this.#has_room(c);
			if (room && c.inflight === 0) {
				if (any || c.prepared.has(statement.name)) {
					return c;
				}
				best = best && best.inflight === 0 ? best : c;
			} else if (room && pipelined(job) && (!best || c.inflight < best.inflight)) {
				best = c;
			}
		}

		if (best && best.inflight === 0) {
			return best;
		}

		if (this.#connections.size + this.#opening < this.#options.max && this.#outage === null) {
			return null;
		}

		if (best && this.#options.scheduler && job.kind !== "lease" && this.#needed(job)) {
			best = this.#scheduled(job) || best;
		}
		return best &&
			this.#opening &&
			!this.#outage?.retrying &&
			best.inflight >= Math.ceil(this.#waiting.length / (this.#opening + 1))
			? null
			: best;
	}

	/** Cancels the timer of the outage's next attempt to connect, if one is scheduled */
	#unschedule() {
		if (this.#outage !== null && this.#outage.timer !== null) {
			this.#timers.clearTimeout(this.#outage.timer);
			this.#outage.timer = null;
		}
	}

	#stuck() {
		for (const c of this.#connections) {
			if (!c.lease) {
				return false;
			}
		}
		return true;
	}

	/**
	 * Decides whether a new job fails at once, and counts it as rejected if so. It does while the
	 * pool's connection attempts keep failing, none of them is in progress, the next one isn't due
	 * yet, and every connection is leased.
	 * @returns the box of the outage's error, for the caller to fail that one job with a copy of the
	 *   error; or null, if the job is to wait for a connection
	 */
	#fail_fast() {
		if (
			this.#outage !== null &&
			this.#outage.failure !== null &&
			this.#outage.attempts > 1 &&
			this.#opening === 0 &&
			this.#timers.now() < this.#outage.next_attempt &&
			this.#stuck()
		) {
			this.#outage.rejected++;
			return this.#outage.failure;
		}

		return null;
	}

	/** Ends the outage, if any: a connection can take queries again */
	#recovered() {
		this.#unschedule();
		this.#outage = null;
	}

	/**
	 * Records that an attempt to get a connection that takes queries failed: begins an outage if the
	 * pool isn't in one, and counts the failure if it is one more in a row (see `Outage.retrying`).
	 * Rejects the waiting jobs with a copy of the error if every connection is leased, no attempt is in
	 * progress, and either the pool is ending or the failures don't look transient any more (see
	 * `Outage.failure`); otherwise the jobs go on waiting.
	 * @param failure - what the attempt to connect failed with, or what closed a connection that was
	 *   waiting for the pool's types
	 * @param fatal - the server's FATAL error, if that is what closed such a connection. It may be
	 *   momentary, as when the backend was terminated, so it takes the place of `failure` only once
	 *   the pool won't try again, or two attempts in a row, and as many as there are hosts, got one.
	 */
	#attempted(failure: Failure, fatal: Failure | null = null) {
		const current = (this.#outage ??= {
			since: this.#timers.now(),
			attempts: 0,
			// So that this first failure is counted
			retrying: true,
			stopped: 0,
			next_attempt: 0,
			timer: null,
			failure: null,
			rejected: 0,
		});
		const counted = current.retrying;
		if (counted) {
			current.retrying = false;
			current.attempts++;
			current.stopped = fatal ? current.stopped + 1 : 0;
			// The delay runs from when `backoff` returns
			const delay_s = backoff_seconds(this.#options.backoff, current.attempts);
			current.next_attempt = this.#timers.now() + 1000 * delay_s;
		}
		const delay_ms = Math.max(0, Math.round(current.next_attempt - this.#timers.now()));

		const hosts = this.#options.path ? 1 : this.#options.host.length,
			expired =
				this.#options.connect_timeout &&
				this.#timers.now() - current.since >= this.#options.connect_timeout * 1000,
			refused = counted && current.stopped >= Math.max(2, hosts),
			error = fatal && (this.#ending || expired || refused) ? fatal : failure,
			transient = !!error && (error.code === "CONNECTION_CLOSED" || error.code === "53300");

		current.failure = !transient || expired ? { error } : null;
		const rejecting =
				this.#stuck() && this.#opening === 0 && (current.failure || this.#ending)
					? this.#waiting.length
					: 0,
			left = this.#waiting.length - rejecting,
			rejections = rejecting ? "; rejecting {rejecting} waiting requests with this error" : "";
		if (this.#ending) {
			log.pool.debug(
				"connecting to {target} failed while the pool was ending; not retrying" +
					rejections +
					": {reason}",
				{ target: this.#where, rejecting, reason: reason(error), error },
			);
		} else {
			log.pool.warn(
				"connecting to {target} failed (" +
					(counted
						? "{retries} in a row)"
						: "an attempt begun before the latest counted failure; still {retries} in a row)") +
					rejections +
					(left
						? "; next attempt in {delay} ms ({waiting} waiting)"
						: "; next attempt when a request comes, {delay} ms from now at the earliest") +
					": {reason}",
				{
					target: this.#where,
					retries: current.attempts,
					rejecting,
					delay: delay_ms,
					waiting: left,
					reason: reason(error),
					error,
				},
			);
		}
		if (rejecting) {
			current.rejected += rejecting;
			for (const job of this.#waiting.take()) {
				this.#reject(job, copy_error(error));
			}
		}
	}

	/**
	 * Starts connection `c`'s `max_lifetime` timer, if `max_lifetime` is set: when the timer
	 * fires, `c` closes as soon as it has no lease and nothing in flight.
	 * @param c - a connection that just opened
	 */
	#lifetime(c: Pooled) {
		const life =
			typeof this.#options.max_lifetime === "function"
				? this.#options.max_lifetime()
				: this.#options.max_lifetime;
		if (!life) {
			return;
		}

		const why = "max_lifetime (" + Math.round(life) + " s) reached";
		c.life_timer = this.#unref(
			this.#timers.setTimeout(() => {
				c.retiring = why;
				if (c.inflight === 0 && !c.lease) {
					void c.close(why);
				}
			}, life * 1000),
		);
	}

	/**
	 * Closes connection `c` when its idle timer fires, if `c` has been idle for `idle_timeout`
	 * and the pool has more than `min` connections; if `c` became idle again after the timer was
	 * set, waits the rest of the timeout first. A connection that is busy, leased or waiting for
	 * the pool's types is left alone: it gets a new timer when it next settles into idleness.
	 * @param c - the connection whose idle timer fired
	 * @param timeout - `idle_timeout`, in seconds
	 */
	#idled(c: Pooled, timeout: number) {
		c.idle_timer = null;
		if (c.inflight || c.lease || c.closed || c.loading) {
			return;
		}

		if (this.#connections.size <= this.#options.min) {
			return;
		}

		const left = timeout * 1000 - (this.#timers.now() - c.idle_since);
		if (left >= 1) {
			c.idle_timer = this.#unref(this.#timers.setTimeout(() => this.#idled(c, timeout), left));
		} else {
			void c.close("idle for " + timeout + " s");
		}
	}

	/**
	 * Settles connection `c` into idleness, if it has nothing in flight, no lease, is not closing
	 * and is not waiting for the pool's types to load: publishes `idle` for it, unless a cancel
	 * request holds it (then, when the hold ends, #onready() calls this again, unless #onready()
	 * closes the connection instead or the connection has already closed); with `unref_sockets`,
	 * lets its socket go; and with `idle_timeout`, starts its idle timer, or, if that is already
	 * running, counts the timeout from now again.
	 * @param c - a connection that just opened, finished the last query it had in flight, was
	 *   released, stopped waiting for the types, or stopped being held for a cancel request, after
	 *   the pool has given it whatever waiting work it could
	 */
	#idle(c: Pooled) {
		if (c.inflight || c.lease || c.closing || c.loading) {
			return;
		}

		if (!c.held) {
			this.#event("idle", c);
		}
		if (this.#options.unref_sockets) {
			c.unref();
		}
		const timeout = this.#options.idle_timeout;
		if (!timeout) {
			return;
		}

		c.idle_since = this.#timers.now();
		if (!c.idle_timer) {
			c.idle_timer = this.#unref(
				this.#timers.setTimeout(() => this.#idled(c, timeout), timeout * 1000),
			);
		}
	}

	/**
	 * Logs that connection `c` still has a transaction block open after its lease released it, and
	 * closes it, as the pool cannot reuse it.
	 * @param kind - the lease's kind: "transaction" (sql.begin()) or "reserve" (sql.reserve())
	 */
	#released_open(c: Pooled, kind: string) {
		log.pool.warn(
			"{lease} released connection {id} to {target} inside {state}; closing it instead of reusing it",
			{
				lease: lease_name(kind),
				id: c.id,
				target: target(this.#options, c.host, c.port),
				state:
					c.status === "E" ? "a failed transaction (status E)" : "an open transaction (status T)",
			},
		);
		void c.close("released inside a transaction");
	}

	/**
	 * Closes connection `c` for sql.end() or sql.close(), which wait for it to close. With
	 * `unref_sockets`, `c`'s socket keeps the process alive again until it closes, so that the
	 * process does not exit before end() or close() settles. (A connection with something in
	 * flight or a lease holds the process already; a close that the pool starts by itself, such as
	 * for `idle_timeout`, doesn't hold it, as nobody waits for it.)
	 * @param c - a connection without a lease; if it has something in flight, Connection.close()
	 *   waits for that
	 * @param why - "sql.end() called" or "sql.close() called", for the log line of the close
	 * @returns the promise that Connection.close() returns, which resolves once `c` has closed
	 */
	#close_awaited(c: Pooled, why: string) {
		// Only on the first close: #finishing() closes every idle connection again each time one
		// closes, and Node's Socket.ref() adds a `connect` listener when the socket is destroyed
		if (!c.closing) {
			this.#hold(c);
		}
		return c.close(why);
	}

	/** Gives up the attempts to connect that are in progress, for good: the pool won't connect again */
	#abort() {
		this.#signal.aborted = true;
		this.#signal.attempts.forEach((give_up) => give_up());
	}

	/**
	 * Goes on with end(), if it was called and hasn't settled: once no job waits, gives up the attempts
	 * to connect and closes the idle connections; and once no connection is left, settles end().
	 */
	#finishing() {
		if (!this.#resolve_ending) {
			return;
		}

		if (this.#waiting.length === 0) {
			// #opened() would discard their connections
			this.#abort();
			for (const c of this.#connections) {
				if (c.inflight === 0 && !c.lease) {
					void this.#close_awaited(c, "sql.end() called");
				}
			}
		}

		if (this.#connections.size === 0 && this.#opening === 0 && this.#waiting.length) {
			log.pool.warn(
				"pool for {target} is ending with no connection left; rejecting the {waiting} requests waiting for one (CONNECTION_ENDED)",
				{ target: this.#where, waiting: this.#waiting.length },
			);
			for (const job of this.#waiting.take()) {
				this.#reject(
					job,
					Errors.connection(
						"CONNECTION_ENDED",
						this.#options,
						this.#options.host[0],
						this.#options.port[0],
					),
				);
			}
		}

		if (
			this.#connections.size === 0 &&
			(this.#opening === 0 || this.#signal.aborted) &&
			this.#waiting.length === 0
		) {
			if (this.#end_timer) {
				this.#timers.clearTimeout(this.#end_timer);
			}
			this.#unschedule();
			const resolve = this.#resolve_ending;
			this.#resolve_ending = null;
			this.#report_counts(this.#timers.now(), true);
			this.#unwatch();
			log.pool.debug("pool for {target} ended", { target: this.#where });
			resolve();
		}
	}

	#run(c: Pooled, job: Waiting & (QueryJob | DescribeJob)) {
		this.#started(job);
		// A cancel() that came after the job left the queue, from code that ran meanwhile (such as a
		// log sink of the queue's emptying), found the query in neither the queue nor a connection
		if (job.q.cancelled) {
			job.q.reject(query_error(Errors.canceled(), job.q, this.#options.debug));
			return;
		}
		this.#hold(c);

		if (job.kind === "describe") {
			job.run(c);
			return;
		}

		job.q.connection = c;
		// Here, not as the query is placed, so that a signal given while it waited counts, and so
		// does what the scheduler learned meanwhile
		if (lonely(job.q)) {
			job.q.alone = true;
		}
		if (job.simple !== null) {
			c.simple(job.q, job.simple);
		} else {
			c.send(job.q);
		}
		if (job.q.onwrite) {
			job.q.onwrite();
		}
	}

	/**
	 * @returns whether `job`, a query or a describe that can't go now, must fail with
	 *   COPY_IN_PROGRESS: every connection is in a COPY that takes data from a stream, and the pool
	 *   can't open another, nor is it opening one, which the job could wait for
	 */
	#copying(job: Job) {
		if (job.kind === "lease" || this.#opening > 0 || this.#connections.size < this.#options.max) {
			return false;
		}

		for (const c of this.#connections) {
			if (!c.copying) {
				return false;
			}
		}
		return true;
	}

	/**
	 * Leases connection `c` to `job`, and resolves the job's promise with the lease.
	 * @returns the lease (whose type is `Lease`)
	 */
	#grant(c: Pooled, job: Waiting & LeaseJob) {
		this.#started(job);
		this.#hold(c);
		if (c.idle_timer) {
			this.#timers.clearTimeout(c.idle_timer);
			c.idle_timer = null;
		}
		let chain = Promise.resolve(),
			released = false,
			lost: (error: Error) => void;

		const closed = new Promise<never>((_, fail) => (lost = fail));
		closed.catch(() => {});

		const x: Lease = {
			kind: job.lease,
			error: null,
			connection: c,
			closed,
			get released() {
				return released;
			},
			send: (q) => {
				if (c.closed) {
					q.reject(query_error(copy_error(c.closed), q, this.#options.debug));
					return;
				}

				if (released) {
					q.reject(query_error(ended(x), q, this.#options.debug));
					return;
				}

				chain = chain.then(
					() =>
						new Promise((resolve) => {
							q.onwrite = resolve;
							q.then(resolve, resolve);
							this.query(q, x);
						}),
				);
			},
			release: () => {
				if (released) {
					return;
				}
				released = true;
				if (c.lease === x) {
					c.lease = null;
				}
				// Before the event, whose subscribers may make the pool place a query: until the lease's
				// queries have ended, and its transaction too, the connection must not take one (see
				// usable() and #onready())
				if (!c.closed) {
					c.releasing = x.kind;
				}
				this.#event("release", c, { kind: job.kind });
				if (c.closed) {
					return;
				}
				this.#onready(c);
			},
			onclose: (error) => {
				x.error = error;
				lost(error);
			},
		};

		c.lease = x;
		this.#event("lease", c, {
			kind: job.lease,
			waited: job.queued ? this.#timers.now() - job.queued : 0,
		});
		job.resolve(x);
		return x;
	}

	#connect() {
		this.#opening++;
		if (this.#outage !== null) {
			this.#outage.retrying = true;
		}
		this.#watch();
		(this.#options.open || startup)(
			this.#options,
			this.#signal,
			this.#replacing.length ? this.#replacing.shift() : 0,
		).then(
			(ready) => this.#opened(ready),
			(error: Failure) => this.#failed(error),
		);
	}

	/**
	 * Opens the connections that the waiting jobs and `min` ask for; in an outage, only makes the
	 * next attempt, or schedules it if it isn't due yet and a job waits for it.
	 * @param shared - whether a job has just gone on a busy connection. In an outage, it asks for
	 *   another connection as a waiting job does, but only if the next attempt is due.
	 */
	#grow(shared = false) {
		if (this.#ending && this.#waiting.length === 0) {
			return;
		}

		if (this.#outage !== null) {
			const current = this.#outage;
			if (
				this.#opening ||
				!(this.#waiting.length || shared) ||
				current.timer ||
				[...this.#connections].some((x) => x.loading)
			) {
				return;
			}
			const remaining = current.next_attempt - this.#timers.now();
			// Not `remaining <= 0`, which is false for the NaN that a wrong `backoff` leads to
			if (!(remaining > 0)) {
				this.#connect();
			} else if (this.#waiting.length) {
				current.timer = this.#unref(
					this.#timers.setTimeout(() => {
						current.timer = null;
						this.#grow();
					}, remaining),
				);
			}
			return;
		}

		let loading = 0;
		for (const c of this.#connections) {
			if (c.loading) {
				loading++;
			}
		}

		const wanted = Math.max(
			Math.min(
				this.#waiting.length - this.#opening - loading,
				this.#options.max - this.#connections.size - this.#opening,
			),
			this.#used && !this.#ending
				? Math.min(this.#options.min, this.#options.max) - this.#connections.size - this.#opening
				: 0,
		);

		for (let i = 0; i < wanted; i++) {
			this.#connect();
		}
	}

	#drain() {
		let shared = false;
		for (let job = this.#waiting.peek(); job !== undefined; job = this.#waiting.peek()) {
			const c = this.#pick(job);

			if (!c && !this.#copying(job)) {
				break;
			}

			if (!c) {
				this.#waiting.remove((x) => x === job);
				this.#reject(
					job,
					Errors.generic("COPY_IN_PROGRESS", "You cannot execute queries during copy"),
				);
				continue;
			}
			this.#waiting.shift();
			if (job.kind === "lease") {
				this.#grant(c, job);
			} else {
				shared ||= c.inflight > 0;
				this.#run(c, job);
			}
		}
		if (this.#waiting.length) {
			this.#event("wait", null, { waiting: this.#waiting.length });
		}
		this.#congested();
		this.#grow(shared);
	}

	/**
	 * Loads the pool's types on connection `c`, then lets the connections go on: the waiting
	 * queries run, or, if a type does not exist, are rejected, and each connection that waited
	 * for the types and is left with nothing to do settles into idleness, or closes if the pool
	 * is ending.
	 * @param c - an open connection
	 */
	#load_types(c: Pooled) {
		this.#types_loading = true;
		c.loading = true;
		void this.#types
			.load(
				(text) =>
					new Promise<Record<string, any>[]>((resolve, fail) => {
						const q = new Query(
							[text],
							[],
							Object.assign(() => {}, { options: this.#options }),
							{ simple: true },
						);
						q.executed = true;
						q.then(resolve, fail);
						c.simple(q, text);
					}),
			)
			.then(
				() => {
					this.#types_loaded = true;
				},
				(error: Failure) => {
					if (answered(error)) {
						// The server answered a lookup with an error: the pool goes on as if loaded
						this.#types_loaded = true;
						log.pool.error(
							"fetching types from {target} failed, and is not retried; this pool may return values of domains and of custom types as text: {reason}",
							{ target: this.#where, reason: reason(error), error },
						);
					} else if (error && error.code === "TYPE_NOT_FOUND") {
						this.#types_error = error;
						this.#types_failed = this.#timers.now();
						log.pool.warn(
							"custom types missing on {target}; requests fail until they are found (looked up again by the first request after 1 s): {reason}",
							{ target: this.#where, reason: reason(error), error },
						);
					}
					// Otherwise the load did not finish (`c` closed, say): another connection tries below
				},
			)
			.then(() => {
				this.#types_loading = false;
				const waited = [...this.#connections].filter((x) => x.loading);
				this.#connections.forEach((x) => (x.loading = !this.#types_loaded && !this.#types_error));
				if (this.#types_loaded || this.#types_error) {
					this.#recovered();
				}
				if (this.#types_error) {
					for (const job of this.#waiting.take()) {
						this.#reject(job, copy_error(this.#types_error));
					}
				} else if (!this.#types_loaded) {
					const other = [...this.#connections].find((x) => !x.closed);
					if (other) {
						this.#load_types(other);
					}
				}
				this.#drain();
				if (this.#ending && this.#waiting.length === 0) {
					this.#finishing();
				}
				for (const x of waited) {
					this.#idle(x);
				}
			});
	}

	#opened(ready: Ready) {
		this.#opening--;

		if (this.#signal.aborted || (this.#ending && this.#waiting.length === 0)) {
			ready.socket.destroy();
			return this.#finishing();
		}

		const c: Pooled = Object.assign(new Connection(ready, this.#options, this.#events), {
			index: ready.index || 0,
			loading: false,
			idle_since: 0,
			idle_timer: null,
			life_timer: null,
			releasing: null,
			retiring: null,
			retired: [],
		});
		this.#connections.add(c);
		this.#lifetime(c);
		log_at(
			log.pool,
			ready.elapsed >= slow_query_ms
				? "warning"
				: !this.#ever || this.#outage || this.#reconnect
					? "info"
					: "debug",
			this.#outage
				? "connected to {target} in {ms} ms, after {retries} failed attempts in a row spanning {down} s" +
						(this.#outage.rejected ? " ({rejected} requests rejected meanwhile)" : "") +
						": connection {id}, backend pid {pid}, tls {tls}, auth {auth}"
				: "connected to {target} in {ms} ms: connection {id}, backend pid {pid}, tls {tls}, auth {auth}",
			{
				target: target(this.#options, c.host, c.port),
				retries: this.#outage ? this.#outage.attempts : 0,
				down: tenths(this.#outage ? this.#timers.now() - this.#outage.since : 0),
				rejected: this.#outage ? this.#outage.rejected : 0,
				ms: Math.round(ready.elapsed),
				id: c.id,
				pid: ready.backend ? ready.backend.pid : null,
				tls: ready.tls,
				auth: ready.auth,
			},
		);
		this.#ever = true;
		this.#reconnect = false;
		this.#watch();
		this.#event("open", c);
		if (this.#types_loaded || this.#types_loading) {
			c.loading = !this.#types_loaded;
		} else {
			this.#load_types(c);
		}
		if (!c.loading) {
			this.#recovered();
		}
		this.#drain();
		this.#idle(c);
	}

	#failed(error: Failure) {
		this.#opening--;
		if (this.#signal.aborted) {
			return this.#finishing();
		}

		this.#attempted(error);
		if (this.#ending) {
			this.#finishing();
		} else {
			// The jobs that waited for the new connection may go on a busy one now (see #pick())
			this.#drain();
		}
	}

	#retype() {
		if (!this.#types_error) {
			return null;
		}

		if (this.#timers.now() - this.#types_failed < 1000) {
			return copy_error(this.#types_error);
		}

		this.#types_error = null;
		this.#connections.forEach((x) => (x.loading = true));
		const first_open = [...this.#connections].find((x) => !x.closed);
		if (first_open) {
			this.#load_types(first_open);
		}
		return null;
	}

	/** Queues `job`, until a connection can take it or (with `queue_timeout`) it has waited too long */
	#wait(job: Job) {
		job.since = this.#timers.now();
		this.#waiting.push(job);
		this.#watch();
		if (this.#options.queue_timeout) {
			this.#limit_wait(job);
		}
		this.#drain();
	}

	/** Rejects `job` with QUEUE_TIMEOUT once it has waited for `queue_timeout` */
	#limit_wait(job: Job) {
		job.timer = this.#timers.setTimeout(() => {
			job.timer = null;
			if (this.#waiting.remove((x) => x === job)) {
				this.#timed_out(job);
				this.#reject(
					job,
					Errors.generic(
						"QUEUE_TIMEOUT",
						"Waited more than " + this.#options.queue_timeout + " seconds for a connection",
					),
				);
				// The jobs that waited behind it, say behind a job that needs an idle connection, may
				// go now
				this.#drain();
				this.#finishing();
			}
		}, this.#options.queue_timeout * 1000);
		if (typeof job.timer.unref === "function") {
			job.timer.unref();
		}
	}

	#place(job: Waiting & (QueryJob | DescribeJob), lease?: Lease) {
		this.#used = true;
		const missing = !lease && this.#retype();

		if (missing) {
			this.#reject(job, missing);
			return;
		}

		if (job.q.cancelled) {
			job.q.reject(query_error(Errors.canceled(), job.q, this.#options.debug));
			return;
		}

		if (lease) {
			if (lease.connection.closed) {
				job.q.reject(query_error(copy_error(lease.connection.closed), job.q, this.#options.debug));
			} else if (lease.released) {
				job.q.reject(query_error(ended(lease), job.q, this.#options.debug));
			} else {
				this.#run(lease.connection, job);
			}
			return;
		}

		if (this.#signal.aborted) {
			this.#reject(
				job,
				Errors.connection(
					"CONNECTION_DESTROYED",
					this.#options,
					this.#options.host[0],
					this.#options.port[0],
				),
			);
			return;
		}

		const failing = this.#fail_fast();
		if (failing) {
			this.#reject(job, copy_error(failing.error));
			return;
		}

		const c = this.#waiting.length === 0 && this.#pick(job);
		if (c) {
			const shared = c.inflight > 0;
			this.#run(c, job);
			if (shared && this.#outage !== null) {
				this.#grow(shared);
			}
			return;
		}

		this.#wait(job);
	}

	#describe_only(q: Query, built: Built, lease?: Lease) {
		const start = (c: Pooled) => {
			q.connection = c;
			c.describe(built.text, built.oids, () => {
				q.written = this.#timers.now();
			}).then(
				({ params, columns }) =>
					q.resolve({ string: built.text, types: params, name: "", columns }),
				(error: Error) => q.reject(query_error(error, q, this.#options.debug)),
			);
			if (q.onwrite) {
				q.onwrite();
			}
		};
		this.#place({ kind: "describe", q, run: start, timer: null, since: 0 }, lease);
	}

	#unbuilt(q: Query, thrown: unknown, lease?: Lease) {
		const error = query_error(thrown, q, this.#options.debug);
		if (!lease || lease.released || lease.connection.closed) {
			q.reject(error);
			return;
		}

		q.connection = lease.connection;
		lease.connection.local(q, error);
		if (q.onwrite) {
			q.onwrite();
		}
	}

	/**
	 * Runs `q`: places it on a connection, or queues it until a connection can take it.
	 * @param lease - the lease that `q` belongs to, if any; `q` then runs on the lease's connection
	 */
	query(q: Query, lease?: Lease) {
		if (this.#ending && !lease) {
			q.reject(
				query_error(
					Errors.connection(
						"CONNECTION_ENDED",
						this.#options,
						this.#options.host[0],
						this.#options.port[0],
					),
					q,
					this.#options.debug,
				),
			);
			return;
		}

		let built: Built;
		try {
			built = q.build();
		} catch (error) {
			this.#unbuilt(q, error, lease);
			return;
		}

		const free = !lease && this.#options.max !== 1;

		if (q.options.simple && !built.values.length) {
			const known = free || this.#options.scheduler ? this.#statements.known(built.text) : null;
			if (this.#options.scheduler) {
				q.cost = known;
			}
			q.alone = !!known && free && alone(known);
			this.#place(
				{
					kind: "query",
					q,
					simple: built.text,
					statement: null,
					exclusive: q.streaming || q.alone,
					timer: null,
					since: 0,
				},
				lease,
			);
			return;
		}

		if (q.only_describe) {
			this.#describe_only(q, built, lease);
			return;
		}

		const statement = this.#statements.get(
			built,
			this.#options.prepare && q.options.prepare !== false,
		);
		q.wire = { statement, built };
		if (this.#options.scheduler) {
			q.cost = statement.cost;
		}
		q.alone = free && alone(statement.live ? statement : this.#statements.known(built.text));
		this.#place(
			{
				kind: "query",
				q,
				simple: null,
				statement,
				exclusive: !!q.cursor_fn || q.streaming || q.alone,
				timer: null,
				since: 0,
			},
			lease,
		);
	}

	#onready(c: Pooled) {
		if (c.releasing) {
			if (c.inflight) {
				return;
			}

			const kind = c.releasing;
			c.releasing = null;
			if (c.status !== "I") {
				this.#released_open(c, kind);
				return;
			}
		}
		if (
			c.inflight === 0 &&
			!c.lease &&
			(c.retiring || (this.#ending && this.#waiting.length === 0))
		) {
			void c.close(c.retiring || "sql.end() called");
			return;
		}

		for (
			let next = this.#waiting.peek();
			this.#waiting.length > this.#connections.size && this.#has_room(c) && plain(next);
			next = this.#waiting.peek()
		) {
			this.#waiting.shift();
			this.#run(c, next);
		}

		if (this.#waiting.length && !c.lease && c.inflight < this.#max_inflight) {
			this.#drain();
		}
		this.#idle(c);
		if (this.#ending && this.#waiting.length === 0) {
			this.#finishing();
		}
	}

	/**
	 * Has a later connection, which takes the place of one that closed, try the next host first.
	 * @param host - the index of the closed connection's host
	 * @param failed - whether the connection closed while it waited for the pool's types. #attempted()
	 *   rejects the waiting jobs once as many attempts in a row as there are hosts got a FATAL error
	 *   that way, so each attempt must try another host: the very next one tries the next host first,
	 *   and so do all the others that take the place of a closed connection, because a host that
	 *   closed one of those may have failed as well.
	 */
	#replace(host: number, failed: boolean) {
		const next = (host + 1) % (this.#options.path ? 1 : this.#options.host.length);
		if (failed) {
			this.#replacing.fill(next);
		}
		this.#replacing.push(next);
		if (this.#replacing.length > this.#options.max) {
			this.#replacing.shift();
		}
	}

	/**
	 * @param c - the connection that closed
	 * @param error - the error that says that `c` closed (which no query's properties were added to)
	 * @param lease_error - the error that `c`'s lease (if any) rejects with instead of `error`, or
	 *   null for `error`
	 * @param orderly - whether `c` closed in an orderly way: it sent Terminate, and had nothing in
	 *   flight when it closed
	 */
	#onclose(c: Pooled, error: Failure, lease_error: Failure | null, orderly: boolean) {
		this.#connections.delete(c);
		if (!orderly && this.#connections.size === 0) {
			this.#reconnect = true;
		}
		// An orderly close is one that the pool asked for, not a failed attempt to open a connection
		const failed = c.loading && !orderly && !this.#signal.aborted;
		// Before #attempted(), which may call code that makes the pool connect again (`backoff`, a log sink)
		if (!this.#ending) {
			this.#replace(c.index, failed);
		}
		if (failed) {
			const { cause } = error,
				fatal = cause instanceof PostgresError && !answered(cause);
			this.#attempted(copy_error(error), fatal ? copy_error(cause) : null);
		}
		c.retired.forEach((r) => r());
		if (c.idle_timer) {
			this.#timers.clearTimeout(c.idle_timer);
		}
		if (c.life_timer) {
			this.#timers.clearTimeout(c.life_timer);
		}
		if (c.lease && c.lease.onclose) {
			let lost = lease_error || error;
			// To the lease, the connection closed, with the same cause, such as a FATAL error that
			// answered COMMIT
			if (lost.code === "CONNECTION_DESTROYED") {
				const cause = lost.cause;
				lost = Errors.connection("CONNECTION_CLOSED", this.#options, c.host, c.port);
				if (cause !== undefined) {
					lost.cause = cause;
				}
			}
			c.lease.onclose(lost);
		}
		if (this.#options.onclose) {
			guarded(
				log.connection,
				"onclose handler threw on connection {id} to {target}",
				{ id: c.id, target: target(this.#options, c.host, c.port) },
				this.#options.onclose,
				c.id,
			);
		}
		this.#event("close", c, orderly ? {} : { error });
		if (this.#connections.size === 0 && this.#opening === 0) {
			this.#statements.clear();
		}
		this.#drain();
		if (this.#ending) {
			this.#finishing();
		}
	}

	/**
	 * Records a ParameterStatus of connection `c`, and tells the `onparameter` handler if the
	 * value is new to the pool.
	 */
	#onparameter(k: string, v: string, c: Connection) {
		if (this.#options.parameters[k] === v) {
			return;
		}

		// A change of these means that the server was promoted or demoted
		const standby = k === "in_hot_standby" || k === "default_transaction_read_only",
			changed = k in this.#options.parameters;
		this.#options.parameters[k] = v;
		log_at(
			log.pool,
			standby && changed ? "info" : "debug",
			"connection {id} to {target} reports {name} = {value}",
			{ id: c.id, target: target(this.#options, c.host, c.port), name: k, value: v },
		);
		if (this.#options.onparameter) {
			guarded(
				log.connection,
				"onparameter handler threw on connection {id} to {target}",
				{ id: c.id, target: target(this.#options, c.host, c.port) },
				this.#options.onparameter,
				k,
				v,
			);
		}
	}

	/**
	 * @param kind - what the lease is for: "reserve" or "transaction"
	 * @returns a lease of a connection, once a connection is free of queries and of other leases
	 */
	async acquire(kind: string) {
		this.#used = true;
		// Yield one microtask, so that a query issued just before this call reaches the pool first:
		// Query.handle() defers its dispatch by one microtask.
		await Promise.resolve();
		if (this.#ending) {
			throw Errors.connection(
				"CONNECTION_ENDED",
				this.#options,
				this.#options.host[0],
				this.#options.port[0],
			);
		}

		const failing = this.#fail_fast();
		if (failing) {
			throw copy_error(failing.error);
		}

		const missing = this.#retype();
		if (missing) {
			throw missing;
		}

		return new Promise<Lease>((resolve, fail) => {
			this.#wait({
				kind: "lease",
				lease: kind,
				resolve,
				reject: fail,
				queued: channels.pool && listened(channels.pool) ? this.#timers.now() : 0,
				timer: null,
				since: 0,
			});
		});
	}

	/**
	 * Cancels `q`: rejects it at once if it waits for a connection, and otherwise leaves it to its
	 * connection's cancel().
	 * @returns a promise that settles once the cancel request, if one is sent, is done
	 */
	cancel(q: Query) {
		const removed = this.#waiting.remove((x) => {
			if (x.kind === "lease" || x.q !== q) {
				return false;
			}
			this.#started(x);
			return true;
		});
		if (removed) {
			q.reject(query_error(Errors.canceled(), q, this.#options.debug));
			// The jobs that waited behind it may go now
			this.#drain();
			this.#finishing();
			return Promise.resolve();
		}

		if (q.connection) {
			return q.connection.cancel(q);
		}

		q.cancelled = true;
		return Promise.resolve();
	}

	/**
	 * Destroys every connection and rejects every waiting job: end()'s timeout has elapsed.
	 * @param timeout - the timeout, in seconds
	 */
	#destroy(timeout: number) {
		this.#end_timer = null;
		log_at(
			log.pool,
			this.#inflight() || this.#waiting.length || this.#leased() ? "warning" : "debug",
			"pool for {target} did not end within {timeout} s; destroying {connections} connections ({leased} leased), failing {inflight} operations in flight and {waiting} requests waiting for a connection",
			{
				target: this.#where,
				timeout,
				connections: this.#connections.size,
				leased: this.#leased(),
				inflight: this.#inflight(),
				waiting: this.#waiting.length,
			},
		);
		this.#abort();
		for (const job of this.#waiting.take()) {
			this.#reject(
				job,
				Errors.connection(
					"CONNECTION_DESTROYED",
					this.#options,
					this.#options.host[0],
					this.#options.port[0],
				),
			);
		}
		this.#connections.forEach((c) => c.destroy());
		if (this.#connections.size === 0) {
			this.#finishing();
		}
	}

	/**
	 * Ends the pool: it takes no more queries and leases, and closes each connection once nothing is
	 * in flight on it.
	 * @param timeout - after how many seconds the connections that are still open are destroyed;
	 *   null for never
	 * @returns a promise that resolves once every connection has closed; the same one for every call
	 */
	end({ timeout = null }: { timeout?: number | null } = {}) {
		if (this.#ending) {
			return this.#ending;
		}

		this.#ending_since = this.#ending_logged = this.#timers.now();
		log.pool.debug(
			"pool for {target} ending" +
				(timeout === null ? " with no timeout" : " with a timeout of {timeout} s") +
				": {connections} connections open ({leased} leased), {opening} opening, {inflight} operations in flight, {waiting} requests waiting for a connection",
			{
				target: this.#where,
				timeout,
				connections: this.#connections.size,
				leased: this.#leased(),
				opening: this.#opening,
				inflight: this.#inflight(),
				waiting: this.#waiting.length,
			},
		);
		this.#ending = new Promise<void>((resolve) => {
			this.#resolve_ending = resolve;
			this.#watch();
			if (timeout !== null) {
				this.#end_timer = this.#timers.setTimeout(() => this.#destroy(timeout), timeout * 1000);
			}
			this.#unschedule();
			queueMicrotask(() => this.#finishing());
		});

		return this.#ending;
	}

	/**
	 * Closes every connection that is open now: one with a lease once the lease is released, any
	 * other once nothing is in flight on it.
	 * @returns a promise that resolves, with undefined, once those connections have closed
	 */
	async close() {
		this.#used = false;
		await Promise.all(
			[...this.#connections].map((c) =>
				c.lease
					? new Promise<void>((r) => {
							c.retiring = "sql.close() called";
							c.retired.push(r);
						})
					: this.#close_awaited(c, "sql.close() called"),
			),
		);
	}
}
