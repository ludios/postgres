import fs from "fs";
import crypto from "crypto";
import { pipeline } from "stream/promises";
import { expect, test, vi } from "vitest";
import net from "net";
import {
	postgres,
	sql,
	options,
	thrown,
	delay,
	defer,
	terminate,
	until_sleeping,
	pg_port,
	proxy_to_server,
	is_cancel_request,
} from "./setup.ts";
import { log_lines, log_records } from "./helpers.ts";

test("Result is array", async () => {
	expect(Array.isArray(await sql`select 1`)).toBe(true);
});

test("Result has count", async () => {
	expect((await sql`select 1`).count).toBe(1);
});

test("Result has command", async () => {
	expect((await sql`select 1`).command).toBe("SELECT");
});

test("Create table", async () => {
	expect((await sql`create table test(int int)`).command).toBe("CREATE TABLE");
});

test("Drop table", async () => {
	await sql`create table test(int int)`;
	expect((await sql`drop table test`).command).toBe("DROP TABLE");
});

test("Big result", async () => {
	expect((await sql`select * from generate_series(1, 100000)`).count).toBe(100000);
});

test("Result has columns spec", async () => {
	expect((await sql`select 1 as x`).columns[0].name).toBe("x");
});

test("Result as arrays", async () => {
	const sql = postgres({
		...options,
		transform: {
			row: (x) => Object.values(x),
		},
	});

	expect((await sql`select 1 as a, 2 as b`)[0]).toEqual([1, 2]);
});

test("Raw method returns rows as arrays", async () => {
	const [x] = await sql`select 1`.raw();
	expect(Array.isArray(x)).toBe(true);
});

test("Array returns rows as arrays of columns", async () => {
	expect((await sql`select 1`.values())[0][0]).toBe(1);
});

test("Execute", async () => {
	const result = await new Promise((resolve) => {
		const sql = postgres({ ...options, fetch_types: false, debug: (id, query) => resolve(query) });
		void sql`select 1`.execute();
	});

	expect(result).toBe("select 1");
});

test("Cancel running query", async () => {
	const query = sql`select pg_sleep(2)`;
	setTimeout(() => query.cancel(), 500);
	const error = await query.catch((x) => x);
	expect(error.code).toBe("57014");
});

test("Cancel piped query", async () => {
	await sql`select 1`;
	const last = sql`select pg_sleep(1)`.execute();
	const query = sql`select pg_sleep(2) as dig`;
	setTimeout(() => query.cancel(), 500);
	const error = await query.catch((x) => x);
	await last;
	expect(error.code).toBe("57014");
});

test("Cancel queued query", async () => {
	const query = sql`select pg_sleep(2) as nej`;
	const transaction = sql.begin((tx) => {
		void query.cancel();
		return tx`select pg_sleep(0.5) as hej, 'hejsa'`;
	});
	const error = await query.catch((x) => x);
	await transaction;
	expect(error.code).toBe("57014");
});

test("Result becomes array", async () => {
	expect(Object.getPrototypeOf((await sql`select 1`).slice())).toBe(Array.prototype);
});

test("Include table oid and column number in column details", async () => {
	await sql`create table tester (name text, age int)`;
	await using _drop = defer(() => sql`drop table tester`);
	const r = await sql`select name, age from tester where name like $1 and age > $2`.describe();
	const [{ oid }] = await sql`select oid from pg_class where relname = 'tester'`;

	expect(r.columns.map((c) => [c.table, c.number])).toEqual([
		[oid, 1],
		[oid, 2],
	]);
});

test("A large object's close() rejects after a failed operation aborted its transaction", async () => {
	await using sql = postgres({ ...options, max: 1 });
	const lo = await sql.largeObject();
	const failed = await lo.seek(0, 99).catch((e) => e.code);
	const closed = await lo.close().catch((e) => e.code);
	// close() rejects with the error that aborted the transaction, which every later query of the
	// transaction gets
	expect([failed, closed]).toEqual(["22023", "22023"]);
	// The pool has its only connection back: the transaction rolled back and the lease ended
	expect((await sql`select 1 as x`)[0].x).toBe(1);
});

test("Large object", async () => {
	const file = new URL(import.meta.url);
	const md5 = crypto.createHash("md5").update(fs.readFileSync(file)).digest("hex");

	const lo = await sql.largeObject();
	await using _close = defer(() => lo.close());
	await pipeline(fs.createReadStream(file), await lo.writable());
	await lo.seek(0);

	const out = crypto.createHash("md5");
	await new Promise((r) =>
		lo.readable().then((stream) => stream.on("data", (chunk) => out.update(chunk)).on("end", r)),
	);

	expect(out.digest("hex")).toBe(md5);
});

