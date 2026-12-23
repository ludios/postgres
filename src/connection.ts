import Stream from "stream";
import * as p from "./protocol.ts";
import { Errors, as_error, copy_error, query_error } from "./errors.ts";
import Result from "./result.ts";
import type { Described } from "./result.ts";
import { CLOSE } from "./query.ts";
import type { Query } from "./query.ts";
import type { Column, Value } from "./protocol.ts";
import type { Lease, Statement } from "./pool.ts";
import type postgres from "../types/index.js";
import type { Options, Timers } from "./index.ts";
import type { Ready } from "./startup.ts";
import type { Socket } from "./socket.ts";
import type { Built } from "./build.ts";
import type { Failure } from "./errors.ts";
import { binary_decoder, text_decoder } from "./types.ts";
import type { Types, Serializer } from "./types.ts";
import { now, channels, listened } from "./diagnostics.ts";
import {
	log_at,
	excerpt,
	guarded,
	lease_name,
	log,
	notice as log_notice,
	reason,
	target,
	tenths,
	unanswered_ms,
	unanswered_again_ms,
} from "./log.ts";
import type { Throttle } from "./log.ts";

const text = p.text,
	noop = (..._: any[]) => {},
	ending = /^\s*(commit|end|abort|rollback(?!\s+to\b)|prepare\s+transaction)\b/i,
	limit = 1000,
	refused = "postgres.js: query could not be built",
	skip = Symbol("skip"),
	unknown = 100,
	states = new WeakMap<Column[], Shape>(),
	after = 16;

let ids = 1,
	compiles = true;

/** The kinds of exchange that the server answers with each message, for #answered() */
const answers = {
	/** ParseComplete, ParameterDescription, NoData */
	statement: ["query", "describe"],
	/** BindComplete */
	bind: ["query"],
	/** RowDescription */
	description: ["query", "simple", "describe"],
	/** DataRow */
	rows: ["query", "simple", "step"],
	/** CommandComplete */
	completion: ["query", "simple", "step", "internal"],
	/** EmptyQueryResponse, and the COPY messages */
	query: ["query", "simple"],
	/** PortalSuspended */
	cursor: ["query", "step"],
} as const;

/**
 * One exchange with the server: the messages of a query (Parse to Sync, or one Query), or of the
 * connection's own work, and what the connection learns while they are in flight. A union by
 * `kind`: "query", a query of the extended protocol; "simple", one of the simple protocol; "step",
 * the next rows of a cursor; "describe", a Describe of a statement; "internal", the connection's
 * own, such as the rollback of an unsafe transaction; "local", a query that failed before it was
 * written.
 */
type Exchange =
	| QueryExchange
	| SimpleExchange
	| StepExchange
	| DescribeExchange
	| InternalExchange
	| LocalExchange;

/** What every exchange has */
type Base = {
	/** The lease that the exchange is sent through, or null for the pool's own work */
	lease: Lease | null;
	/** The rows and the command tag of the statement that the server is answering */
	result: Result;
	/** Whether the exchange's Sync, or its Query message (which syncs too), has been written */
	synced: boolean;
	/** Whether the exchange's ReadyForQuery has come */
	done: boolean;
	/** The connection's `#epoch` as of the exchange's write */
	epoch: number;
	/** Whether the statement ends a transaction */
	ends: boolean;
	/** Whether the query must have the connection to itself */
	alone: boolean;
	/** Whether the query is a COPY stream (readable() or writable()) */
	streaming: boolean;
	/** Whether a COPY still takes data from its stream: no query may be queued meanwhile */
	open: boolean;
	/** The error that the server answered with, or that reading an answer threw */
	error: Failure | null;
	/** An error of the exchange's own, before any answer of the server, such as a refused build */
	own: Failure | null;
	/** The scheduler's estimate of the exchange's time, in ms, or undefined without an estimate */
	cost: number | undefined;
	/** When the exchange became the head of `#sent`, by `#timers.now()`, so that the server works on it; null until then */
	headed: number | null;
	/** When the watchdog last logged the exchange as not finished (see unanswered()); null if never */
	reported: number | null;
};

/** What the exchanges of a user's query have */
type UserBase = Base & {
	query: Query;
	trace: postgres.QueryTrace | null;
	/**
	 * Settled as the exchange's cancel request is, or resolved once the connection has closed, since
	 * the exchange then fails with the close: see cancel()
	 */
	cancel: PromiseWithResolvers<void> | null;
	/** Whether a cancel request has been sent for this exchange */
	stopped: boolean;
	/** The promise of this exchange's cancel request while that request is in flight; otherwise null */
	stopping: Promise<unknown> | null;
};

/** The reader of the rows that an exchange gets */
type Reading = {
	/** The columns of the rows, once the server has described them (or the cache knows them) */
	columns: Column[] | null;
	/** The readers of `columns`, once a DataRow has come */
	reader: Shape | null;
};

/** The state of the COPY that a query may turn out to be */
type Copying = {
	/** The stream of a COPY, from the Copy*Response until the COPY's data has ended */
	stream: Stream.Readable | Stream.Writable | null;
	/** "in", "out" or "both", once the server has started a COPY FROM, TO or BOTH */
	copy: "in" | "out" | "both" | null;
	/** Whether we have sent all of the COPY data, for COPY FROM and COPY BOTH */
	copied: boolean;
	/** Whether the reader of a COPY TO stream wants more data */
	wanted: boolean;
	/** The final callback of a COPY FROM stream, until CommandComplete calls it */
	final: ((error?: Error | null) => void) | null;
};

/** The cursor of a query made with .cursor(), whose callback (see cursor_callback()) gets each batch of rows */
type Cursor = {
	/** The rows per Execute; 0 for all */
	rows: number;
	/** The portal's name, given as the exchange is written: "" (the unnamed portal) except on the lease of a sql.begin transaction */
	portal: string;
};

/** A query of the extended protocol */
type QueryExchange = UserBase &
	Reading &
	Copying & {
		kind: "query";
		/** The statement, from the pool's cache */
		statement: Statement;
		cursor: Cursor | null;
		/** The connection's entry for the prepared statement, once the exchange uses one */
		entry: Entry | null;
		/** The entry made for a statement that this exchange prepares */
		fresh: Entry | null;
		/** For a retry: the entry of the exchange that is retried */
		previous: Entry | null;
		/**
		 * Whether the exchange prepares the statement of `entry`: #register() sets this as it puts the
		 * exchange's new entry in the cache. While it is false, `entry` is null (as for the unnamed
		 * statement) or an entry that another exchange made.
		 */
		prepares: boolean;
		/** The types of the parameters, from ParameterDescription */
		params: number[] | null;
		/** The result format of each column for Bind, or null for text */
		formats: number[] | null;
		/** Whether the exchange waits for the server's description before it binds */
		describing: boolean;
		/** Whether the exchange bound after it waited for the server's description */
		described: boolean;
		/** Whether the exchange learns the description for its entry */
		learn: boolean;
		/** For a retry: whether the description must be compared with the previous entry's */
		verify: boolean;
		bound: boolean;
		/** Whether the cursor waits for its callback, after a PortalSuspended (a named portal) */
		suspended: boolean;
		/** Whether the cursor's callback is running, for the rows of a step that PortalSuspended ended */
		awaiting: boolean;
		/** The promise of the cursor callback's last call, which the query settles after */
		last: Promise<unknown> | null;
		retried: boolean;
		/** For a retry: the error of the exchange that is retried */
		original: Failure | null;
	};

/** A query exchange with a cursor */
type CursorExchange = QueryExchange & { cursor: Cursor };

/** A query of the simple protocol */
type SimpleExchange = UserBase &
	Reading &
	Copying & {
		kind: "simple";
		text: string;
		/** The results, one per statement of the text */
		results: Result[];
	};

/** The next rows of a cursor's named portal: an Execute, or a Close once the cursor ends */
type StepExchange = UserBase &
	Reading & {
		kind: "step";
		/** The cursor's exchange */
		origin: CursorExchange;
		/** Whether the step closes the cursor */
		end: boolean;
		/** What the cursor's callback threw, which the step fails its query with */
		failure: Failure | null;
		/** Whether the cursor waits for its callback, after a PortalSuspended */
		suspended: boolean;
		/** The promise of the cursor callback's last call, which the query settles after */
		last: Promise<unknown> | null;
	};

/** A Describe of a statement, for the pool: resolves with the statement's parameter types and columns */
type DescribeExchange = Base & {
	kind: "describe";
	query: null;
	text: string;
	/** The types of the parameters that the caller knows; 0 for one to describe */
	oids: number[];
	/** The types of the parameters, from ParameterDescription */
	params: number[] | null;
	columns: Column[] | null;
	resolve: (description: Description) => void;
	/** Called once the Describe has been written; null if nobody asked */
	onwrite: (() => void) | null;
	reject: (error: unknown) => void;
};

/** The connection's own work: the rollback of an unsafe transaction */
type InternalExchange = Base & {
	kind: "internal";
	query: null;
};

/** A query that failed before it was written, or a step that wrote nothing: settles without the server */
type LocalExchange = UserBase & {
	kind: "local";
	/** For a step: the cursor's exchange, which the step closes */
	origin: CursorExchange | null;
};

/** The exchanges that the server answers, of a user's query */
type UserExchange = QueryExchange | SimpleExchange | StepExchange;

/** The exchanges that may turn out to be a COPY */
type CopyExchange = QueryExchange | SimpleExchange;

/** The connection's cache entry for a prepared statement */
type Entry = {
	/** The name of the prepared statement on the connection */
	name: string;
	/** The types of the parameters, or null until the server has described them */
	oids: number[] | null;
	/** The columns of the statement's rows, once the server has described them */
	columns: Column[] | null;
	// What #binary_columns() gives for `columns`, once they are known
	binary: { columns: Column[]; formats: number[] } | null;
	/** The serializer of each parameter, once `oids` are known */
	serializers: ((value: any) => unknown)[] | null;
	/** "parsing" until ParseComplete, then "ready"; "stale" once the statement's shape has changed */
	state: "parsing" | "ready" | "stale";
	/** The version of the statement's shape that the entry was described for; -1 until then */
	version: number;
};

/** Reads the row at `i` of DataRow `x`; compiled by compile() */
type RowReader = (x: Buffer, i: number) => unknown;

/** The row readers of one list of columns, compiled once rows of it have been read `after` times */
type Shape = {
	columns: Column[];
	/** How many times rows of these columns have been read */
	seen: number;
	/** The reader of a row as an object, once compiled */
	object: RowReader | null;
	/** The reader of a row as an array, once compiled */
	array: RowReader | null;
	/** Whether a reader can be compiled: not too many columns, and compiling works */
	compilable: boolean;
};

/** What the pool gives a connection: the pool's types, and the pool's callbacks */
export type Events = {
	types: Types;
	// Method signatures: TypeScript checks their parameters bivariantly, so that the pool's callbacks
	// may take the Pooled connection that it made out of the Connection.
	/** Called once the connection may take queries again */
	onready(c: Connection): void;
	/** Called once the connection has closed; pool.ts's #onclose() says what the arguments are */
	onclose(c: Connection, error: Failure, lease_error: Failure | null, orderly: boolean): void;
	onnotify: Options["onnotify"];
	/** Called with each ParameterStatus of connection `c`, at its startup and after */
	onparameter(key: string, value: string, c: Connection): void;
	/** Throttles the lines about the server's own trouble (see #ErrorResponse()) for the whole pool */
	trouble: Throttle;
	/** Called with how long the head of `#sent` took, for the scheduler */
	ontimed: (sample: number, t: number) => void;
};

/** What describe() resolves with: the statement's parameter types and columns */
type Description = { params: number[]; columns: Column[] | null };

/** The `transform.value.from` of the options, or null for a raw() query */
type From = Options["transform"]["value"]["from"] | null;

/** @returns a new error for a transaction left open on a pooled connection (UNSAFE_TRANSACTION) */
function unsafe_transaction() {
	return Errors.generic("UNSAFE_TRANSACTION", "Only use sql.begin, sql.reserve or max: 1");
}

/** @returns whether `x` is a query made with .cursor() */
function is_cursor(x: Exchange): x is CursorExchange {
	return x.kind === "query" && x.cursor !== null;
}

/** @returns whether `x` is a cursor of the unnamed portal, whose Execute a Flush follows, not a Sync */
function unnamed_cursor(x: Exchange): x is CursorExchange {
	return is_cursor(x) && x.cursor.portal === "";
}

