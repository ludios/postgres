import util from "util";
import { build, is_query, Join, join_strings } from "./build.ts";
import { ours } from "./errors.ts";
import { channels, active, start, finish, now, user_name } from "./diagnostics.ts";
import { log_at, excerpt, log, reason, slow_query_ms, target } from "./log.ts";
import type { Described } from "./result.ts";
import type postgres from "../types/index.js";
import type { Built } from "./build.ts";
import type { Connection } from "./connection.ts";
import type { Options } from "./index.ts";
import type { Cost, Statement } from "./pool.ts";
import type { Backend } from "./protocol.ts";
import type { Failure } from "./errors.ts";

const origins = new WeakMap<TemplateStringsArray | string[], string>();

/**
 * Runs a Query when it is first awaited: the pool's, or a lease's. It carries the pool's `options`
 * and `debug`, and `cancel`, which cancels a Query.
 */
export type Handler = ((q: Query) => void) & {
	debug?: Options["debug"];
	options: Options;
	cancel?: (q: Query) => Promise<unknown>;
};

/** The options of one Query, which its methods set */
export type QueryOptions = { simple?: boolean; prepare?: boolean };

/**
 * @param x - any value that may be the strings of a tagged template
 * @returns whether `x` is an array with a `raw` array of its own, as the strings of a tagged template
 * are. A plain object with a `raw` array, as `JSON.parse` can make from untrusted input, is not one,
 * and neither is an array that only inherits `raw`, as from a polluted `Object.prototype`.
 */
export function is_template(x: unknown): x is TemplateStringsArray {
	return Array.isArray(x) && Object.hasOwn(x, "raw") && Array.isArray((x as any).raw);
}

/** The callback of a cursor: called with each batch of rows; may return CLOSE to stop */
export type CursorFn = (rows: any) => unknown;

export const CLOSE = {};

function context(q: Query): postgres.QueryTrace {
	const options = q.handler.options;
	let text = null;
	if (q.strings.length) {
		try {
			text = q.text;
		} catch {
			text = null;
		}
	}
	return {
		query: text,
		parameters: undefined,
		database: options.database,
		user: user_name(options),
		host: null,
		port: null,
		connection: null,
		statement: null,
		command: null,
		count: null,
		queued: now(),
		sent: null,
		firstByte: null,
		complete: null,
	};
}

/**
 * @returns the text of `q` for a log line: the built text, or the strings of an unbuilt query
 *   around an ellipsis for each parameter; "" if the strings cannot be shown (a toString() of the
 *   application's threw)
 */
function text_of(q: Query) {
	try {
		return excerpt(q.built ? q.built.text : q.strings.join("…"));
	} catch {
		return "";
	}
}

/**
 * Logs that `q` has settled: at debug; or at warning if it ran for `slow_query_ms` or more on the
 * server, unless it is a cursor or a COPY stream, which the application paces. A query's time is
 * counted from when it reached the head of its connection's pipeline (the server works on it from
 * then on), or from its write if it never did; what came before counts as queued.
 * @param error - what `q` was rejected with; null if it resolved
 * @param result - what `q` resolved with: a Result, or a COPY stream
 */
function logged(q: Query, error: unknown, result: unknown) {
	// Not the pool's own queries (the lookup of the types), which run without run()
	if (q.started === null) {
		return;
	}

	const { options } = q.handler,
		t = options.timers.now(),
		from = q.headed ?? q.written,
		ms = t - (from ?? q.started),
		slow = q.headed !== null && ms >= slow_query_ms && !q.cursor_fn && !q.streaming;
	if (!slow && !log.query.enabled("debug")) {
		return;
	}

	const c = q.connection,
		done =
			result && typeof result === "object" && "command" in result
				? (result as { command: string | null; count: number | null })
				: null,
		prefix = slow ? "slow query" : "query";
	let template: string;
	if (error && from === null) {
		template =
			"query to {target} failed after {wait} ms in the queue, before it was sent: {reason}; sql: {text}";
	} else if (error) {
		template =
			prefix +
			" on connection {id} to {target} failed after {ms} ms, queued {wait} ms before: {reason}; sql: {text}";
	} else {
		template =
			prefix +
			" on connection {id} to {target} took {ms} ms, queued {wait} ms before" +
			(done && done.command ? " ({command}" + (done.count !== null ? " {count}" : "") + ")" : "") +
			"; sql: {text}";
	}
	log_at(log.query, slow ? "warning" : "debug", template, {
		id: c ? c.id : null,
		target: c ? target(options, c.host, c.port) : target(options),
		ms: Math.round(ms),
		wait: Math.round((from ?? t) - q.started),
		command: done ? done.command : null,
		count: done ? done.count : null,
		text: text_of(q),
		reason: error ? reason(error) : null,
	});
}