test("Large object tell, size, truncate, and ranges for readable and writable", async () => {
	const lo = await sql.largeObject(),
		read = async (o?: { start?: number; end?: number; highWaterMark?: number }) => {
			let s = "";
			for await (const x of await lo.readable(o)) {
				s += x;
			}
			return s;
		};
	await using _close = defer(() => lo.close());
	await lo.write(Buffer.from("0123456789"));
	const [tell] = (await lo.tell()) as any,
		[size] = await lo.size();
	await lo.seek(0);
	const range = await read({ start: 2, end: 6 }),
		rest = await read({ highWaterMark: 4 }),
		writable = await lo.writable({ start: 3 });
	await new Promise<void>((r) => writable.end("abc", () => r()));
	await lo.seek(0);
	const all = await read();
	await lo.truncate(4);
	const [truncated] = await lo.size();
	expect([tell.lo_tell64, size.position, size.size, range, rest, all, truncated.size]).toEqual([
		"10",
		"10",
		"10",
		"2345",
		"6789",
		"012abc6789",
		"4",
	]);
});

test("Multiple statements give one result each", async () => {
	await sql`create table test (x int)`;
	const xs = await sql.unsafe("update test set x = 1; delete from test; select 1 as a");
	expect(xs.map((x) => x.command)).toEqual(["UPDATE", "DELETE", "SELECT"]);
});

test("Error mid-result does not offset rows of next query", async () => {
	await using sql = postgres({ ...options, max: 1 });
	await sql`select 1 / (g - 3) from generate_series(1, 5) g`.catch((x) => x);
	const result = await sql`select 1 as x`;
	expect(result.length).toBe(1);
});

test("Result is not sparse after a query errors mid row-stream", async () => {
	await using sql = postgres({ ...options, max: 1 });
	await sql`select n, 1 / (3 - n) as boom from generate_series(1, 5) n`.catch(() => {});
	const result = await sql`select x from generate_series(1, 3) x`;
	expect(result.map((r) => r.x)).toEqual([1, 2, 3]);
});

test("Undefined value in a pipelined query rejects only that query", async () => {
	await using sql = postgres(options);
	await sql`select 1`;
	const results = await Promise.all(
		[
			sql`select pg_sleep(0.1), 1 as x`,
			sql`select ${undefined as any} as x`,
			sql`select 3 as x`,
		].map((x) =>
			x.then(
				([row]) => row.x,
				(e) => e.code,
			),
		),
	);
	const after = (await sql`select 4 as x`)[0].x;
	expect([...results, after]).toEqual([1, "UNDEFINED_VALUE", 3, 4]);
});

test("Undefined value in a pipelined cursor rejects only that query", async () => {
	await using sql = postgres(options);
	await sql`select 1`;
	const results = await Promise.all(
		[
			sql`select pg_sleep(0.1), 1 as x`,
			sql`select ${undefined as any} as x`.cursor(() => {}),
			sql`select 3 as x`,
		].map((x) =>
			x.then(
				(result) => (result.length ? result[0].x : result.command),
				(e) => e.code,
			),
		),
	);
	const after = (await sql`select 4 as x`)[0].x;
	expect([...results, after]).toEqual([1, "UNDEFINED_VALUE", 3, 4]);
});

test("Too many parameters in a pipelined query rejects only that query", async () => {
	await using sql = postgres(options);
	await sql`select 1`;
	const results = await Promise.all(
		[
			sql`select pg_sleep(0.1), 1 as x`,
			sql.unsafe("select 2 as x", [...Array(65535).keys()]),
			sql`select 3 as x`,
			sql`select 4 as x`,
		].map((x) =>
			x.then(
				(rows) => rows[0].x,
				(e) => e.code,
			),
		),
	);
	const after = (await sql`select 5 as x`)[0].x;
	expect([...results, after]).toEqual([1, "MAX_PARAMETERS_EXCEEDED", 3, 4, 5]);
});

test("Parameter failing to serialize in a pipelined cursor rejects only that query", async () => {
	await using sql = postgres(options);
	// Untyped, so that it fails to serialize once the server has described the parameter; the
	// types of a parameter leave out an object whose toJSON() throws
	const unserializable = {
		toJSON() {
			throw new Error("unserializable");
		},
	} as unknown as string;
	await sql`select 1`;
	const results = await Promise.all(
		[
			sql`select pg_sleep(0.1), 1 as x`,
			sql`select ${unserializable}::text as x`.cursor(() => {}),
			sql`select 3 as x`,
		].map((x) =>
			x.then(
				(result) => (result.length ? result[0].x : result.command),
				(e) => e.name,
			),
		),
	);
	const after = (await sql`select 4 as x`)[0].x;
	expect([...results, after]).toEqual([1, "Error", 3, 4]);
});