/** @returns the exchange of the cursor (with a named portal) that `x` is, steps, or closes; else null */
function cursor_of(x: UserExchange | LocalExchange) {
	if (x.kind === "step" || x.kind === "local") {
		return x.origin;
	}
	return is_cursor(x) && x.cursor.portal ? x : null;
}

/**
 * Calls the final callback of the COPY FROM stream of `item`, if one waits, once the server has
 * answered the COPY with its command tag, `command` and `count`, which the stream gets too.
 */
function finalize_copy(item: CopyExchange, command: string, count: number | null) {
	if (item.final) {
		if (item.stream) {
			Object.assign(item.stream, { count, command });
		}
		item.final();
		item.final = null;
	}
}

/**
 * @param serial - whether the socket is to carry nothing behind a query that waited for its
 *   description until that query is done (see `serial` in socket.ts)
 * @returns whether nothing may be written behind exchange `x` yet. A COPY holds
 * the connection until its ReadyForQuery, so that no query waits behind a slow
 * reader of its stream, and so that cancelling it can't hit another query.
 */
function holds(x: Exchange, serial: boolean) {
	return (
		(x.kind === "query" &&
			(x.describing || (unnamed_cursor(x) && !x.synced) || (serial && x.described && !x.done))) ||
		(x.error !== null && !x.done) ||
		(x.streaming && !x.done) ||
		(x.alone && !x.done)
	);
}

function exclusive(x: Exchange) {
	return unnamed_cursor(x) || x.streaming || x.alone;
}

/** @returns whether `x` is an exchange of a user's query, which the connection's own work is not */
function user(x: Exchange): x is UserExchange | LocalExchange {
	return x.kind !== "describe" && x.kind !== "internal";
}

/**
 * @returns the callback of the cursor of `query`, read when a batch of rows is ready, because the
 *   async iterator of .cursor() gives the query a new callback for each batch
 */
function cursor_callback(query: Query) {
	const { cursor_fn } = query;
	if (cursor_fn === null) {
		throw new Error("Bug: the query of a cursor has no callback");
	}
	return cursor_fn;
}

function cost(x: QueryExchange | SimpleExchange) {
	const { query } = x;
	if (query.cost && !is_cursor(x) && !x.streaming) {
		x.cost = query.cost.est === undefined ? unknown : query.cost.est;
	}
}

/**
 * @param entry - the connection's entry for the name of `statement`
 * @param statement - the pool's statement, whose `version` counts the shapes it has had
 * @returns whether a query can bind `entry` as it is: the server has parsed it ("ready", and not
 *   "stale"), and has described it with the shape that the statement has now
 */
function usable(
	entry: Entry,
	statement: Statement,
): entry is Entry & { oids: number[]; columns: Column[] } {
	return (
		entry.oids !== null &&
		entry.columns !== null &&
		entry.state === "ready" &&
		entry.version === statement.version
	);
}

/**
 * @param x - a query exchange that has been written
 * @returns the name of the prepared statement that `x` uses on the server: its entry's, or ""
 *   for the unnamed statement. `x.statement.name` is not it: that is the name that the pool gives
 *   to the next named Parse, which #recover() on any connection may change, and which an exchange
 *   that runs the unnamed statement doesn't use.
 */
function name_of(x: QueryExchange) {
	return x.entry ? x.entry.name : "";
}

/**
 * @param x - a query exchange that was written
 * @returns whether `x` prepares the statement of its entry, and a ParseComplete hasn't come for
 *   it: the server may not have the statement that `x` parsed
 */
function unparsed(x: QueryExchange): x is QueryExchange & { entry: Entry } {
	return x.prepares && x.entry !== null && x.entry.state === "parsing";
}

/**
 * @param x - a query exchange that the server has finished answering
 * @returns whether the error of `x` is taken to mean that the server doesn't have the statement of
 *   the entry that `x` used: a 26000 that came before BindComplete and doesn't have a context (the
 *   `where` field). The server's own error for a missing statement is such a one; a 26000 that a
 *   function of a procedural language raises has a context. This is a guess, which is wrong for a
 *   26000 without a context that a function written in C raises while the server plans the
 *   statement, or that a `transform.column.from` throws.
 */
function missed(x: QueryExchange): x is QueryExchange & { entry: Entry; error: Failure } {
	return (
		x.entry !== null && !x.bound && x.error !== null && x.error.code === "26000" && !x.error.where
	);
}

/**
 * @param built - a query's text and parameters, as built for the wire
 * @returns true if the type of some parameter is left for the server to infer (its oid is 0)
 */
function inferred(built: Built) {
	for (let i = 0; i < built.oids.length; i++) {
		if (!built.oids[i]) {
			return true;
		}
	}
	return false;
}

/**
 * @param entry   - a cached prepared statement
 * @param params  - the types of the parameters, as the server just described the statement again
 * @param columns - the columns of the rows, as the server just described the statement again
 * @returns true if `entry` was described too, with the same parameter types and column types
 */
function same(entry: Entry, params: number[], columns: Column[]) {
	const a = entry.oids || [],
		b = entry.columns;

	return (
		!!b &&
		a.length === params.length &&
		params.every((x, i) => x === a[i]) &&
		b.length === columns.length &&
		columns.every((x, i) => x.type === b[i].type)
	);
}

function outlived() {
	return Errors.generic("UNSAFE_TRANSACTION", "The cursor outlived its transaction");
}

function finish(x: UserExchange | LocalExchange) {
	const { query } = x;

	if (x.kind === "simple") {
		if (x.result.command !== null) {
			x.results.push(x.result);
		}
		const results = x.results;
		query.resolve(results.length > 1 ? results : results[0] || x.result);
		return;
	}

	query.resolve(x.result);
}

/**
 * @param x - an exchange whose statement the server has completed
 * @param columns - for a simple exchange, whose text may have several statements: the columns of
 *   the completed statement's result
 * @returns what `.statement` gives for the result, and for the exchange's query
 */
function statement_of(x: UserExchange, columns: Column[]): Described {
	if (x.kind === "simple") {
		return { name: "", string: x.text, types: [], columns };
	}
	// A step's own exchange learns nothing of the statement: the cursor's did
	const origin = x.kind === "step" ? x.origin : x,
		{ statement, params, entry } = origin;
	return {
		name: name_of(origin),
		string: statement.text,
		types: params || (entry && entry.oids) || [],
		columns: x.columns || [],
	};
}

/** @returns the text of the statement of exchange `x`; "" for an exchange that has none */
function text_of(x: Exchange): string {
	switch (x.kind) {
		case "query":
			return x.statement.text;
		case "simple":
		case "describe":
			return x.text;
		case "step":
			return x.origin.statement.text;
		case "internal":
			return "rollback";
		default:
			return x.origin ? x.origin.statement.text : "";
	}
}

function key(name: string) {
	// oxlint-disable-next-line no-unnecessary-type-conversion -- a transform.column.from of the user's may give a non-string, which a property key makes a string of
	const x = JSON.stringify(String(name));
	return name === "__proto__" ? "[" + x + "]" : x;
}