/** Logs that `q` has settled, and ends its trace, if it has one, with `error` (null for success) and `result` */
function traced(q: Query, error: unknown, result?: unknown) {
	logged(q, error, result);
	const x = q.trace,
		t = channels.query;
	if (x === null || t === null) {
		return;
	}
	q.trace = null;
	x.complete = now();
	if (result && typeof result === "object" && "command" in result) {
		// A Result, or a COPY stream once it has finished
		const done = result as { command: string | null; count: number | null };
		x.command = done.command;
		x.count = done.count;
	}
	finish(t, x, error, result);
}

function trim(stack: string) {
	const lines = stack.split("\n"),
		i = lines.findIndex((line, j) => j > 0 && !ours(line));

	return i === -1 ? stack : lines.slice(0, i + 1).join("\n");
}

function located() {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 8;
	try {
		return trim(new Error().stack || "");
	} catch {
		return "";
	} finally {
		Error.stackTraceLimit = limit;
	}
}

export class Query extends Promise<any> {
	/**
	 * Settles this Query's promise (and, for the async iterator of a cursor, its current next());
	 * `resolve` and `reject` wrap these.
	 */
	declare fulfil: (x: any) => void;
	declare fail: (error: any) => void;
	/** Whether `strings` came from a tagged template (and has `.raw`). */
	declare tagged: boolean;
	declare strings: TemplateStringsArray | string[];
	declare args: any[];
	/** Called with this Query when it runs; it may carry `debug`, `options`, and `cancel`. */
	declare handler: Handler;
	declare options: QueryOptions;
	/** The `{ pid, secret }` of the backend process whose connection ran this Query. */
	declare state: Backend | null;
	/** The statement that the server completed last for this Query, as `.statement` gives it */
	declare completed: Described | null;
	declare active: boolean;
	declare executed: boolean;
	declare settled: boolean;
	/** What `build()` returned, cached. */
	declare built: Built | null;
	/** The diagnostics_channel context, while tracing this Query. */
	declare trace: postgres.QueryTrace | null;
	/** Removes the abort listener that `signal()` added. */
	declare aborts: (() => void) | null;
	declare origin_error: Error | null;
	declare streaming: boolean;
	declare cursor_rows: number;
	declare cursor_fn: CursorFn | null;
	declare only_describe: boolean;
	declare for_each_fn: (row: any, result: any) => unknown;
	/** `true` for `.raw()`, `"values"` for `.values()`. */
	declare is_raw: boolean | "values";
	/**
	 * Whether the query must have its connection to itself: its statement opens a transaction block,
	 * or it may be canceled (see lonely() in pool.ts)
	 */
	declare alone: boolean | undefined;
	/** Called once the query has been written on its lease's connection; the lease's send() sets it */
	declare onwrite: (() => void) | undefined;
	/** The statement and the built text; the pool's query() sets it for a query of the extended protocol */
	declare wire: { statement: Statement; built: Built };
	/** The scheduler's cost of the query's text, if the scheduler is on */
	declare cost: Cost | null | undefined;
	/** The connection that the query was placed on */
	declare connection: Connection | null | undefined;
	/** Whether cancel() came before the query reached a connection: the pool refuses it then */
	declare cancelled: boolean | undefined;
	/** For a cursor that cancel() was called for: the error that it fails with at its next step */
	declare aborted: Failure | null | undefined;
	/** When run() was called, by the options' `timers.now()`; null until then */
	declare started: number | null;
	/** When the query was first written to a connection, by the same clock; null until then */
	declare written: number | null;
	/**
	 * When the query's exchange last became the head of its connection's pipeline, so that the
	 * server works on it, by the same clock; null until then
	 */
	declare headed: number | null;
	/** Marks a Query, which build.ts's is_fragment() tests for */
	declare [is_query]: true;