test("A query pipelined between others doesn't get a cancel request, which could cancel the next query", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null });
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		head = sql`select pg_sleep(0.2)`.execute(),
		fast = sql`select 1 as x`.execute(),
		next = sql`select pg_sleep(0.2), 2 as x`.execute();
	await until_sleeping(pid);
	// Sent once `fast` is the head, a cancel request would come long after the server finished it
	const cancelled = fast.cancel().catch((e) => e.code);
	await head;
	expect([await cancelled, (await fast)[0].x, (await next)[0].x]).toEqual([
		"CANCEL_NOT_SENT",
		1,
		2,
	]);
});

test("A query with another sent behind it doesn't get a cancel request, which could cancel that one", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null });
	await sql`select 1`;
	const fast = sql`select 1 as x`.execute(),
		next = sql`select pg_sleep(0.2), 2 as x`.execute();
	// Let the queries go out, then block, so that the server finishes `fast` while its reply stays
	// unread
	await new Promise((resolve) => process.nextTick(resolve));
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
	const cancelled = fast.cancel().catch((e) => e.code);
	expect([await cancelled, (await fast)[0].x, (await next)[0].x]).toEqual([
		"CANCEL_NOT_SENT",
		1,
		2,
	]);
});

test("A cancel made while a query is being written doesn't send a request that could cancel that query", async () => {
	const cancels: Promise<unknown>[] = [];
	let cancel_fast: (() => Promise<unknown>) | null = null;
	await using sql = postgres({
		...options,
		max: 1,
		idle_timeout: null,
		// Called as `next` is written, behind `fast`
		debug: (_connection, text) => {
			if (cancel_fast !== null && text.includes("2 as x")) {
				cancels.push(cancel_fast().catch((e) => e.code));
			}
		},
	});
	await sql`select 1`;
	const fast = sql`select 1 as x`.execute(),
		next = sql`select pg_sleep(0.2), 2 as x`.execute();
	cancel_fast = () => fast.cancel();
	const [[{ x }], [{ x: y }]] = await Promise.all([fast, next]);
	expect([x, y, await Promise.all(cancels)]).toEqual([1, 2, ["CANCEL_NOT_SENT"]]);
});

test("Cancel returns a promise", async () => {
	const query = sql`select pg_sleep(1)`.execute();
	const cancelled = query.cancel();
	const error = await query.catch((x) => x);
	expect([cancelled instanceof Promise, error.code]).toEqual([true, "57014"]);
});

test("A debug callback that cancels a waiting query doesn't swap the answers of the queries around it", async () => {
	let cancel_b: (() => Promise<unknown>) | null = null;
	await using sql = postgres({
		...options,
		max: 1,
		idle_timeout: null,
		// Called once `a` is in the write buffer, as the connection writes the queries that waited
		debug: (_connection, text) => {
			if (cancel_b !== null && text.includes("'a'")) {
				void cancel_b();
			}
		},
	});
	await using reserved = await sql.reserve();
	const [{ pid }] = await reserved`select pg_backend_pid() as pid`,
		sleeping = reserved`select pg_sleep(1)`.execute();
	sleeping.catch(() => {});
	await until_sleeping(pid);
	// Until the server has handled the cancel request, the reserved connection's queries wait
	const cancelled = sleeping.cancel(),
		a = reserved`select 'a' as x`.execute(),
		b = reserved`select 'b' as x`.execute(),
		c = reserved`select 'c' as x`.execute();
	b.catch(() => {});
	cancel_b = () => b.cancel();
	await cancelled;
	const [[{ x }], [{ x: z }]] = await Promise.all([a, c]);
	expect([x, z, await b.catch((e) => e.code)]).toEqual(["a", "c", "57014"]);
});

test("A debug callback that releases a reserved connection doesn't swap the answers of its query and the next", async () => {
	let release_reserved: (() => void) | null = null;
	await using sql = postgres({
		...options,
		max: 1,
		idle_timeout: null,
		// Called once the reserved query is in the write buffer
		debug: (_connection, text) => {
			if (release_reserved !== null && text.includes("11 as x")) {
				const release = release_reserved;
				release_reserved = null;
				release();
			}
		},
	});
	const reserved = await sql.reserve(),
		// Waits for the pool's only connection, which the release gives it
		waiting = sql`select 22 as x`.execute();
	release_reserved = () => reserved.release();
	const [[{ x }], [{ x: y }]] = await Promise.all([reserved`select 11 as x`, waiting]);
	expect([x, y]).toEqual([11, 22]);
});

/**
 * Makes a pool of one connection whose debug callback cancels the query whose text includes `mark`,
 * as the query is written, and then runs `f` on the pool.
 * @param mark - text of the query that the debug callback cancels
 * @param f - makes the query, and gives `cancel_self()` a function that cancels it
 * @param throws - whether the debug callback then throws
 * @returns what `f` returns
 */