export function own(row: object, name: string, value: unknown) {
	Object.defineProperty(row, name, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * @param lease - the lease that the exchange is sent through, or null for the pool's own work
 * @param query - the query, or null for the connection's own work
 * @returns what every exchange starts with
 */
function base(lease: Lease | null, query: Query | null): Base {
	return {
		lease,
		result: new Result(),
		synced: false,
		done: false,
		epoch: 0,
		ends: false,
		alone: query?.alone ?? false,
		streaming: query?.streaming ?? false,
		open: query?.streaming ?? false,
		error: null,
		own: null,
		cost: undefined,
		headed: null,
		reported: null,
	};
}

/** @returns what every exchange of `query`, sent through `lease`, starts with */
function user_base(query: Query, lease: Lease | null): UserBase {
	return {
		...base(lease, query),
		query,
		trace: query.trace,
		cancel: null,
		stopped: false,
		stopping: null,
	};
}

/** @returns what every exchange that may turn out to be a COPY starts with */
function copying(): Copying {
	return { stream: null, copy: null, copied: false, wanted: false, final: null };
}

/** @returns a new exchange of the extended protocol, for `query`, of `statement`, sent through `lease` */
function QueryExchange(query: Query, lease: Lease | null, statement: Statement): QueryExchange {
	return {
		...user_base(query, lease),
		...copying(),
		kind: "query",
		statement,
		cursor: query.cursor_fn ? { rows: query.cursor_rows, portal: "" } : null,
		columns: null,
		reader: null,
		entry: null,
		fresh: null,
		previous: null,
		prepares: false,
		params: null,
		formats: null,
		describing: false,
		described: false,
		learn: false,
		verify: false,
		bound: false,
		suspended: false,
		awaiting: false,
		last: null,
		retried: false,
		original: null,
	};
}

/** @returns a new exchange of the simple protocol, for `query`, of `query_text`, sent through `lease` */
function SimpleExchange(query: Query, lease: Lease | null, query_text: string): SimpleExchange {
	return {
		...user_base(query, lease),
		...copying(),
		kind: "simple",
		text: query_text,
		results: [],
		columns: null,
		reader: null,
	};
}

/**
 * @param origin - the cursor's exchange
 * @param end - whether the step closes the cursor
 * @param failure - what the cursor's callback threw, which the step fails its query with
 * @returns a new step of the cursor
 */
function StepExchange(origin: CursorExchange, end: boolean, failure: Failure | null): StepExchange {
	return {
		...user_base(origin.query, origin.lease),
		kind: "step",
		origin,
		end,
		failure,
		columns: origin.columns,
		reader: null,
		suspended: false,
		last: null,
	};
}

/**
 * @param lease - the lease that the describe is sent through, or null for the pool's own
 * @param statement_text - the statement's text
 * @param oids - the types of the parameters that the caller knows; 0 for one to describe
 * @param resolve - gets the statement's description
 * @param reject - gets the error that the server answered with
 * @returns a new Describe of the statement
 */
function DescribeExchange(
	lease: Lease | null,
	statement_text: string,
	oids: number[],
	resolve: (description: Description) => void,
	reject: (error: unknown) => void,
	onwrite: (() => void) | null,
): DescribeExchange {
	return {
		...base(lease, null),
		kind: "describe",
		query: null,
		text: statement_text,
		oids,
		params: null,
		columns: null,
		resolve,
		reject,
		onwrite,
	};
}

/** @returns a new exchange of the connection's own: the rollback of an unsafe transaction */
function InternalExchange(): InternalExchange {
	return { ...base(null, null), kind: "internal", query: null };
}

/**
 * @param error - the error that the query failed with before it was written, or null for a step that
 *   only closes a cursor
 * @param origin - for a step: the cursor's exchange
 * @returns a new local exchange for `query`, sent through `lease`: see LocalExchange
 */
function LocalExchange(
	query: Query,
	lease: Lease | null,
	error: Failure | null,
	origin: CursorExchange | null,
): LocalExchange {
	return { ...user_base(query, lease), kind: "local", origin, own: error };
}

/**
 * @param name - the name of the prepared statement on the connection
 * @param oids - the types of the parameters, or null until the server has described them
 * @returns the connection's cache entry for a prepared statement
 */
function Entry(name: string, oids: number[] | null): Entry {
	return {
		name,
		oids,
		columns: null,
		// What #binary_columns() gives for `columns`, once they are known
		binary: null,
		serializers: null,
		state: "parsing",
		version: -1,
	};
}

function Rows(columns: Column[]): Shape {
	let state = states.get(columns);
	if (state === undefined) {
		state = {
			columns,
			seen: 0,
			object: null,
			array: null,
			compilable: compiles && columns.length <= 512,
		};
		states.set(columns, state);
	}
	return state;
}

/**
 * @param columns - the columns of a row; Rows() compiles at most 512
 * @param array - whether the reader gives the row as an array of its values, else as an object
 * @param from - the transform of each value, if any
 * @returns a reader of a row of `columns`, which starts at the first column's length in a DataRow
 *   and reads each value as #DataRow() reads it when no reader is compiled; a column named
 *   `__proto__` becomes an own property of the row, as in #DataRow(). Throws where code may not be
 *   made from text (a Content Security Policy), after which read() compiles nothing more.
 */
export function compile(columns: Column[], array: boolean, from: From) {
	const locals: string[] = [],
		body = ["let l = 0"],
		at = "x, i, i + l";

	columns.forEach((c, j) => {
		if (c.decode) {
			locals.push("d" + j + " = c[" + j + "].decode");
		} else if (c.parser) {
			locals.push("p" + j + " = c[" + j + "].parser");
		}
		const value = c.decode
			? "d" + j + "(" + at + ")"
			: c.parser
				? "p" + j + "(text(" + at + "))"
				: "text(" + at + ")";
		body.push(
			"l = (x[i] << 24) | (x[i + 1] << 16) | (x[i + 2] << 8) | x[i + 3]",
			"i += 4",
			"let v" + j + " = null",
			"l !== -1 && (v" + j + " = " + value + ", i += l)",
			from ? "v" + j + " = from(v" + j + ", c[" + j + "])" : "",
		);
	});

	body.push(
		array
			? "return [" + columns.map((c, j) => "v" + j).join(",") + "]"
			: "return {" + columns.map((c, j) => key(c.name) + ":v" + j).join(",") + "}",
	);

	// oxlint-disable-next-line typescript/no-implied-eval -- compiles the reader of one row shape from the code above
	return new Function(
		"c",
		"text",
		"from",
		(locals.length ? "const " + locals.join(", ") + "\n" : "") +
			"return function row(x, i) {\n" +
			body.filter(Boolean).join("\n") +
			"\n}",
	)(columns, text, from);
}

function read(state: Shape, array: boolean, from: From) {
	const kind = array ? "array" : "object";

	if (state[kind] !== null) {
		return state[kind];
	}

	if (!state.compilable || ++state.seen < after) {
		return null;
	}

	try {
		return (state[kind] = compile(state.columns, array, from));
	} catch (error) {
		compiles = state.compilable = false;
		log.connection.info(
			"cannot compile row readers; reading rows with the slower generic reader: {reason}",
			{ reason: reason(error), error },
		);
		return null;
	}
}

/**
 * A connection to the server, from the end of its startup: writes the exchanges that the pool
 * gives it, in order, and reads the server's answers to them
 */
export class Connection {
	readonly #ready: Ready;
	readonly #options: Options;
	readonly #events: Events;
	readonly #socket: Socket;
	readonly #timers: Timers;
	readonly #transform: Options["transform"];
	readonly #sent: Exchange[] = [];
	readonly #pending: Exchange[] = [];
	readonly #running = new Set<Query>();
	readonly #open = new Set<Exchange>();
	readonly prepared = new Map<string, Entry>();
	readonly #out = new p.Writer();
	readonly #frames: p.Frames;
	// The connection's target, as its log lines name it
	readonly #where: string;
	#blocker: Exchange | null = null;
	#rolling = false;
	// How many CancelRequests are in flight; until there are none, nothing more is written.
	#cancelling = 0;
	// How many local exchanges wait for #settle_soon() to settle them; they count as in flight.
	#settling = 0;
	#fence: Exchange | null = null;
	// The exchange whose messages #write() is making, or the head of `#sent` whose Bind and Execute
	// #described() is making; both run user code (a debug callback, a custom type's serializer)
	// that may cancel a query. Null otherwise. See #nothing_behind() and #release().
	#writing: Exchange | null = null;
	// Whether that user code canceled the query of `#writing`, whose messages are then dropped
	#withdrawn = false;
	#drained: (() => void) | null = null;
	#status: string;
	#flushing = false;
	#closed: ReturnType<typeof Errors.connection> | null = null;
	// Set by close() and by destroy(). The promise of close() resolves once the socket has
	// closed; the one that destroy() makes is resolved from the start, before the socket closes.
	#closing: PromiseWithResolvers<void> | null = null;
	// Whether destroy() was called. If it was called before the socket closed, `#closed` gets the
	// code CONNECTION_DESTROYED; otherwise (also after close()), `#closed` gets CONNECTION_CLOSED.
	#destroyed = false;
	// Whether #terminate() sent Terminate, which it does only with nothing in flight
	#terminated = false;
	// A fatal error that came with no query to give it to: a broken frame, a frame that no
	// query asked for, or an ErrorResponse while nothing was in flight.
	#connection_error: Failure | null = null;
	#portals = 0;
	#traced = 0;
	#epoch = 0;
	#head_since = 0;
	// When the connection last had nothing in flight, for the log line of a close
	#idle_since: number;
	// Why close() was called, for the log line of an orderly close; null if it was not called
	#close_reason: string | null = null;
	readonly id = ids++;
	readonly host: string | null;
	readonly port: number;
	readonly backend: p.Backend | null;
	readonly parameters: Record<string, string>;
	/** The lease that the connection is under, which the pool sets and clears */
	lease: Lease | null = null;

	/**
	 * @param ready - what the startup hands over: the socket, and what the server said of itself
	 * @param options - the pool's options
	 * @param events - the pool's types and callbacks
	 */
	constructor(ready: Ready, options: Options, events: Events) {
		this.#ready = ready;
		this.#options = options;
		this.#events = events;
		this.#socket = ready.socket;
		this.#timers = options.timers;
		this.#transform = options.transform;
		this.#frames = new p.Frames(
			(type, x, start, end) => this.#frame(type, x, start, end),
			this.#socket.shared,
			(error) => this.#abandon(error),
		);
		this.#where = target(options, ready.host, ready.port);
		this.#status = ready.status;
		this.#idle_since = this.#timers.now();
		this.host = ready.host;
		this.port = ready.port;
		this.backend = ready.backend;
		this.parameters = ready.parameters;
		this.#socket.ondata = (x) => this.#frames.push(x);
		this.#socket.ondrain = () => this.#ondrain();
		this.#socket.onclose = (error: Error | null) => this.#onclose(error);
		// The startup's ParameterStatus values, before whatever the server sent after ReadyForQuery
		if (events.onparameter) {
			for (const [k, v] of Object.entries(ready.parameters)) {
				events.onparameter(k, v, this);
			}
		}
		if (ready.rest && ready.rest.length) {
			this.#frames.push(ready.rest);
		}
		this.#socket.resume();
	}

	get status() {
		return this.#status;
	}

	get inflight() {
		// The exchange that #write() is making is in neither `#sent` nor `#pending` yet
		const made = this.#writing === null || this.#sent[0] === this.#writing ? 0 : 1;
		return this.#sent.length + this.#pending.length + this.#settling + made;
	}

	/**
	 * Whether an exchange that must run alone, such as a cursor or a stream, is in flight, or a
	 * cancel request holds the connection (see `held`). The pool pipelines nothing onto an
	 * exclusive connection. A query of its lease (if it has one) still comes to it, and waits in
	 * `#pending` until that exchange has ended and no cancel request holds the connection (while a
	 * COPY's stream is open, #queue() fails it instead)
	 */
	get exclusive() {
		return (!!this.#blocker && exclusive(this.#blocker)) || this.#cancelling > 0;
	}

	/**
	 * Whether a cancel request holds the connection: until the server has handled the request,
	 * or the request has failed, the connection writes nothing more, so that the request cannot
	 * hit a later query (see #hold())
	 */
	get held() {
		return this.#cancelling > 0;
	}

	get copying() {
		return !!this.#blocker && this.#blocker.streaming && this.#blocker.open;
	}

	get closed() {
		return this.#closed;
	}

	get closing() {
		return !!this.#closing;
	}

	ref() {
		return this.#socket.ref();
	}

	unref() {
		return this.#socket.unref();
	}

	#ondrain() {
		const x = this.#drained;
		this.#drained = null;
		if (x) {
			x();
		}
	}

	#flush() {
		this.#flushing = false;
		if (this.#closed) {
			this.#out.take();
			return true;
		}

		return this.#out.length ? this.#socket.write(this.#out.take()) : true;
	}

	#schedule(at_once?: boolean) {
		if (at_once || this.#out.length >= 65536) {
			return this.#flush();
		}

		if (!this.#flushing) {
			this.#flushing = true;
			process.nextTick(() => this.#flush());
		}
		return true;
	}

	#sync(x: Exchange, refuse?: boolean) {
		if (x.synced) {
			return;
		}

		x.synced = true;
		if (refuse) {
			p.query(this.#out, refused);
		} else {
			p.sync(this.#out);
		}
		this.#schedule();
	}

	#debug(query_text: string, values: Value[], oids: number[]) {
		if (typeof this.#options.debug === "function") {
			this.#options.debug(this.id, query_text, values, oids);
		}
	}

	#decorate(query: Query, error: unknown) {
		return query_error(error, query, this.#options.debug);
	}

	#settle_error(x: Exchange, error: Error) {
		if (x.kind === "describe") {
			x.reject(error);
		} else if (x.query && !x.query.settled) {
			x.query.reject(this.#decorate(x.query, error));
		}
	}

	/**
	 * Destroys the socket because of an error that came with no query to give it to.
	 *
	 * @param error - the error, which becomes the cause of `#closed`
	 */
	#abandon(error: Failure) {
		this.#connection_error = error;
		this.#socket.destroy();
	}

	/**
	 * @returns whether no exchange waits to be written, is being written, waits for its
	 *   ReadyForQuery, or waits for #settle_soon(). A cancel request in flight, and a cursor whose
	 *   callback runs between two of its steps, do not count.
	 */
	#idle() {
		return this.inflight === 0;
	}

	#terminate() {
		if (this.#closed) {
			if (this.#closing) {
				this.#closing.resolve();
			}
			return;
		}
		if (this.#terminated) {
			return;
		}

		this.#flush();
		this.#terminated = true;
		this.#socket.end(p.Terminate());
	}

	/**
	 * If close() was called, and destroy() was not: sends Terminate once #idle() is true, or, if
	 * the socket has closed already, resolves the promise that close() returned.
	 */
	#finish_closing() {
		if (this.#closing && !this.#destroyed && (this.#closed || this.#idle())) {
			this.#terminate();
		}
	}

	/**
	 * Tells the pool that the connection may take queries again, after the end of an exchange or
	 * of a cancel request's hold; first calls #finish_closing().
	 */
	#notify_ready() {
		this.#finish_closing();
		this.#events.onready(this);
	}

	#transaction() {
		return !!this.lease && this.lease.kind === "transaction";
	}

	/**
	 * @param oids  - the types of the parameters, as the server gave them or else as `built` has them
	 * @param built - the query, whose values are serialized; a value that it types (with
	 *                `sql.typed()`) keeps the serializer of its own type, whatever the server says
	 * @param cache - the statement's entry, whose `serializers` are kept, or an object that is dropped
	 */
	#serialize(oids: number[], built: Built, cache: { serializers?: Serializer[] | null }) {
		if (!cache.serializers) {
			cache.serializers = oids.map((x, i) => this.#events.types.serializer(built.oids[i] || x));
		}
		const serializers = cache.serializers,
			values = built.values,
			serialized = new Array<Value>(values.length);

		for (let i = 0; i < values.length; i++) {
			const value = values[i] === null ? null : (serializers[i](values[i]) as Value);
			if (
				value !== null &&
				value !== undefined &&
				typeof value !== "string" &&
				!(value instanceof Uint8Array)
			) {
				// A serializer must return a string or bytes. For anything else, Buffer.byteLength
				// throws here, where the error is this query's, instead of the writer corrupting the
				// wire later
				Buffer.byteLength(value);
			}
			serialized[i] = value;
		}

		return serialized;
	}

	/**
	 * Writes the Bind, Execute and Sync (or Flush, for an unnamed cursor) of query exchange `x`.
	 * @param name - the statement's name; "" for the unnamed statement
	 * @param values - the parameters, serialized
	 */
	#run(x: QueryExchange, name: string, values: Value[]) {
		const mark = this.#out.length,
			{ cursor } = x,
			// The unnamed portal of a cursor gets a Flush, so that its rows can be read, and a Sync later
			flushes = cursor !== null && cursor.portal === "";
		try {
			p.run(
				this.#out,
				cursor ? cursor.portal : "",
				name,
				values,
				cursor ? cursor.rows : 0,
				flushes,
				x.formats,
			);
		} catch (error) {
			this.#out.truncate(mark);
			throw error;
		}
		if (!flushes) {
			x.synced = true;
		}
		this.#debug(x.statement.text, values, x.entry?.oids ?? x.params ?? x.query.wire.built.oids);
	}

	#extended(x: QueryExchange) {
		const { query, statement } = x,
			{ built } = query.wire,
			cached = statement.name ? this.prepared.get(statement.name) : null,
			// Whether another exchange has written the Parse of the statement's name, and its
			// ParseComplete hasn't come. The server may refuse that Parse, and then has another
			// statement under the name, or doesn't have one. So `x` doesn't use the name: it parses the
			// unnamed statement, and leaves the entry alone.
			parsing = !!cached && cached.state === "parsing",
			name = parsing ? "" : statement.name,
			current = parsing ? null : cached;

		if (x.cursor) {
			x.cursor.portal = this.#transaction() ? "c" + this.#portals++ : "";
		}

		// An entry without parameter types belongs to an exchange that waits for its statement's
		// description, and the connection doesn't write anything behind such an exchange (see
		// holds()), so this would be a bug
		if (parsing && cached.oids === null) {
			throw Errors.generic(
				"STATEMENT_PENDING",
				"A statement was used before its description arrived",
			);
		}

		if (current && current !== x.previous && usable(current, statement)) {
			// raw() gets the bytes of the text
			const binary = query.is_raw === true ? null : current.binary;
			x.entry = current;
			x.columns = binary ? binary.columns : current.columns;
			x.formats = binary ? binary.formats : null;
			return this.#run(x, name, this.#serialize(current.oids, built, current));
		}

		if (x.retried) {
			x.verify = true;
			p.parse(this.#out, "", statement.text, built.oids);
			p.describe(this.#out, "S", "");
			p.flush(this.#out);
			x.describing = true;
			return;
		}

		const typed = !inferred(built);
		if (name) {
			x.fresh = Entry(name, typed ? built.oids : null);
		}
		if (current) {
			p.close(this.#out, "S", name);
		}
		p.parse(this.#out, name, statement.text, built.oids);
		p.describe(this.#out, "S", name);

		if (!typed) {
			p.flush(this.#out);
			x.describing = true;
			return;
		}

		x.learn = x.fresh !== null;
		this.#run(x, name, this.#serialize(built.oids, built, x.fresh || {}));
	}

	/**
	 * Writes a step of a cursor: an Execute of its portal, or a Close once the cursor ends.
	 * @returns `skip` (and writes nothing) when the cursor's transaction has ended and the step
	 *   only closes the cursor; otherwise null
	 * @throws the step's failure, or UNSAFE_TRANSACTION for a step that would read from a cursor
	 *   whose transaction has ended
	 */
	#stepped(x: StepExchange) {
		const { origin } = x;

		if (this.lease !== origin.lease || origin.epoch !== this.#epoch) {
			if (x.failure) {
				throw x.failure;
			}
			if (!x.end) {
				throw outlived();
			}
			return skip;
		}

		x.own = x.failure;
		if (x.end) {
			p.close(this.#out, "P", origin.cursor.portal);
		} else {
			p.execute(this.#out, origin.cursor.portal, origin.cursor.rows);
		}
		this.#sync(x);
		return null;
	}

	/**
	 * Writes the messages of exchange `x`, by its kind.
	 * @returns `skip` if nothing was written: for a local exchange, and for a step that only closes
	 *   a cursor whose transaction has ended
	 */
	#messages(x: Exchange) {
		switch (x.kind) {
			case "query":
				return this.#extended(x);
			case "simple":
				this.#debug(x.text, [], []);
				p.query(this.#out, x.text);
				x.synced = true;
				return;
			case "step":
				return this.#stepped(x);
			case "describe":
				p.parse(this.#out, "", x.text, x.oids);
				p.describe(this.#out, "S", "");
				this.#sync(x);
				return;
			case "internal":
				p.query(this.#out, "rollback");
				x.synced = true;
				return;
			case "local":
				return skip;
		}
	}

	/**
	 * Puts `entry`, the statement that exchange `x` prepares, in the cache, as the newest entry; and
	 * closes the oldest statement whose ParseComplete has come, once the cache holds more than `limit`.
	 */
	#register(x: QueryExchange, entry: Entry) {
		const current = this.prepared.get(entry.name);
		if (current) {
			this.prepared.delete(entry.name);
		}
		this.prepared.set(entry.name, entry);
		x.entry = entry;
		x.fresh = null;
		x.prepares = true;
		if (this.prepared.size <= limit) {
			return;
		}

		for (const [name, cached] of this.prepared) {
			if (cached.state !== "parsing") {
				this.prepared.delete(name);
				p.close(this.#out, "S", name);
				return;
			}
		}
	}

	/**
	 * Records that exchange `x` became the head of `#sent` at `t`: the server works on it from then
	 * on, so its time is counted from `t`.
	 */
	#headed(x: Exchange, t: number) {
		x.headed = t;
		this.#head_since = t;
		if (x.query) {
			x.query.headed = t;
		}
	}

	/** Fills in `trace`, the trace of exchange `x`, as `x` is written */
	#wrote(x: UserExchange, trace: postgres.QueryTrace) {
		this.#traced++;
		if (x.kind === "simple") {
			trace.query = x.text;
			trace.statement = "";
		} else {
			const origin = x.kind === "step" ? x.origin : x;
			trace.query = origin.statement.text;
			trace.statement = name_of(origin);
		}
		trace.parameters = this.#options.debug ? x.query.parameters : undefined;
		trace.connection = this.id;
		trace.host = this.host;
		trace.port = this.port;
		trace.sent = now();
	}

	/**
	 * Settles local exchange `x` once the code that wrote it has returned, and then, unless the
	 * socket has closed meanwhile, calls #notify_ready(), because no ReadyForQuery comes for an
	 * exchange that wrote nothing.
	 *
	 * @param x - a local exchange, with nothing in `#sent` ahead of it
	 */
	#settle_soon(x: Exchange) {
		this.#settling++;
		queueMicrotask(() => {
			this.#settling--;
			this.#settle(x);
			if (!this.#closed) {
				this.#notify_ready();
			}
		});
	}

	/**
	 * Takes over for exchange `x`, which wrote nothing, or whose messages were dropped because
	 * writing them threw, or because its query was canceled meanwhile (`x.own` then holds the error).
	 * @param refuse - whether a query with a lease and an error of its own fails the lease's
	 *   transaction too
	 * @returns null, once `x` has been dealt with: a local exchange settles with `x.own` (if any)
	 *   without an answer of the server, once nothing is in flight ahead of it. Or, if `refuse`, for a
	 *   query with a lease and an error of its own, a simple exchange of a query that the server
	 *   refuses, to be written in `x`'s place, so that the lease's transaction fails too.
	 */
	#skipped(x: Exchange, refuse = true): SimpleExchange | null {
		if (x.kind === "describe") {
			// Nothing was written, so the connection goes on; the describe fails with what writing threw
			x.reject(x.own || new Error("Bug: a describe wrote nothing"));
			return null;
		}
		if (x.kind === "internal") {
			// The connection's own messages are always written: this is a bug of this file
			this.#abandon(x.own || new Error("Bug: an exchange of the connection's own wrote nothing"));
			return null;
		}
		if (!x.own || x.kind === "step" || !this.lease || !refuse) {
			const settling_locally =
				x.kind === "local"
					? x
					: LocalExchange(x.query, x.lease, x.own, x.kind === "step" ? x.origin : null);
			if (this.#sent.length === 0) {
				this.#settle_soon(settling_locally);
			} else {
				this.#sent.push(settling_locally);
			}
			return null;
		}
		const refusal = SimpleExchange(x.query, x.lease, refused);
		refusal.own = x.own;
		refusal.ends = x.ends;
		refusal.cost = x.cost;
		// Not a COPY that takes data, whatever the query was to be
		refusal.open = false;
		this.#sync(refusal, true);
		return refusal;
	}

	#write(x: Exchange) {
		if (this.#writing !== null) {
			throw new Error("Bug: write() was called while it made the messages of another exchange");
		}
		const mark = this.#out.length;
		let result: unknown;
		this.#writing = x;
		try {
			result = this.#messages(x);
		} catch (error) {
			x.own = as_error(error);
			result = skip;
		} finally {
			this.#writing = null;
		}
		const cancelled = this.#withdrawn;
		this.#withdrawn = false;
		// That user code closed the socket, which failed what was in `#sent` and `#pending`, but not `x`
		if (this.#closed) {
			this.#out.truncate(mark);
			this.#settle_error(x, copy_error(this.#closed));
			return;
		}
		// That user code canceled the query of `x`, which fails as canceled (also if the code then
		// threw). Nothing of it was sent, so its lease's transaction goes on, as it does for a query
		// canceled while it waits in `#pending`.
		if (cancelled) {
			x.own = Errors.canceled();
			result = skip;
		}
		if (result === skip) {
			this.#out.truncate(mark);
			const refusal = this.#skipped(x, !cancelled);
			if (refusal === null) {
				return;
			}
			x = refusal;
		}
		if (x.kind === "query" && x.fresh) {
			this.#register(x, x.fresh);
		}
		if (is_cursor(x) && x.cursor.portal) {
			this.#open.add(x);
		}
		if (x.query) {
			x.query.active = this.#sent.length === 0;
		}
		if (x.ends) {
			this.#epoch++;
		}
		x.epoch = this.#epoch;
		if (this.#sent.length === 0) {
			this.#headed(x, this.#timers.now());
		}
		this.#sent.push(x);
		if (x.query && x.query.written === null) {
			x.query.written = x.headed ?? this.#timers.now();
		} else if (x.kind === "describe" && x.onwrite !== null) {
			x.onwrite();
		}
		if (holds(x, this.#socket.serial)) {
			this.#blocker = x;
		}
		if (user(x) && x.kind !== "local" && x.trace) {
			this.#wrote(x, x.trace);
		}
	}

	/**
	 * Writes what waits in `#pending`, in order, until the next exchange must wait: for an exchange in
	 * flight that must run alone (`#blocker`), for the cursors that the end of a transaction waits for
	 * (`#fence`), for a cancel request (see #hold()), or, if it must run alone itself, for what is in
	 * flight. Writes nothing while #write() makes an exchange: user code that #write() runs (a debug
	 * callback, a custom type's serializer) can call this, by cancel() of a waiting query, or by
	 * #queue() of a query that the pool gives the connection meanwhile, and writing then would put
	 * the next exchange in `#sent` ahead of the one whose messages are in `#out` already. The #release()
	 * that called #write() goes on once #write() returns.
	 */
	#release() {
		if (this.#writing !== null) {
			return;
		}
		for (
			let x = this.#pending[0];
			!this.#blocker && x !== undefined && x !== this.#fence;
			x = this.#pending[0]
		) {
			// Nothing is written while a cancel request holds the connection (see #hold()). An
			// exchange that must run alone waits for what is in flight to end: a query that may be
			// canceled (see lonely() in pool.ts) is then still unsent if its cancel comes meanwhile.
			if (this.#cancelling || (x.alone && this.#sent.length)) {
				break;
			}
			this.#pending.shift();
			this.#write(x);
		}

		this.#schedule();
	}

	#refresh() {
		if (this.#blocker && !holds(this.#blocker, this.#socket.serial)) {
			this.#blocker = null;
		}
		this.#release();
	}

	#queue(x: Exchange) {
		if (this.#closed) {
			this.#settle_error(x, copy_error(this.#closed));
			return;
		}

		if (this.#blocker && this.#blocker.streaming && this.#blocker.open) {
			this.#settle_error(
				x,
				Errors.generic("COPY_IN_PROGRESS", "You cannot execute queries during copy"),
			);
			return;
		}

		if (x.query) {
			x.query.state = this.backend;
		}
		if (this.#fence) {
			this.#pending.splice(this.#pending.indexOf(this.#fence), 0, x);
		} else if (x.ends && this.#open.size) {
			this.#pending.push((this.#fence = x));
		} else {
			this.#pending.push(x);
		}

		this.#release();
	}

	/**
	 * A cancel request names the backend, not a query, so it cancels whatever the backend runs
	 * when the request arrives. Once the server has finished `x`, that is the next exchange written,
	 * if there is one; and the client can't tell whether the server has finished `x`.
	 *
	 * @param x - an exchange of `#sent`
	 * @returns whether a cancel request for `x` can only cancel `x`: no exchange that the server
	 *   answers was written after `x`, and #write() is not making one
	 */
	#nothing_behind(x: UserExchange) {
		const i = this.#sent.indexOf(x);
		if (i === -1) {
			throw new Error("Bug: nothing_behind() needs an exchange of sent");
		}
		return this.#writing === null && this.#sent.slice(i + 1).every((y) => y.kind === "local");
	}

	/**
	 * Logs that the connection doesn't send a cancel request for exchange `x`, since another exchange
	 * was written behind `x` (see #nothing_behind()). At info, because `.signal()` ignores the
	 * rejection, and the query then runs until it finishes.
	 * @returns a promise that rejects with CANCEL_NOT_SENT
	 */
	#not_sent(x: UserExchange) {
		log.connection.info(
			"didn't send a cancel request for a query on connection {id} to {target}: the connection has sent another query after it, or is sending one, which the request could cancel instead; sql: {text}",
			{ id: this.id, target: this.#where, text: excerpt(text_of(x)) },
		);
		return Promise.reject(
			Errors.generic(
				"CANCEL_NOT_SENT",
				"the connection has already sent another query after this one, or is sending one, and a cancel request could cancel that query instead",
			),
		);
	}

	/**
	 * Writes nothing more on this connection until `promise` settles, and the pool
	 * sends it no queries meanwhile. Then the connection writes what waits in
	 * `#pending`, and tells the pool that it can take queries again.
	 *
	 * If `promise` rejects with CONNECT_TIMEOUT, the cancel request may still reach
	 * the server and cancel whatever the backend runs then, so the connection
	 * closes instead, and writes nothing more.
	 *
	 * @param promise settles once a cancel request has been handled, or has failed
	 */
	#hold(promise: Promise<unknown>) {
		const done = () => {
			this.#cancelling--;
			if (this.#cancelling === 0 && !this.#closed) {
				this.#release();
				this.#notify_ready();
			}
		};
		this.#cancelling++;
		promise.then(done, (error) => {
			if (error?.code === "CONNECT_TIMEOUT") {
				this.#abandon(error);
			} else {
				log.connection.warn(
					"cancel request for connection {id} to {target} failed; the query may still be running: {reason}",
					{ id: this.id, target: this.#where, reason: reason(error), error },
				);
				done();
			}
		});
	}

	/**
	 * Sends a CancelRequest for exchange `x`, the head of `#sent`, unless one is in
	 * flight already, and writes nothing more on this connection until the server
	 * has closed the cancel connection. PostgreSQL drops a cancel that reaches a backend waiting for its
	 * next command, so the cancel can't hit a query written after that. If an exchange was written
	 * behind `x` already, doesn't send anything (see #nothing_behind()).
	 *
	 * @returns a promise that settles as the CancelRequest does, or that rejects with
	 *   CANCEL_NOT_SENT
	 */
	#stop(x: UserExchange) {
		// A cancel request for anything else would hit whatever the backend runs next
		if (this.#sent[0] !== x) {
			const i = this.#sent.indexOf(x);
			const got = i === -1 ? "an exchange that is not in sent" : "sent[" + i + "]";
			throw new Error("Bug: stop() needs sent[0], but got " + got);
		}
		if (!x.stopping) {
			if (!this.#nothing_behind(x)) {
				return this.#not_sent(x);
			}
			x.stopped = true;
			x.stopping = this.#ready.cancel();
			// The server drops a cancel request that arrives between two messages of an
			// exchange, so a later call sends another. Before the hold, which may make
			// the connection write again
			const settled = () => {
				x.stopping = null;
			};
			x.stopping.then(settled, settled);
			this.#hold(x.stopping);
		}
		return x.stopping;
	}

	/**
	 * Stops the COPY of exchange `x`, the head of `#sent`, as the protocol allows.
	 * COPY FROM and COPY BOTH stop with CopyFail and CopyDone, because the server
	 * holds back a cancel request while it waits for COPY data. COPY TO stops only
	 * with a cancel request. A COPY TO stream, or a stream still sending, fails with
	 * `Errors.canceled()` right away, unless #stop() refuses to send the cancel request, since the
	 * COPY then runs to its end.
	 *
	 * @returns a promise that settles once the stop has been sent, or that rejects with
	 *   CANCEL_NOT_SENT (see #stop())
	 */
	#cancel_copy(x: CopyExchange) {
		if (x.copy === "out") {
			// Also once the COPY data has ended, since statements after the COPY in the same
			// query may still run. Before the destroy, so that the hold also covers what resuming the socket finishes
			const stopped = this.#stop(x);
			if (x.stream && x.stopping !== null) {
				x.stream.destroy(Errors.canceled());
			}
			return stopped;
		}
		if (x.stream && !x.copied) {
			x.stream.destroy(Errors.canceled());
			return Promise.resolve();
		}
		return this.#stop(x);
	}

	/**
	 * @param columns - the columns of a prepared statement, as RowDescription describes them
	 * @returns for the queries that run the statement: the columns, with a decoder of the binary
	 *   format for each column that is read in binary, and the result format of each column for
	 *   Bind (1 for binary, 0 for text); or null, if no column is read in binary
	 */
	#binary_columns(columns: Column[]) {
		let binary: Entry["binary"] = null;
		for (let i = 0; i < columns.length; i++) {
			// The parser that the column has as text, so that the decoder gives what it would
			const decode = binary_decoder(columns[i].type, columns[i].parser);
			if (decode) {
				binary = binary || { columns: columns.slice(), formats: columns.map(() => 0) };
				binary.columns[i] = { ...columns[i], decode };
				binary.formats[i] = 1;
			}
		}
		return binary;
	}

	/**
	 * Gives `entry` the server's description of its statement, and `statement` the shape that it
	 * describes.
	 * @param oids - the types of the parameters
	 * @param columns - the columns of the rows
	 */
	#learned(entry: Entry, statement: Statement, oids: number[], columns: Column[]) {
		const shape = oids.join() + ":" + columns.map((x) => x.type).join();
		entry.oids = oids;
		entry.columns = columns;
		if (statement.shape !== shape) {
			if (statement.shape !== undefined) {
				statement.version++;
			}
			statement.shape = shape;
		}
		entry.version = statement.version;
		entry.binary = this.#binary_columns(columns);
	}

	#stale(entry: Entry) {
		if (this.prepared.get(entry.name) === entry) {
			entry.state = "stale";
		}
	}

	/**
	 * Writes the Bind, Execute and Sync of query exchange `x`, whose statement the server has just
	 * described; or, for a retry whose statement has the shape it had, only the Sync, so that `x`
	 * fails with the error that it retries.
	 */
	#bind_described(x: QueryExchange) {
		const { built } = x.query.wire,
			params = x.params || [],
			columns = x.columns || [];

		if (x.verify) {
			const previous = x.previous;
			if (previous && same(previous, params, columns)) {
				if (x.original) {
					x.own = x.original;
					this.#sync(x);
					return;
				}
			} else if (previous) {
				this.#stale(previous);
				x.statement.version++;
			}
			this.#run(x, "", this.#serialize(params, built, {}));
			return;
		}
		const entry = x.entry;
		if (entry) {
			this.#learned(entry, x.statement, params, columns);
		}
		this.#run(x, name_of(x), this.#serialize(params, built, entry || {}));
	}

	#described(x: QueryExchange) {
		x.describing = false;
		x.described = true;
		// The server drops a cancel request that comes while it waits for the rest of the query, so
		// the query's Bind and Execute are left out, and it fails as canceled. Its statement keeps
		// the description, as it would have.
		if (x.stopped) {
			if (x.entry && !x.verify) {
				this.#learned(x.entry, x.statement, x.params || [], x.columns || []);
			}
			x.own = Errors.canceled();
			this.#sync(x, !!this.lease);
			return;
		}
		const mark = this.#out.length;
		let failure: Failure | null = null;
		// The serializers and the debug callback are user code, which may cancel the query (see
		// cancel())
		this.#writing = x;
		try {
			this.#bind_described(x);
		} catch (error) {
			failure = as_error(error);
		} finally {
			this.#writing = null;
		}
		const cancelled = this.#withdrawn;
		this.#withdrawn = false;
		if (cancelled) {
			failure = Errors.canceled();
		}
		// Whatever was written of the Bind, Execute and Sync is dropped, so that the query doesn't
		// run. A query that the code canceled ends with a Sync, so that its lease's transaction goes
		// on, as in #write()
		if (failure !== null) {
			this.#out.truncate(mark);
			x.synced = false;
			x.own = failure;
			this.#sync(x, !!this.lease && !cancelled);
		}
	}

	#drop(entry: Entry) {
		if (this.prepared.get(entry.name) === entry) {
			this.prepared.delete(entry.name);
		}
	}

	/**
	 * @returns whether query exchange `x`, which failed before the server ran its statement, can be
	 *   run again. It is the first run, and doesn't have an error of its own, a cancel, a cursor or
	 *   a stream. The connection is idle outside a transaction, on the lease that `x` had, and
	 *   isn't closing. And nothing else is in flight on it, unless `x` is a query of the pool (not
	 *   of a lease) and the pool may have more than one connection.
	 */
	#retryable(x: QueryExchange) {
		return (
			!x.own &&
			!x.retried &&
			!x.stopped &&
			!x.query.cancelled &&
			x.cursor === null &&
			!x.streaming &&
			x.lease === this.lease &&
			this.#status === "I" &&
			!this.#closing &&
			(this.#sent.length === 0 || (!x.lease && this.#options.max !== 1))
		);
	}

	#again(x: QueryExchange, original: Failure | null) {
		const retry = QueryExchange(x.query, x.lease, x.statement);
		retry.ends = x.ends;
		retry.retried = true;
		retry.original = original;
		retry.previous = x.entry;
		retry.cost = x.cost;

		if (this.#sent.length) {
			this.#queue(retry);
			return;
		}

		this.#pending.unshift(retry);
		this.#release();
	}

	/**
	 * Logs `template`, and runs `x` again if it can be run again (see #retryable()).
	 * @param entry - the entry of `x`, whose name the server refused or didn't find
	 * @param template - the line, with `{name}` for the entry's name, and `{id}` and `{target}` for
	 *   the connection's; `retrying` is added to its properties
	 * @returns whether `x` runs again
	 */
	#again_warned(x: QueryExchange, entry: Entry, template: string) {
		const retrying = this.#retryable(x);
		log.connection.warn(template, {
			name: entry.name,
			id: this.id,
			target: this.#where,
			retrying,
		});
		if (retrying) {
			this.#again(x, null);
		}
		return retrying;
	}

	/**
	 * Makes the cache, and the pool's name for the statement, fit the error of query exchange `x`;
	 * and queues a new exchange for the query of `x` if the error may come from the cached
	 * statement, and not from the query, and `x` can be run again (see #retryable()).
	 * @param error - `x.error`: what the server answered `x` with, or what the client threw as it
	 *   read the answer (a `transform.column.from`, say), which is treated like the server's
	 * @returns whether a new exchange was queued; if not, the caller rejects the query
	 */
	#recover(x: QueryExchange, error: Failure) {
		const { entry } = x;
		if (!entry) {
			return false;
		}

		// An entry left in the cache would stay "parsing", so a later query of the statement would
		// either throw STATEMENT_PENDING or parse the unnamed statement, every time
		if (unparsed(x)) {
			this.#drop(entry);
			if (error.code !== "42P05") {
				return false;
			}
			// The server refused the name that `x` parsed, its entry's. The pool's name for the
			// statement is another one already, if a connection that also got 42P05 has renamed it.
			if (x.statement.name === entry.name) {
				x.statement.name += "_";
			}
			return this.#again_warned(
				x,
				entry,
				"prepared statement {name} already exists on connection {id} to {target}; preparing its statement under another name from now on (behind a pooler that shares server connections, set prepare: false)",
			);
		}

		// After BindComplete, the server found the statement, so the error came from running the
		// query, a 26000 too (from a function that the query calls, say), and it must not run again
		if (x.bound) {
			return false;
		}

		// A 26000 with a context is not taken for a missing statement (see missed()): a function
		// raised it before BindComplete, as an immutable function of constants does while the server
		// plans the statement, and running the query again would repeat what the function did that an
		// error doesn't undo, such as advancing a sequence.
		if (missed(x)) {
			this.#drop(entry);
			return this.#again_warned(
				x,
				entry,
				"prepared statement {name} no longer exists on connection {id} to {target}; preparing it again when it is next used",
			);
		}

		// Any other error before BindComplete may mean that the statement no longer fits what the
		// server has now. A query that runs again finds out, from a new description (see
		// #bind_described()); for one that doesn't, the statement is taken to be stale. Unless `x`
		// prepared the statement itself: then the server described it for `x`, and the error may
		// not even answer a Bind (see #described(), which may write a refused query instead).
		if (!this.#retryable(x)) {
			if (!x.prepares) {
				this.#stale(entry);
			}
			return false;
		}
		log.connection.debug(
			"re-describing statement {name} on connection {id} to {target} to decide whether to retry the query: {reason}",
			{ name: entry.name, id: this.id, target: this.#where, reason: reason(error), error },
		);
		this.#again(x, error);
		return true;
	}

	#unfence(cursor: CursorExchange) {
		if (!this.#open.delete(cursor) || this.#open.size || !this.#fence) {
			return;
		}
		this.#fence = null;
		this.#release();
	}

	/**
	 * Gives the cursor's callback the rows of exchange `x` (the cursor's, or a step's), whose named
	 * portal PortalSuspended has suspended; then queues the next step: an Execute, or the Close that
	 * what the callback returned or threw asks for.
	 */
	#suspended(x: QueryExchange | StepExchange) {
		const origin = x.kind === "step" ? x.origin : is_cursor(x) ? x : null,
			{ query } = x;
		if (origin === null) {
			// #PortalSuspended() refuses such a query, so this does not happen
			query.reject(this.#decorate(query, new Error("Bug: a suspended query without a cursor")));
			return;
		}

		this.#running.add(query);

		new Promise((r) => r(cursor_callback(query)(x.result))).then(
			(next) => {
				this.#running.delete(query);
				if (query.settled) {
					return this.#unfence(origin);
				}
				this.#queue(StepExchange(origin, next === CLOSE || !!query.aborted, query.aborted || null));
			},
			(error) => {
				this.#running.delete(query);
				if (query.settled) {
					return this.#unfence(origin);
				}
				this.#queue(StepExchange(origin, true, as_error(error)));
			},
		);
	}

	/**
	 * Settles exchange `x`, which the server has finished answering (or which wrote nothing, or whose
	 * connection closed). Its query, or the caller of a describe, gets `x.own` if `x` has one, or
	 * else `x.error`, or else the result; unless #recover() runs the query again.
	 */
	#settle(x: Exchange) {
		if (x.kind === "internal") {
			return;
		}

		if (x.kind === "describe") {
			const failure = x.own || x.error;
			if (failure) {
				x.reject(failure);
			} else {
				x.resolve({ params: x.params || [], columns: x.columns });
			}
			return;
		}

		// The cache is put right whatever `x` settles with, and before #unfence() lets other exchanges
		// be written, which would use it. A query that runs again doesn't have a cursor or an error
		// of its own, so nothing below is for it.
		if (x.kind === "query" && x.error && this.#recover(x, x.error)) {
			return;
		}
		const { query } = x,
			origin = cursor_of(x),
			waiting = (x.kind === "query" || x.kind === "step") && x.suspended;
		if (origin && (x.own || x.error || !waiting)) {
			this.#unfence(origin);
		}

		if (x.own) {
			query.reject(this.#decorate(query, x.own));
			return;
		}

		if (x.error) {
			this.#settle_error(x, x.error);
			return;
		}

		if ((x.kind === "query" || x.kind === "step") && x.suspended) {
			this.#suspended(x);
			return;
		}

		const last = x.kind === "query" || x.kind === "step" ? x.last : null;
		if (last) {
			last.then(
				() => query.settled || finish(x),
				(error) => query.settled || query.reject(this.#decorate(query, error)),
			);
		} else if (!query.settled) {
			finish(x);
		}
	}

	/**
	 * Logs the close, before the queries in flight are failed: at debug if the pool asked for it,
	 * at error for a protocol error, at info for a server's idle-session timeout that hit an idle
	 * connection, and at warning otherwise (the callers get the errors).
	 * @param error - the socket's error, if it failed
	 * @param fatal - the server's FATAL error, or the error that #abandon() closed the socket for
	 * @param orderly - whether Terminate was sent and nothing was in flight
	 */
	#log_close(error: Error | null, fatal: Failure | false | null, orderly: boolean) {
		const lost =
				this.#sent.concat(this.#pending).filter((x) => user(x) && !x.query.settled).length +
				this.#running.size,
			kind = this.lease ? this.lease.kind : null,
			held = kind === null ? "" : "held by " + lease_name(kind),
			// What the close cost, or how long the connection had been idle
			impact =
				lost || held
					? " (" +
						[lost ? "{lost} queries in flight failed" : "", held].filter(Boolean).join("; ") +
						")"
					: " after {idle} s idle",
			properties: Record<string, unknown> = {
				id: this.id,
				target: this.#where,
				lost,
				idle: tenths(this.#timers.now() - this.#idle_since),
			};

		if (orderly) {
			log.connection.debug("connection {id} to {target} closed: {why}", {
				...properties,
				why: this.#close_reason ?? "close() called",
			});
		} else if (this.#destroyed && !this.#connection_error) {
			log.connection.debug("connection {id} to {target} destroyed" + impact, properties);
		} else if (this.#connection_error && this.#connection_error.code === "CONNECT_TIMEOUT") {
			log.connection.warn(
				"cancel request for connection {id} to {target} timed out after {connect_timeout} s; closed the connection, since the request could still arrive and cancel a later query" +
					impact,
				{ ...properties, connect_timeout: this.#options.connect_timeout },
			);
		} else if (this.#connection_error && this.#connection_error.severity !== "FATAL") {
			log.connection.error("closed connection {id} to {target}" + impact + ": {reason}", {
				...properties,
				reason: reason(this.#connection_error),
				error: this.#connection_error,
			});
		} else if (fatal) {
			log_at(
				log.connection,
				fatal.code === "57P05" && !lost && !kind ? "info" : "warning",
				"server closed connection {id} to {target}" + impact + ": {reason}",
				{ ...properties, reason: reason(fatal), error: fatal },
			);
		} else if (error) {
			log.connection.warn("connection {id} to {target} lost" + impact + ": {reason}", {
				...properties,
				reason: reason(error),
				error,
			});
		} else {
			log.connection.warn(
				"connection {id} to {target} lost" +
					impact +
					": the socket closed, and neither the server nor the OS gave a reason",
				properties,
			);
		}
	}

	#onclose(error: Error | null) {
		if (this.#closed) {
			return;
		}

		this.#out.take();
		this.#blocker = null;
		this.#fence = null;
		const orderly = this.#terminated && this.#idle(),
			head = this.#sent[0],
			fatal =
				this.#connection_error ||
				(head && head.error && head.error.severity === "FATAL" && head.error);
		const ended = Errors.connection(
			this.#destroyed ? "CONNECTION_DESTROYED" : "CONNECTION_CLOSED",
			this.#options,
			this.#ready.host,
			this.#ready.port,
		);
		this.#closed = ended;
		ended.cause = fatal || error || undefined;
		this.#log_close(error, fatal, orderly);
		// A FATAL error that came with no query to give it to, such as from
		// idle_in_transaction_session_timeout, is what ended the lease (if any)
		let lease_error =
			this.#connection_error && this.#connection_error.severity === "FATAL"
				? this.#connection_error
				: null;
		this.#sent.splice(0).forEach((x) => {
			if (user(x)) {
				// The query fails with `#closed`, so there is nothing left to cancel
				if (x.cancel) {
					x.cancel.resolve();
				}
				if (x.kind !== "step" && x.kind !== "local" && x.stream) {
					x.stream.destroy(ended);
				}
			}
			if (x.own) {
				this.#settle(x);
				// The lease (if any) rejects with the FATAL error that answered its head, as below
				if (x === head && lease_error === null && x.error === fatal && !x.ends) {
					lease_error = x.error;
				}
				return;
			}
			// The head's own FATAL error is copied too, because it may be `#closed.cause`, which every
			// copy of `#closed` shares
			const cause = x === head && x.error && x.error.severity === "FATAL" ? x.error : ended,
				copied = copy_error(cause);
			// settle_error adds x's query to `copied`
			this.#settle_error(x, copied);
			// Otherwise the lease rejects with the head's error, the head being the lease's own query.
			// Not with a FATAL error for a statement that ends a transaction (such as COMMIT), which
			// the server may have committed: then the lease rejects with `#closed`, whose cause it is.
			if (x === head && lease_error === null && (cause === ended || (cause === fatal && !x.ends))) {
				lease_error = copied;
			}
		});
		this.#pending
			.splice(0)
			.forEach((x) => (x.own ? this.#settle(x) : this.#settle_error(x, copy_error(ended))));
		this.#running.forEach(
			(query) => query.settled || query.reject(this.#decorate(query, copy_error(ended))),
		);
		this.#running.clear();
		this.#open.clear();
		if (this.#closing) {
			this.#closing.resolve();
		}
		this.#events.onclose(this, ended, lease_error, orderly);
	}

	#first() {
		const x = this.#sent[0];
		if (x && user(x) && x.trace && x.trace.firstByte === null) {
			x.trace.firstByte = now();
		}
	}

	#fail(x: Exchange, error: Failure) {
		x.error = x.error || error;
		if (x.kind === "query") {
			x.describing = false;
		}
		x.open = false;
		this.#sync(x);
	}

	#unsupported(x: string) {
		if (this.#sent[0]) {
			this.#fail(this.#sent[0], Errors.not_supported(x));
		}
	}

	/**
	 * @param message - the message's name, for the error
	 * @param kinds - the kinds of exchange that the server answers with the message
	 * @returns the head of `#sent`, which the server's `message` answers
	 * @throws UNEXPECTED_MESSAGE if nothing is in flight, or the head is of another kind: the server
	 *   broke the protocol, or this file has a bug
	 */
	#answered<K extends Exchange["kind"]>(message: string, kinds: readonly K[]) {
		const x = this.#sent[0];
		if (x === undefined) {
			throw Errors.generic(
				"UNEXPECTED_MESSAGE",
				"A " + message + " came while nothing was in flight",
			);
		}
		if (!(kinds as readonly string[]).includes(x.kind)) {
			throw Errors.generic(
				"UNEXPECTED_MESSAGE",
				"A " + message + " came for a " + x.kind + " exchange",
			);
		}
		return x as Extract<Exchange, { kind: K }>;
	}

	#ParseComplete() {
		const x = this.#answered("ParseComplete", answers.statement);
		// The only Parse of an exchange that prepares a statement is the one of that statement
		if (x.kind === "query" && x.prepares) {
			if (x.entry === null) {
				throw new Error("Bug: an exchange that prepares a statement doesn't have an entry");
			}
			if (x.entry.state === "parsing") {
				x.entry.state = "ready";
			}
		}
	}

	#BindComplete() {
		this.#answered("BindComplete", answers.bind).bound = true;
	}

	#ParameterDescription(x: Buffer, start: number) {
		this.#answered("ParameterDescription", answers.statement).params = p.parameter_description(
			x,
			start,
		);
	}

	#received(x: QueryExchange | SimpleExchange | DescribeExchange, columns: Column[]) {
		if (x.kind === "simple" && x.result.command !== null) {
			x.results.push(x.result);
			x.result = new Result();
		}
		x.columns = columns;
		x.result.columns = columns;
		if (x.kind !== "query") {
			return;
		}
		if (x.learn) {
			x.learn = false;
			if (x.entry && x.prepares) {
				// A query whose types were all given: the entry was made with them
				this.#learned(x.entry, x.statement, x.query.wire.built.oids, columns);
			}
		}
		if (x.describing) {
			this.#described(x);
		}
	}

	#column(name: string, table: number, number: number, type: number): Column {
		const parser = this.#events.types.parser(type);
		return {
			name: this.#transform.column.from ? this.#transform.column.from(name) : name,
			parser: parser.identity ? null : parser,
			decode: text_decoder(type, parser),
			table,
			number,
			type,
		};
	}

	#RowDescription(x: Buffer, start: number) {
		this.#received(
			this.#answered("RowDescription", answers.description),
			p.row_description(x, start, 0, (name, table, number, type) =>
				this.#column(name, table, number, type),
			),
		);
	}

	#NoData() {
		this.#received(this.#answered("NoData", answers.statement), []);
	}

	#DataRow(x: Buffer, start: number) {
		const item = this.#answered("DataRow", answers.rows),
			{ query, columns } = item,
			raw = query.is_raw,
			from = raw !== true ? this.#transform.value.from : null;
		if (columns === null) {
			throw Errors.generic("UNEXPECTED_MESSAGE", "A DataRow came before the RowDescription");
		}
		if (item.reader === null || item.reader.columns !== columns) {
			item.reader = Rows(columns);
		}
		const shape = item.reader,
			fast = raw !== true && read(shape, !!raw, from),
			n = columns.length,
			result = item.result;

		// An object or an array of the user's values: any shape
		let row: any;
		if (fast) {
			row = fast(x, start + 7);
		} else {
			row = raw ? new Array(n) : {};
			let i = start + 7;
			for (let j = 0; j < n; j++) {
				const length = (x[i] << 24) | (x[i + 1] << 16) | (x[i + 2] << 8) | x[i + 3],
					col = columns[j];
				i += 4;
				let value = null;
				if (length !== -1) {
					value =
						raw === true
							? Buffer.from(x.subarray(i, i + length))
							: col.decode
								? col.decode(x, i, i + length)
								: col.parser
									? col.parser(text(x, i, i + length))
									: text(x, i, i + length);
					i += length;
				}
				if (from) {
					value = from(value, col);
				}
				if (raw) {
					row[j] = value;
				} else if (col.name === "__proto__") {
					own(row, col.name, value);
				} else {
					row[col.name] = value;
				}
			}
		}

		const transformed = this.#transform.row.from ? this.#transform.row.from(row) : row;
		if (query.for_each_fn) {
			query.for_each_fn(transformed, result);
		} else {
			result[result.length] = transformed;
		}
	}

	#CommandComplete(x: Buffer, start: number, end: number) {
		const item = this.#answered("CommandComplete", answers.completion),
			{ command, count } = p.command_complete(x, start, end),
			result = item.result;

		result.command = command;
		result.count = count;
		result.state = this.backend;
		if (item.kind === "internal") {
			return;
		}
		// The RowDescription gave each result of a simple query its columns; one after it has none
		if (item.kind !== "simple") {
			result.columns = result.columns || item.columns;
		}
		item.query.completed = result.statement = statement_of(item, result.columns || []);

		if (item.kind === "simple") {
			finalize_copy(item, command, count);
			item.results.push(item.result);
			item.result = new Result();
			return;
		}

		if (item.kind === "query") {
			finalize_copy(item, command, count);
		}
		const cursor = item.kind === "query" ? item.cursor : item.origin.cursor;
		if (cursor) {
			if (unnamed_cursor(item)) {
				this.#sync(item);
			}
			// Not the tag's count: a command such as SHOW has rows, but no count in its tag
			if (result.length) {
				(item.last = new Promise((r) => r(cursor_callback(item.query)(result)))).catch(noop);
			}
		}
	}

	#EmptyQueryResponse() {
		const item = this.#answered("EmptyQueryResponse", answers.query);
		if (item.kind === "simple") {
			item.results.push(item.result);
			item.result = new Result();
		}
	}

	/**
	 * Gives the cursor's callback the rows of exchange `item`, the head of `#sent`, and then, by
	 * what the callback returned, fetches the next rows or closes the portal. Async, so its errors
	 * cannot reach #frame()'s catch: it fails `item` with them itself.
	 */
	async #resume(item: CursorExchange) {
		try {
			item.awaiting = true;
			const next = await cursor_callback(item.query)(item.result);
			item.awaiting = false;
			item.result = new Result();
			if (this.#closed || item.synced || this.#sent[0] !== item) {
				return;
			}
			if (item.query.aborted) {
				throw item.query.aborted;
			}
			if (next === CLOSE) {
				p.close(this.#out, "P", "");
				this.#sync(item);
			} else {
				p.execute(this.#out, "", item.cursor.rows);
				p.flush(this.#out);
				this.#schedule();
			}
		} catch (error) {
			item.awaiting = false;
			if (this.#closed || item.synced || this.#sent[0] !== item) {
				return;
			}
			this.#fail(item, as_error(error));
		}

		this.#refresh();
	}

	#PortalSuspended() {
		const item = this.#answered("PortalSuspended", answers.cursor);
		if (item.kind === "query" && !is_cursor(item)) {
			throw Errors.generic(
				"UNEXPECTED_MESSAGE",
				"A PortalSuspended came for a query without a cursor",
			);
		}
		if (unnamed_cursor(item)) {
			void this.#resume(item);
		} else {
			item.suspended = true;
		}
	}

	#ErrorResponse(x: Buffer, start: number, end: number) {
		const item = this.#sent[0],
			error = Errors.postgres(p.error(x, start, end)),
			// The class of the SQLSTATE: 53 is insufficient resources (disk full, out of memory), 58
			// a system error (I/O), XX an internal error (corruption): the server's trouble, not the query's
			klass = error.code ? error.code.slice(0, 2) : "";

		if (klass === "53" || klass === "58" || klass === "XX") {
			// At most once per `logged_every_ms` for the whole pool: a full disk fails every write
			const hit = this.#events.trouble.hit(this.#timers.now());
			if (hit !== null) {
				log.connection.error(
					"server reports {what} on connection {id} to {target}" +
						(hit.count > 1
							? " ({suppressed} more such errors on this pool's connections in the last {since} s)"
							: "") +
						": {reason}",
					{
						what:
							klass === "53"
								? "insufficient resources"
								: klass === "58"
									? "a system error"
									: "an internal error",
						id: this.id,
						target: this.#where,
						suppressed: hit.count - 1,
						since: hit.since,
						reason: reason(error),
						error,
					},
				);
			}
		}
		if (!item) {
			this.#connection_error = error;
			return;
		}

		// First, so that the stream's destroy knows that the server has already failed the COPY
		this.#fail(item, error);
		if (item.kind === "query" || item.kind === "simple") {
			const stream = item.stream;
			if (stream) {
				// A turn later: a stream that came in the same read as this error has not reached the
				// caller yet, so an error event now would not have a listener and would crash the
				// process. A writable refuses what is written meanwhile (see #writable()).
				item.stream = null;
				this.#timers.setImmediate(() => stream.destroy(error));
			}
			if (item.final) {
				item.final(error);
				item.final = null;
			}
		}
	}

	/**
	 * Teaches the scheduler how long exchange `x`, the head of `#sent` until its ReadyForQuery, took.
	 * A run that failed, say because it was canceled, may have been cut short, so its time is only a
	 * lower bound: it may raise the statement's estimate, but it doesn't lower or set it, since a
	 * short estimate would let lonely() in pool.ts pipeline the statement's next query that has a
	 * signal.
	 */
	#timed(x: Exchange) {
		const t = this.#timers.now();

		if (x.cost !== undefined && x.query && x.query.cost) {
			const sample = t - this.#head_since,
				c = x.query.cost,
				cut = !!x.error || !!x.own;
			if (c.est === undefined || sample > c.est) {
				if (!cut || c.est !== undefined) {
					c.est = sample;
				}
			} else if (!cut) {
				c.est += (sample - c.est) * 0.1;
			}
			if (this.#events.ontimed) {
				this.#events.ontimed(sample, t);
			}
		}

		this.#head_since = t;
	}

	#unsafe(item: Exchange) {
		log.connection.warn(
			"query on pooled connection {id} to {target} left a transaction block open; rolling it back and rejecting the queries in flight (UNSAFE_TRANSACTION); use sql.begin() or sql.reserve(); sql: {text}",
			{ id: this.id, target: this.#where, text: excerpt(text_of(item)) },
		);
		this.#rolling = true;
		item.own = unsafe_transaction();
		for (const x of this.#sent) {
			if (x.kind !== "local") {
				x.own = unsafe_transaction();
			}
		}
		this.#pending.unshift(InternalExchange());
	}

	#ReadyForQuery(x: Buffer, start: number) {
		this.#status = p.ready_for_query(x, start);
		this.#frames.own(false);
		const item = this.#sent.shift();
		if (item === undefined) {
			throw Errors.generic(
				"UNEXPECTED_MESSAGE",
				"A ReadyForQuery came while nothing was in flight",
			);
		}
		if (this.#options.scheduler) {
			this.#timed(item);
		}
		item.done = true;
		item.open = false;
		if (user(item) && item.trace) {
			this.#traced--;
		}
		if (item.kind === "internal") {
			this.#rolling = false;
		}
		if (
			this.#status !== "I" &&
			!this.#rolling &&
			!item.lease &&
			!this.lease &&
			this.#options.max !== 1
		) {
			this.#unsafe(item);
		}
		if (this.#blocker === item) {
			this.#blocker = null;
		}
		this.#settle(item);
		for (
			let settled = this.#sent[0];
			settled && settled.kind === "local";
			settled = this.#sent[0]
		) {
			this.#sent.shift();
			this.#settle(settled);
		}
		const next = this.#sent[0];
		if (next === undefined) {
			this.#idle_since = this.#timers.now();
		} else {
			this.#headed(next, this.#timers.now());
		}
		if (next && user(next)) {
			next.query.active = true;
			const { cancel: requested } = next;
			if (requested && next.kind !== "local") {
				this.#stop(next).then(() => requested.resolve(), requested.reject);
			}
		}
		this.#release();

		this.#notify_ready();
	}

	/**
	 * Calls `fn`, a handler of the application's, and logs what it throws, so that a handler that
	 * throws does not break the connection.
	 * @param name - the handler's option, such as `onnotify`
	 */
	#guard<A extends unknown[]>(name: string, fn: (...xs: A) => void, ...xs: A) {
		guarded(
			log.connection,
			"{handler} handler threw on connection {id} to {target}",
			{ handler: name, id: this.id, target: this.#where },
			fn,
			...xs,
		);
	}

	#NotificationResponse(x: Buffer, start: number) {
		const { pid, channel, payload } = p.notification(x, start);
		log.connection.trace(
			"received notification on channel {channel} from backend pid {pid} on connection {id} ({bytes} payload bytes)",
			() => ({ channel, pid, id: this.id, bytes: Buffer.byteLength(payload) }),
		);
		if (this.#events.onnotify) {
			this.#guard("onnotify", this.#events.onnotify, channel, payload, pid);
		}
	}

	#NoticeResponse(x: Buffer, start: number, end: number) {
		const notice = p.error(x, start, end),
			channel = channels.notice;
		if (channel && listened(channel)) {
			channel.publish({
				notice,
				connection: this.id,
				host: this.host,
				port: this.port,
				database: this.#options.database,
			});
		}
		if (this.#options.onnotice) {
			this.#guard("onnotice", this.#options.onnotice, notice);
		} else if (this.#options.onnotice !== false) {
			log_notice(notice, "on connection {id} to {target}", { id: this.id, target: this.#where });
		}
	}

	#ParameterStatus(x: Buffer, start: number) {
		const [k, v] = p.parameter_status(x, start);
		this.parameters[k] = v;
		if (this.#events.onparameter) {
			this.#events.onparameter(k, v, this);
		}
	}

	/** Resumes reading the socket, if a COPY stream's back-pressure paused it. */
	#unpause() {
		if (!this.#frames.paused) {
			return;
		}
		this.#frames.resume();
		if (!this.#frames.paused) {
			this.#socket.resume();
		}
	}

	/**
	 * @returns whether the COPY of exchange `item` is still in progress: `item` is the
	 * head of `#sent` (which is empty once the connection has closed), and its
	 * stream is still attached
	 */
	#in_progress(item: CopyExchange) {
		return !!item.stream && this.#sent[0] === item;
	}

	/**
	 * @returns whether destroying the COPY TO stream of exchange `item` should also
	 * cancel the COPY. A cancel request aborts the transaction block that the COPY
	 * runs in, also one begun earlier in the same query, and it can hit a query
	 * written behind the COPY, so only a COPY in progress that is the first
	 * statement of its query, outside a transaction block, with nothing behind it.
	 */
	#cancellable(item: CopyExchange) {
		return (
			this.#in_progress(item) &&
			this.#status === "I" &&
			!item.error &&
			!(item.kind === "simple" && item.results.length) &&
			this.#nothing_behind(item)
		);
	}

	/**
	 * Detaches a destroyed COPY stream from its exchange. If that COPY is still in
	 * progress, the connection then reads the socket again and drops any further
	 * COPY data, instead of waiting for the stream to ask for more.
	 *
	 * @param item the exchange whose COPY the stream belonged to
	 */
	#discard(item: CopyExchange) {
		const reading = this.#in_progress(item);
		item.stream = null;
		if (reading) {
			this.#frames.own(false);
			this.#unpause();
		}
	}

	/**
	 * Ends the COPY FROM or COPY BOTH of exchange `item` before all of its data has
	 * been sent. A COPY FROM ends with CopyFail, which makes the server fail the COPY
	 * with `message`. A COPY BOTH ends with CopyDone, because walsender, the server
	 * of COPY BOTH, takes CopyFail as a FATAL error.
	 */
	#end_copy(item: CopyExchange, message: string) {
		if (item.copy === "both") {
			p.copy_done(this.#out);
		} else {
			p.copy_fail(this.#out, message);
		}
		item.copied = true;
		item.open = false;
		this.#schedule(true);
	}

	#write_data(chunk: Buffer | string, callback: () => void) {
		p.copy_data(this.#out, chunk);
		if (this.#flush()) {
			callback();
		} else {
			this.#drained = callback;
		}
	}

	#writable(item: CopyExchange): Stream.WritableOptions {
		return {
			autoDestroy: true,
			write: (chunk, encoding, callback) => {
				// After the server failed the COPY, data would go out behind it
				if (item.error) {
					callback(item.error);
					return;
				}
				this.#write_data(chunk, callback);
			},
			destroy: (error, callback) => {
				callback(error);
				this.#discard(item);
				if (!item.copied && !this.#closed && !item.error) {
					this.#end_copy(item, (error || "The COPY stream was destroyed") + "");
					this.#refresh();
				}
			},
			final: (callback) => {
				if (item.error) {
					callback(item.error);
					return;
				}
				p.copy_done(this.#out);
				item.copied = true;
				item.open = false;
				item.final = callback;
				this.#schedule(true);
				this.#refresh();
			},
		};
	}

	#CopyInResponse() {
		const item = this.#answered("CopyInResponse", answers.query);
		item.copy = "in";
		// The server holds back a cancel request while it waits for COPY data, so a
		// cancelled COPY FROM ends with CopyFail
		if (item.stopped) {
			return this.#end_copy(item, "canceling statement due to user request");
		}
		item.stream = new Stream.Writable(this.#writable(item));
		item.query.resolve(item.stream);
	}

	#readable(item: CopyExchange) {
		return () => {
			item.wanted = true;
			this.#unpause();
		};
	}

	#CopyOutResponse() {
		const item = this.#answered("CopyOutResponse", answers.query);
		item.copy = "out";
		item.stream = new Stream.Readable({
			read: this.#readable(item),
			destroy: (error, callback) => {
				// Before the discard, so that the hold of the cancel also covers what resuming the
				// socket finishes: the end of this COPY, and the release of the next query
				if (this.#cancellable(item)) {
					this.#stop(item).catch(noop);
				}
				this.#discard(item);
				callback(error);
			},
		});
		item.open = false;
		this.#frames.own(true);
		item.query.resolve(item.stream);
	}

	#CopyBothResponse() {
		const item = this.#answered("CopyBothResponse", answers.query);
		item.copy = "both";
		// The server holds back a cancel request while it waits for COPY data, so a
		// cancelled COPY BOTH ends with CopyDone, which fails nothing
		if (item.stopped) {
			item.error = item.error || Errors.canceled();
			return this.#end_copy(item, "canceling statement due to user request");
		}
		item.stream = new Stream.Duplex({ ...this.#writable(item), read: this.#readable(item) });
		this.#frames.own(true);
		item.query.resolve(item.stream);
	}

	#CopyData(x: Buffer, start: number, end: number) {
		const item = this.#answered("CopyData", answers.query);

		if (!item.stream) {
			return;
		}

		item.wanted = false;
		if (
			!(item.stream as Stream.Readable).push(
				this.#frames.owns(x) ? x.subarray(start + 5, end) : Buffer.from(x.subarray(start + 5, end)),
			) &&
			!item.wanted
		) {
			this.#frames.pause();
			this.#socket.pause();
		}
	}

	#CopyDone() {
		this.#frames.own(false);
		const item = this.#answered("CopyDone", answers.query);
		if (item.stream) {
			(item.stream as Stream.Readable).push(null);
		}
		item.stream = null;
	}

	#frame(type: number, x: Buffer, start: number, end: number) {
		if (this.#traced) {
			this.#first();
		}
		try {
			switch (type) {
				case 68:
					this.#DataRow(x, start);
					break;
				case 100:
					this.#CopyData(x, start, end);
					break;
				case 90:
					this.#ReadyForQuery(x, start);
					break;
				case 67:
					this.#CommandComplete(x, start, end);
					break;
				case 50:
					this.#BindComplete();
					break;
				case 49:
					this.#ParseComplete();
					break;
				case 51:
					// CloseComplete: nothing to do
					break;
				case 116:
					this.#ParameterDescription(x, start);
					break;
				case 84:
					this.#RowDescription(x, start);
					break;
				case 110:
					this.#NoData();
					break;
				case 69:
					this.#ErrorResponse(x, start, end);
					break;
				case 115:
					this.#PortalSuspended();
					break;
				case 73:
					this.#EmptyQueryResponse();
					break;
				case 65:
					this.#NotificationResponse(x, start);
					break;
				case 78:
					this.#NoticeResponse(x, start, end);
					break;
				case 83:
					this.#ParameterStatus(x, start);
					break;
				case 71:
					this.#CopyInResponse();
					break;
				case 72:
					this.#CopyOutResponse();
					break;
				case 87:
					this.#CopyBothResponse();
					break;
				case 99:
					this.#CopyDone();
					break;
				case 86:
					this.#unsupported("FunctionCallResponse");
					break;
				case 118:
					this.#unsupported("NegotiateProtocolVersion");
					break;
			}
		} catch (error) {
			const item = this.#sent[0],
				failure = as_error(error);
			if (item) {
				// Not for what a parser or a transform of the application's threw
				if (failure.code === "UNEXPECTED_MESSAGE") {
					log.connection.error(
						"protocol error on connection {id} to {target}; failing the query in flight: {reason}",
						{ id: this.id, target: this.#where, reason: reason(failure), error: failure },
					);
				}
				this.#fail(item, failure);
			} else {
				this.#abandon(failure);
			}
		}
		if (this.#blocker && !holds(this.#blocker, this.#socket.serial)) {
			this.#blocker = null;
			this.#release();
		}
		if (this.#out.length) {
			this.#schedule();
		}
	}

	send(query: Query) {
		const { statement } = query.wire,
			x = QueryExchange(query, this.lease, statement);

		x.ends =
			statement.ends === undefined
				? (statement.ends = ending.test(statement.text))
				: statement.ends;
		if (this.#options.scheduler) {
			cost(x);
		}
		this.#queue(x);
	}

	/**
	 * Describes a statement: resolves with its parameter types and columns.
	 * @param onwrite - called once the Describe has been written, for the pool's log line
	 */
	describe(statement_text: string, oids: number[], onwrite: (() => void) | null = null) {
		return new Promise<Description>((resolve, reject) => {
			this.#queue(DescribeExchange(this.lease, statement_text, oids, resolve, reject, onwrite));
		});
	}

	simple(query: Query, sql: string) {
		const x = SimpleExchange(query, this.lease, sql);
		x.ends = ending.test(sql);
		if (this.#options.scheduler) {
			cost(x);
		}
		this.#queue(x);
	}

	local(query: Query, error: Error) {
		this.#queue(LocalExchange(query, this.lease, error, null));
	}

	backlog(t: number) {
		let w = 0;
		for (let i = 0; i < this.#sent.length; i++) {
			const e = this.#sent[i].cost || 0;
			if (i === 0) {
				const elapsed = t - this.#head_since;
				w += elapsed < e ? e - elapsed : elapsed;
			} else {
				w += e;
			}
		}

		for (let i = 0; i < this.#pending.length; i++) {
			w += this.#pending[i].cost || 0;
		}

		return w;
	}

	/**
	 * Whether some exchange in `#sent` or `#pending` has a `cost` of at least `ms`: an estimate, made
	 * when its query was sent, of the milliseconds that the whole exchange takes (`unknown` if there
	 * was no estimate yet). The time that an exchange has already run is not subtracted.
	 */
	costly(ms: number) {
		for (const x of this.#sent) {
			if (x.cost !== undefined && x.cost >= ms) {
				return true;
			}
		}

		for (const x of this.#pending) {
			if (x.cost !== undefined && x.cost >= ms) {
				return true;
			}
		}

		return false;
	}

	/**
	 * Cancels `query`, which the pool has placed on this connection.
	 * @returns the promise that Query.cancel() returns
	 */
	cancel(query: Query) {
		// A cursor stops instead of taking its next step, whether or not a cancel request stops the
		// current one: the server may finish that one before the request arrives, and drops a request
		// that arrives while the server waits for a command
		if (query.cursor_fn !== null) {
			query.aborted = Errors.canceled();
		}
		const in_flight = this.#sent[0];
		if (
			this.#running.has(query) ||
			(in_flight && in_flight.kind === "query" && in_flight.query === query && in_flight.awaiting)
		) {
			return Promise.resolve();
		}
		// Called from the query's own debug callback or serializer: it fails as canceled, and whatever
		// was written of it is dropped (see #write() and #described())
		if (this.#writing !== null && this.#writing.query === query) {
			this.#withdrawn = true;
			return Promise.resolve();
		}
		const i = this.#pending.findIndex((x) => x.query === query);

		if (i !== -1) {
			const x = this.#pending[i];
			if (x.kind === "step") {
				// The step stays, to close the cursor's portal: the end of the transaction waits for that
				// (see #unfence())
				x.end = true;
				x.failure = null;
			} else {
				this.#pending.splice(i, 1);
				if (x === this.#fence) {
					this.#fence = null;
				}
			}
			this.#settle_error(x, Errors.canceled());
			this.#release();
			return Promise.resolve();
		}

		const x = this.#sent.find((item): item is UserExchange | LocalExchange => item.query === query);
		// A local exchange wrote nothing, and fails with its own error
		if (!x || x.kind === "local") {
			return Promise.resolve();
		}
		// A cancel request could cancel what was written behind `x`, but the cursor of a named portal
		// still stops at its next step
		if (cursor_of(x) !== null && !this.#nothing_behind(x)) {
			return Promise.resolve();
		}

		if (x !== this.#sent[0]) {
			// Once `x` is the head, this settles as #stop() does, unless the connection closes before
			// then or before #stop() has settled: then it resolves, since `x` fails with the close.
			// Every call gets the same promise. Until then nothing more is written, since the cancel
			// request could hit it.
			if (!x.cancel) {
				if (!this.#nothing_behind(x)) {
					return this.#not_sent(x);
				}
				x.cancel = Promise.withResolvers<void>();
				// Once `x` is the head, #stop() holds the connection too, and its hold reports a failed
				// cancel request, so this one only waits
				this.#hold(x.cancel.promise.catch(() => {}));
			}
			return x.cancel.promise;
		}
		return x.kind !== "step" && x.copy ? this.#cancel_copy(x) : this.#stop(x);
	}

	/**
	 * Logs the exchange at the head of `#sent`, if the server has not finished it (sent no
	 * ReadyForQuery) for `unanswered_ms` since it became the head, and again every
	 * `unanswered_again_ms`; the pool's watchdog calls this. Not a COPY stream or a cursor, which
	 * wait for the application as much as for the server.
	 * @param t - now, by `#timers.now()`
	 */
	unanswered(t: number) {
		const x = this.#sent[0];
		if (
			x === undefined ||
			!user(x) ||
			x.kind === "local" ||
			x.kind === "step" ||
			x.streaming ||
			is_cursor(x) ||
			x.headed === null ||
			t - x.headed < unanswered_ms ||
			(x.reported !== null && t - x.reported < unanswered_again_ms)
		) {
			return;
		}

		x.reported = t;
		log.query.warn(
			"query on connection {id} to {target} running for {secs} s" +
				(this.#sent.length > 1 ? ", {behind} more queued behind it" : "") +
				": {text}",
			{
				id: this.id,
				target: this.#where,
				secs: tenths(t - x.headed),
				behind: this.#sent.length - 1,
				text: excerpt(text_of(x)),
			},
		);
	}

	/**
	 * Closes the connection once nothing is in flight: see #finish_closing().
	 * @param why - why the pool closes it, such as `idle for 30 s`, for the log line of the close
	 */
	close(why?: string) {
		if (!this.#closing) {
			this.#close_reason = why ?? null;
			this.#closing = Promise.withResolvers<void>();
			this.#finish_closing();
		}
		return this.#closing.promise;
	}

	destroy() {
		this.#destroyed = true;
		if (!this.#closing) {
			this.#closing = Promise.withResolvers<void>();
			this.#closing.resolve();
		}
		this.#socket.destroy();
	}
}