	constructor(
		strings: TemplateStringsArray | string[],
		args: any[],
		handler: Handler,
		options: QueryOptions = {},
	) {
		// The executor runs before super() returns
		let resolve!: (x: any) => void, reject!: (error: any) => void;

		super((a, b) => {
			resolve = a;
			reject = b;
		});

		this.fulfil = resolve;
		this.fail = reject;

		this[is_query] = true;
		this.tagged = is_template(strings);
		this.strings = strings;
		this.args = args;
		this.handler = handler;
		this.options = options;

		this.state = null;
		this.completed = null;
		this.active = false;
		this.executed = false;
		this.settled = false;
		this.built = null;
		this.trace = null;
		this.aborts = null;
		this.streaming = false;
		this.cursor_fn = null;
		this.cursor_rows = 0;
		this.started = null;
		this.written = null;
		this.headed = null;

		this.origin_error = handler.debug ? new Error() : null;
		if (this.tagged && !handler.debug && !origins.has(strings)) {
			origins.set(strings, located());
		}
	}

	static get [Symbol.species]() {
		return Promise;
	}

	join(items: Iterable<unknown>) {
		const kept = [...items].filter((x) => x !== false && x !== null && x !== undefined),
			joined = new Query(join_strings, [new Join(this, kept)], this.handler);

		void Object.defineProperty(joined, "length", { value: kept.length });
		return joined;
	}

	resolve(x: unknown) {
		if (this.aborts) {
			this.aborts();
		}
		this.active = false;
		this.settled = true;
		traced(this, null, x);
		this.fulfil(x);
	}

	reject(x: unknown) {
		if (this.aborts) {
			this.aborts();
		}
		this.active = false;
		this.settled = true;
		traced(this, x);
		this.fail(x);
	}

	get origin() {
		return this.origin_error
			? this.origin_error.stack
			: (this.tagged && origins.get(this.strings)) || "";
	}

	get statement() {
		return this.completed;
	}

	build() {
		return this.built || (this.built = build(this, this.handler.options));
	}

	get text() {
		return this.build().text;
	}

	get parameters() {
		return this.build().values;
	}

	[util.inspect.custom](
		depth: number,
		options: util.InspectOptionsStylized,
		inspect: typeof util.inspect,
	) {
		if (!this.handler.debug) {
			return "Query {}";
		}

		let x;
		try {
			x = this.build();
		} catch (error) {
			return "Query { " + (error instanceof Error ? error.message : util.inspect(error)) + " }";
		}
		return "Query " + inspect({ text: x.text, parameters: x.values }, options);
	}

	/**
	 * Cancels this Query: removes it from the queue if it has not been sent, and otherwise sends a
	 * cancel request.
	 *
	 * @returns A promise that resolves once the server has handled the cancel request; at once if
	 *   no request is needed, as for a query not sent yet; or, for a query sent behind another,
	 *   when the connection closes before then, which fails the query anyway. It rejects if the
	 *   cancel request cannot be sent (say, because the network is down), and with CANCEL_NOT_SENT,
	 *   without sending a request, if another query was already sent after this one on its
	 *   connection, since the request could cancel that query instead (for a cursor in a
	 *   transaction, the promise resolves then). A cancel request is only a best effort, so leaving
	 *   the rejection unhandled does not crash the process; the query then runs until it finishes
	 *   on its own, but a cursor stops after the batch that it is fetching.
	 */
	cancel() {
		const cancelled = this.handler.cancel ? this.handler.cancel(this) : Promise.resolve();
		cancelled.catch(() => {});
		return cancelled;
	}

	/**
	 * Cancels this Query (see `cancel()`) when `signal` aborts, or right away if it has aborted.
	 * A signal given before is let go. A query that has a signal when the pool sends it runs alone,
	 * unless the scheduler's estimate of its statement is quick (see lonely() in pool.ts).
	 *
	 * @param signal An AbortSignal; if null or undefined, this does nothing.
	 * @returns This Query.
	 */
	signal(signal: AbortSignal | null | undefined) {
		if (!signal || this.settled) {
			return this;
		}
		if (this.aborts) {
			this.aborts();
		}

		// Returns nothing, because Node's EventTarget rethrows the rejection of a promise that a
		// listener returns, as an uncaught exception
		const abort = () => {
			void this.cancel();
		};
		if (signal.aborted) {
			abort();
			return this;
		}

		signal.addEventListener("abort", abort, { once: true });
		this.aborts = () => {
			this.aborts = null;
			signal.removeEventListener("abort", abort);
		};
		return this;
	}