async function canceling_itself<T>(
	mark: string,
	f: (sql: ReturnType<typeof postgres>, cancel_self: (cancel: () => unknown) => void) => Promise<T>,
	throws = false,
) {
	let cancel: (() => unknown) | null = null;
	await using sql = postgres({
		...options,
		max: 1,
		idle_timeout: null,
		debug: (_connection, text) => {
			if (cancel !== null && text.includes(mark)) {
				const cancel_query = cancel;
				cancel = null;
				cancel_query();
				if (throws) {
					throw new Error("callback failure");
				}
			}
		},
	});
	return await f(sql, (x) => {
		cancel = x;
	});
}

test("A query canceled by its own debug callback fails with 57014 without being sent", async () => {
	const started = performance.now(),
		[code, x] = await canceling_itself("pg_sleep", async (sql, cancel_self) => {
			const query = sql`select pg_sleep(3), 1 as x`.execute();
			cancel_self(() => query.cancel());
			return [await query.catch((e) => e.code), (await sql`select 2 as x`)[0].x];
		});
	expect([code, performance.now() - started < 1000, x]).toEqual(["57014", true, 2]);
});

test("A query with a parameter canceled by its own debug callback, once described, doesn't run", async () => {
	const outcome = await canceling_itself("insert into withdrawn", async (sql, cancel_self) => {
		await sql`create temp table withdrawn (x int)`;
		// The server infers the parameter's type, so the debug callback runs once it has described it
		const query = sql`insert into withdrawn values (${1})`.execute();
		cancel_self(() => query.cancel());
		const code = await query.catch((e) => e.code),
			[{ count }] = await sql`select count(*)::int as count from withdrawn`;
		return [code, count];
	});
	expect(outcome).toEqual(["57014", 0]);
});

test("A query canceled by its own debug callback that then throws fails with 57014", async () => {
	const code = await canceling_itself(
		"thrown",
		async (sql, cancel_self) => {
			const query = sql`select 1 as thrown`.execute();
			cancel_self(() => query.cancel());
			return await query.catch((e) => e.code);
		},
		true,
	);
	expect(code).toBe("57014");
});

test("A query canceled by its own debug callback on a reserved connection keeps its transaction", async () => {
	const outcome = await canceling_itself("kept", async (sql, cancel_self) => {
		await using reserved = await sql.reserve();
		await reserved`begin`;
		const query = reserved`select 1 as kept`.execute();
		cancel_self(() => query.cancel());
		const code = await query.catch((e) => e.code),
			[{ x }] = await reserved`select 2 as x`;
		await reserved`rollback`;
		return [code, x];
	});
	expect(outcome).toEqual(["57014", 2]);
});

test("A query with a parameter canceled by its own debug callback, once described, keeps its transaction", async () => {
	const outcome = await canceling_itself("kept_inferred", async (sql, cancel_self) => {
		await using reserved = await sql.reserve();
		await reserved`begin`;
		// The server infers the parameter's type, so the debug callback runs once it has described it
		const query = reserved`select ${1}::int as kept_inferred`.execute();
		cancel_self(() => query.cancel());
		const code = await query.catch((e) => e.code),
			[{ x }] = await reserved`select 2 as x`;
		await reserved`rollback`;
		return [code, x];
	});
	expect(outcome).toEqual(["57014", 2]);
});

test("A reserved connection that a debug callback releases as it cancels its query goes back to the pool", async () => {
	const outcome = await canceling_itself("given_back", async (sql, cancel_self) => {
		const reserved = await sql.reserve(),
			query = reserved`select 1 as given_back`.execute();
		cancel_self(() => {
			void query.cancel();
			reserved.release();
		});
		const code = await query.catch((e) => e.code),
			after = await Promise.race([
				sql`select 2 as x`.then((x) => x[0].x),
				delay(3000).then(() => "pending"),
			]);
		return [code, after];
	});
	expect(outcome).toEqual(["57014", 2]);
});

test("A query whose socket closes while its debug callback runs fails instead of waiting forever", async () => {
	let raw: net.Socket | null = null;
	await using sql = postgres({
		...options,
		max: 1,
		idle_timeout: null,
		socket: () => (raw = net.connect(pg_port, "localhost")),
		debug: (_connection, text) => {
			if (raw !== null && text.includes("doomed")) {
				raw.emit("error", new Error("doomed"));
			}
		},
	});
	await sql`select 1`;
	const outcome = await Promise.race([
		sql`select 1 as doomed`.then(
			() => "resolved",
			() => "rejected",
		),
		delay(3000).then(() => "pending"),
	]);
	expect(outcome).toBe("rejected");
});

test("A query given .signal() runs alone, so that its signal can cancel it while other queries wait", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null });
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		controller = new AbortController(),
		before = sql`select pg_sleep(0.1), 1 as x`.execute(),
		sleeping = sql`select pg_sleep(5)`.signal(controller.signal).execute(),
		after = sql`select 2 as x`.execute();
	await before;
	await until_sleeping(pid);
	controller.abort();
	expect([await sleeping.catch((e) => e.code), (await after)[0].x]).toEqual(["57014", 2]);
});

test("A query given .signal() waits for what is in flight on its connection, so that an abort meanwhile keeps it from running", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null });
	await using reserved = await sql.reserve();
	await reserved`create temp table signaled (x int)`;
	const controller = new AbortController(),
		sleeping = reserved`select pg_sleep(0.3)`.execute(),
		inserting = reserved`insert into signaled values (1)`.signal(controller.signal).execute();
	await delay(50);
	controller.abort();
	const code = await inserting.catch((e) => e.code);
	await sleeping;
	const [{ count }] = await reserved`select count(*)::int as count from signaled`;
	expect([code, count]).toEqual(["57014", 0]);
});

test("A query given .signal() waits in the pool's queue for a connection with nothing in flight, where queue_timeout applies", async () => {
	await using sql = postgres({ ...options, max: 2, idle_timeout: null, queue_timeout: 1 });
	// Opens both connections
	await Promise.all([sql`select pg_sleep(0.05)`, sql`select pg_sleep(0.05)`]);
	const busy = [sql`select pg_sleep(2)`.execute(), sql`select pg_sleep(2)`.execute()];
	await delay(50);
	const code = await sql`select 1 as signaled`.signal(new AbortController().signal).then(
		() => "ran",
		(e) => e.code,
	);
	expect(code).toBe("QUEUE_TIMEOUT");
	await Promise.all(busy);
});

test("A query given .signal() gets a connection while the queries behind it keep coming", async () => {
	await using sql = postgres({ ...options, max: 2, idle_timeout: null });
	await Promise.all([sql`select pg_sleep(0.05)`, sql`select pg_sleep(0.05)`]);
	const busy = [sql`select pg_sleep(0.2)`.execute(), sql`select pg_sleep(0.2)`.execute()];
	await delay(20);
	let ran: number | null = null;
	const started = performance.now(),
		signaled = sql`select 1 as starving`.signal(new AbortController().signal).then(() => {
			ran = performance.now() - started;
		}),
		// Enough work to keep both connections busy for 3 s, if it could be pipelined on both
		stream: Promise<unknown>[] = [];
	for (let i = 0; i < 60; i++) {
		if (ran !== null) {
			break;
		}
		stream.push(sql`select pg_sleep(0.1)`.execute());
		await delay(25);
	}
	await signaled;
	await Promise.all([...busy, ...stream]);
	expect(ran).toBeLessThan(1000);
}, 20_000);

test("A query given .signal() runs on the first connection that has nothing in flight", async () => {
	await using sql = postgres({ ...options, max: 2, scheduler: false, idle_timeout: null });
	await Promise.all([sql`select pg_sleep(0.05)`, sql`select pg_sleep(0.05)`]);
	const long = sql`select pg_sleep(2)`.execute();
	await delay(20);
	const short = sql`select pg_sleep(0.1)`.execute();
	await delay(20);
	// Each connection has one query in flight; the second's ends first
	const started = performance.now();
	await sql`select 1 as first_free`.signal(new AbortController().signal);
	const ms = performance.now() - started;
	await Promise.all([long, short]);
	expect(ms).toBeLessThan(1000);
});

test("A canceled run doesn't teach the scheduler that its statement is quick", async () => {
	await using sql = postgres({ ...options, max: 2 });
	// So that the query is sent at once, and canceled while it runs
	await sql`select 1`;
	const query = sql`select pg_sleep(5) as canceled`.signal(AbortSignal.timeout(100));
	const code = await query.catch((e) => e.code);
	// `cost` is internal: the scheduler's estimate of the statement
	expect([code, (query as any).cost.est]).toEqual(["57014", undefined]);
});

test("A run that fails after longer than its statement's estimate raises the estimate", async () => {
	await using sql = postgres({ ...options, max: 2 });
	const sleep = (s: number) => sql`select pg_sleep(${s}::float8) as raised`;
	await sleep(0);
	const quick = sleep(0);
	await quick;
	const before = (quick as any).cost.est,
		code = await sleep(0.3)
			.signal(AbortSignal.timeout(150))
			.catch((e) => e.code);
	expect([before < 100, code, (quick as any).cost.est >= 100]).toEqual([true, "57014", true]);
});

test("A signal given to a query that waits for a connection makes it run alone", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null });
	const reserved = await sql.reserve(),
		[{ pid }] = await reserved`select pg_backend_pid() as pid`,
		controller = new AbortController(),
		sleeping = sql`select pg_sleep(5)`.execute(),
		after = sql`select 2 as x`.execute();
	// Both wait in the pool's queue until the release
	await delay(20);
	void sleeping.signal(controller.signal);
	reserved.release();
	await until_sleeping(pid);
	controller.abort();
	expect([await sleeping.catch((e) => e.code), (await after)[0].x]).toEqual(["57014", 2]);
});