	simple() {
		this.options.simple = true;
		this.options.prepare = false;
		return this;
	}

	async readable() {
		void this.simple();
		this.streaming = true;
		return this;
	}

	async writable() {
		void this.simple();
		this.streaming = true;
		return this;
	}

	run() {
		this.started = this.handler.options.timers.now();
		const t = channels.query;
		if (t && active(t)) {
			start(t, (this.trace = context(this)), () => this.handler(this));
		} else {
			this.handler(this);
		}
	}

	handle() {
		if (this.executed) {
			return;
		}

		this.executed = true;
		queueMicrotask(() => this.run());
	}

	execute() {
		this.handle();
		return this;
	}

	cursor(rows: number | CursorFn = 1, fn?: CursorFn) {
		this.options.simple = false;
		if (typeof rows === "function") {
			fn = rows;
			rows = 1;
		}

		this.cursor_rows = rows;

		if (typeof fn === "function") {
			this.cursor_fn = fn;
			return this;
		}

		let prev: ((value?: unknown) => void) | undefined,
			// The error that failed the query while the loop's body ran, for the next next() to throw
			failure: { error: unknown } | null = null,
			// Whether return() was called: the cursor then closes after the batch that it fetches, if any
			returned = false;
		// The query's own promise settles too, for what waits on it: a transaction counts a query that
		// failed, and a reserved connection sends its next query once this one has ended. Its
		// rejection is for the iterator to throw, so it is handled here, through Promise's then(),
		// which unlike this Query's doesn't start the query.
		const { fulfil, fail } = this;
		void Promise.prototype.then.call(this, undefined, () => {});
		return {
			[Symbol.asyncIterator]: () => ({
				next: () => {
					if (returned) {
						return Promise.resolve({ done: true });
					}
					if (failure) {
						const { error } = failure;
						failure = null;
						return Promise.reject(error);
					}
					if (this.settled || (this.executed && !this.active)) {
						return Promise.resolve({ done: true });
					}

					if (prev) {
						prev();
					}
					// Whether this next() waits for a batch; if not, its promise has resolved
					let waiting = true;
					const promise = new Promise((resolve, reject) => {
						this.cursor_fn = (value) => {
							waiting = false;
							resolve({ value, done: false });
							return returned ? CLOSE : new Promise((r) => (prev = r));
						};
						this.fulfil = (x) => {
							fulfil(x);
							resolve({ done: true });
						};
						this.fail = (error) => {
							fail(error);
							if (waiting) {
								reject(error);
							} else {
								failure = { error };
							}
						};
					});
					void this.execute();
					return promise;
				},
				return() {
					returned = true;
					if (prev) {
						prev(CLOSE);
					}
					return Promise.resolve({ done: true });
				},
			}),
		};
	}

	describe() {
		this.options.simple = false;
		this.only_describe = this.options.prepare = true;
		return this;
	}

	stream() {
		throw new Error(".stream has been renamed to .forEach");
	}

	forEach(fn: (row: any, result: any) => unknown) {
		this.for_each_fn = fn;
		this.handle();
		return this;
	}

	raw() {
		this.is_raw = true;
		return this;
	}

	values() {
		this.is_raw = "values";
		return this;
	}

	// oxlint-disable-next-line unicorn/no-thenable -- a Query runs when it is first awaited: then() starts it
	then<TResult1 = any, TResult2 = never>(
		fulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
		rejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
	): Promise<TResult1 | TResult2> {
		this.handle();
		return super.then(fulfilled, rejected);
	}

	catch<TResult = never>(
		rejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
	): Promise<any> {
		this.handle();
		return super.catch(rejected);
	}

	finally(fn?: (() => void) | null): Promise<any> {
		this.handle();
		return super.finally(fn);
	}
}