test("A signal given to a query that waits for a connection keeps it waiting for one with nothing in flight", async () => {
	await using sql = postgres({ ...options, max: 1, max_pipeline: 2, idle_timeout: null });
	await sql`select 1`;
	// Once `short` has ended, the connection has room for a query behind `long`
	const short = sql`select pg_sleep(0.05)`.execute(),
		long = sql`select pg_sleep(0.5)`.execute(),
		// The connection has max_pipeline queries in flight, so this waits in the pool's queue
		waiting = sql`select 1 as late`.execute();
	await delay(10);
	void waiting.signal(new AbortController().signal);
	await short;
	await delay(50);
	// `connection` is internal: the connection that the pool gave the query, if it gave it one
	const placed = !!(waiting as any).connection;
	await long;
	await waiting;
	expect(placed).toBe(false);
});

test("A query given .signal() in a transaction runs alone, so that its signal can cancel it", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null });
	const started = performance.now(),
		code = await sql
			.begin(async (tx) => {
				const sleeping = tx`select pg_sleep(5)`.signal(AbortSignal.timeout(300)).execute(),
					after = tx`select 1`.execute();
				after.catch(() => {});
				await sleeping;
			})
			.catch((e) => e.code);
	expect([code, performance.now() - started < 2000]).toEqual(["57014", true]);
});

test("A query given .signal() is pipelined if the scheduler measured its statement as quick", async () => {
	await using sql = postgres({ ...options, max: 2 });
	// The estimate starts at the first run's time, which may be long on a busy machine
	for (let i = 0; i < 50; i++) {
		const warm = sql`select 1 as quick`;
		await warm;
		if ((warm as any).cost.est < 100) {
			break;
		}
	}
	const signal = new AbortController().signal,
		quick = sql`select 1 as quick`.signal(signal),
		unknown = sql`select 1 as unknown`.signal(signal),
		simple = sql`select 1 as simple`.simple().signal(signal),
		plain = sql`select 1 as plain`;
	await Promise.all([quick, unknown, simple, plain]);
	// `alone` is internal: whether the query had its connection to itself
	expect([quick, unknown, simple, plain].map((q) => (q as any).alone)).toEqual([
		false,
		true,
		true,
		false,
	]);
});

test("A query behind a waiting job that times out is placed at once, if a connection can take it", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null, queue_timeout: 0.15 });
	const busy = sql`select pg_sleep(0.5)`.execute();
	await delay(20);
	// Waits for a connection that has nothing in flight
	const reserving = sql.reserve().then(
		(reserved) => reserved.release(),
		(e) => e.code,
	);
	await delay(50);
	const query = sql`select 1 as x`.then(
		(x) => x[0].x,
		(e) => e.code,
	);
	expect([await reserving, await query]).toEqual(["QUEUE_TIMEOUT", 1]);
	await busy;
});

test("A query behind a waiting job that is canceled is placed at once, if a connection can take it", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null, queue_timeout: 0.15 });
	const busy = sql`select pg_sleep(0.5)`.execute(),
		cursor = sql`select 1 as c`;
	await delay(20);
	// A cursor waits for a connection that has nothing in flight
	const read = cursor
		.cursor(() => {})
		.then(
			() => "read",
			(e) => e.code,
		);
	await delay(50);
	const query = sql`select 1 as x`.then(
		(x) => x[0].x,
		(e) => e.code,
	);
	await delay(20);
	void cursor.cancel();
	expect([await read, await query]).toEqual(["57014", 1]);
	await busy;
});

test("A cancel that reaches the server after its query has finished does not cancel the next query", async () => {
	// Without an idle timeout, the next query has to run on the same connection
	await using sql = postgres({ ...options, max: 1, idle_timeout: null });
	const [{ pid }] = await sql`select pg_backend_pid() as pid`;
	const fast = sql`select 1`.execute();
	fast.catch(() => {});
	// Let the query go out, then block, so that the server finishes it while its reply stays unread
	await new Promise((resolve) => process.nextTick(resolve));
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
	const cancelled = fast.cancel(),
		[{ x, after }] = await sql`select pg_sleep(0.3), 1 as x, pg_backend_pid() as after`;
	await cancelled;
	expect([x, after]).toEqual([1, pid]);
});

test("A cancel of a query pipelined behind another does not cancel a query sent after it", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null });
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		head = sql`select pg_sleep(0.2)`.execute(),
		fast = sql`select 1`.execute();
	fast.catch(() => {});
	await until_sleeping(pid);
	// `fast` finishes long before its cancel request, sent once it is the head, arrives
	const cancelled = fast.cancel(),
		[{ x }] = await sql`select pg_sleep(0.3), 1 as x`;
	await Promise.all([cancelled, head]);
	expect(x).toBe(1);
});

test("A cancel request that times out closes its connection, so that it can't cancel a later query", async () => {
	let sockets = 0;
	await using sql = postgres({
		...options,
		max: 1,
		idle_timeout: null,
		connect_timeout: 1,
		// The second socket is the cancel request's, which never connects
		socket: () => (++sockets === 2 ? new Promise(() => {}) : net.connect(pg_port, "localhost")),
	});
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		sleeping = sql`select pg_sleep(0.1)`.execute();
	await until_sleeping(pid);
	const cancelled = sleeping.cancel().then(
		() => "resolved",
		(error) => error.code,
	);
	await sleeping;
	const [{ other }] = await sql`select pg_backend_pid() as other`,
		outcome = await Promise.race([cancelled, delay(3000).then(() => "pending")]);
	expect([outcome, other === pid, sockets]).toEqual(["CONNECT_TIMEOUT", false, 3]);
});

test("A cancel request whose connection fails rejects with the connection's error", async () => {
	let sockets = 0;
	await using sql = postgres({
		...options,
		max: 1,
		// The second socket, the cancel request's, goes to a port where nothing listens
		socket: () => net.connect(++sockets === 2 ? 33333 : pg_port, "localhost"),
	});
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		sleeping = sql`select pg_sleep(0.2)`.execute();
	await until_sleeping(pid);
	expect(await sleeping.cancel().catch((e) => e.code)).toBe("ECONNREFUSED");
	await sleeping;
});

test("A failed cancel request for a query queued behind another is reported once", async () => {
	const records = await log_records();
	let sockets = 0;
	await using sql = postgres({
		...options,
		max: 1,
		// The second socket, the cancel request's, goes to a port where nothing listens
		socket: () => net.connect(++sockets === 2 ? 33333 : pg_port, "localhost"),
	});
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		first = sql`select pg_sleep(0.2)`.execute(),
		second = sql`select 1`.execute();
	await until_sleeping(pid);
	const cancelled = second.cancel().catch((e) => e.code);
	await first;
	expect(await cancelled).toBe("ECONNREFUSED");
	expect(log_lines(records, "connection").filter((x) => x.includes("cancel request"))).toEqual([
		expect.stringMatching(/^warning cancel request for connection \d+ to \S+ failed;/),
	]);
});

test("idle_timeout closes a connection that a cancel request holds for good", async () => {
	// The proxy never passes on the server's close of the cancel request's connection, and without
	// connect_timeout nothing else ends the request, so that only idle_timeout can end the hold
	await using proxy = await proxy_to_server({
		server_closed: is_cancel_request,
	});
	const closed: number[] = [];
	await using sql = postgres({
		...options,
		host: proxy.host,
		port: proxy.port,
		max: 1,
		idle_timeout: 0.2,
		connect_timeout: null,
		onclose: (id) => closed.push(id),
	});
	const [{ pid }] = await sql`select pg_backend_pid() as pid`;
	const query = sql`select pg_sleep(10)`.execute(),
		failed = query.catch((x) => x.code);
	await until_sleeping(pid);
	// The idle timer that the first query's end started runs out while this query runs, so that
	// only a timer started during the hold can close the connection
	await delay(300);
	void query.cancel();
	expect(await failed).toBe("57014");
	await vi.waitUntil(() => closed.length === 1, { timeout: 3000 });
	expect(sql.stats.connections).toBe(0);
});

test("A cancel of a pipelined query holds its connection for as long as the query ahead of it runs", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null, connect_timeout: 1 });
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		first = sql`select pg_sleep(1.5)`.execute(),
		second = sql`select 1`.execute();
	second.catch(() => {});
	await until_sleeping(pid);
	const cancelled = second.cancel();
	// Sent after connect_timeout, while the first query still runs; written before the cancel
	// request, it would get it
	await delay(1200);
	const third = sql`select pg_sleep(0.3)`.execute();
	await Promise.all([first, cancelled]);
	await expect(third).resolves.toBeDefined();
});

test("Canceling a pipelined query whose parameters failed to serialize does not hold its connection", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null, connect_timeout: null });
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		circular: any = {};
	circular.self = circular;
	const sleeping = sql`select pg_sleep(0.1)`.execute(),
		failed = sql`select ${sql.json(circular)} as x`.execute();
	failed.catch(() => {});
	await until_sleeping(pid);
	const cancelled = failed.cancel();
	await sleeping;
	await expect(failed).rejects.toThrow(TypeError);
	const settled = await Promise.race([
		Promise.all([cancelled, sql`select 1 as x`]).then(([, [{ x }]]) => x),
		delay(3000).then(() => "pending"),
	]);
	expect(settled).toBe(1);
});

test("sql.close() resolves when a query that waited behind a cancel request fails to serialize", async () => {
	await using sql = postgres({ ...options, max: 1, idle_timeout: null, connect_timeout: null });
	const reserved = await sql.reserve(),
		fast = reserved`select 1`.execute();
	fast.catch(() => {});
	// Let the query go out, then block, so that its ReadyForQuery comes before the cancel request
	// ends
	await new Promise((resolve) => process.nextTick(resolve));
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
	const cancelled = fast.cancel(),
		failed = reserved`select ${sql.json({ x: 1n })} as x`.execute();
	failed.catch(() => {});
	// Let the lease place the query, which waits behind the cancel request. Once the lease is
	// released, the query fails as one without a lease does, and is never sent.
	await new Promise((resolve) => process.nextTick(resolve));
	reserved.release();
	const closed = await Promise.race([
		sql.close().then(() => "closed"),
		delay(3000).then(() => "pending"),
	]);
	await cancelled;
	await expect(failed).rejects.toThrow(TypeError);
	expect(closed).toBe("closed");
});

test("Every cancel() of a query pipelined behind another settles when the connection closes", async () => {
	await using sql = postgres({ ...options, max: 1 });
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		first = sql`select pg_sleep(10)`.execute(),
		second = sql`select 1`.execute();
	first.catch(() => {});
	second.catch(() => {});
	await until_sleeping(pid);
	const cancels = [second.cancel(), second.cancel()];
	await terminate(pid);
	const settled = await Promise.race([
		Promise.allSettled(cancels).then(() => "settled"),
		delay(3000).then(() => "pending"),
	]);
	expect(settled).toBe("settled");
});

test("result.statement and query.statement have the documented name, string, types and columns", async () => {
	const q = sql`select ${1}::int as a`;
	const r = await q;
	const s = await sql.unsafe("select 1 as b");
	expect([
		r.statement.string,
		r.statement.types,
		r.statement.columns.map((x) => x.name),
		(q as any).statement.string === r.statement.string,
		s.statement.name,
		s.statement.string,
		s.statement.columns.map((x) => x.name),
	]).toEqual(["select $1::int as a", [23], ["a"], true, "", "select 1 as b", ["b"]]);
});

test("Each result of a query with several statements has its own columns in its statement", async () => {
	const [a, b, c] = await sql.unsafe("select 1 as a; select 2 as b; set application_name = 'x'");
	expect([a, b, c].map((r) => r.statement.columns.map((x: { name: string }) => x.name))).toEqual([
		["a"],
		["b"],
		[],
	]);
});

test("debug gets the values as sent and the parameter types, also on first use", async () => {
	const calls: unknown[] = [];
	await using sql = postgres({
		...options,
		max: 1,
		debug: (id, query, values, types) => calls.push([values, types]),
	});
	await sql`select ${1}::int as x`;
	await sql`select ${1}::int as x`;
	expect(calls.slice(-2)).toEqual([
		[["1"], [23]],
		[["1"], [23]],
	]);
});

test("Inspecting a query with debug shows why it can not be built", async () => {
	const util = await import("util");
	await using sql = postgres({ ...options, debug: true });
	expect(util.inspect(sql`select ${undefined as any}`)).toBe(
		"Query { UNDEFINED_VALUE: Undefined values are not allowed }",
	);
});

test(".stream() says it is now .forEach()", async () => {
	expect(thrown(() => (sql`select 1` as any).stream()).message).toBe(
		".stream has been renamed to .forEach",
	);
});

test(".finally() runs the query", async () => {
	let ran = false;
	const [x] = await sql`select 1 as x`.finally(() => (ran = true));
	expect([x.x, ran]).toEqual([1, true]);
});

test("A deferred constraint failing at the end of an implicit transaction rejects the query (#1117, #1090)", async () => {
	await sql`create table test (x int constraint test_unique unique deferrable initially deferred)`;
	await sql`insert into test values (1)`;
	const codes = [
		await sql`insert into test ${sql({ x: 1 })}`.then(
			() => "ran",
			(e) => e.code,
		),
		await sql.unsafe("insert into test values (1)").then(
			() => "ran",
			(e) => e.code,
		),
		await sql`select count(*)::int as n from test`.then(([x]) => x.n),
	];
	expect(codes).toEqual(["23505", "23505", 1]);
});

test("A command after a select in a multi-statement simple query has no columns (#1321)", async () => {
	const results = (await sql.unsafe(
		"begin read only; select 1 as a where false; rollback",
	)) as unknown as { command: string; columns: { name: string }[] | null }[];
	expect(results.map((x) => [x.command, x.columns?.map((c) => c.name) ?? null])).toEqual([
		["BEGIN", null],
		["SELECT", ["a"]],
		["ROLLBACK", null],
	]);
});
