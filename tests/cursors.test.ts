import net from "net";
import { expect, test } from "vitest";
import type { ISql, TransactionSql, Row } from "../types/index.js";
import type { Failure } from "../src/errors.ts";
import {
	postgres,
	sql,
	options,
	delay,
	pg_port,
	terminate,
	proxy_to_server,
	until_sleeping,
} from "./setup.ts";

test("forEach", async () => {
	let result;
	await sql`select 1 as x`.forEach(({ x }) => (result = x));
	expect(result).toBe(1);
});

test("forEach returns empty array", async () => {
	expect((await sql`select 1 as x`.forEach(() => {})).length).toBe(0);
});

test("Cursor", async () => {
	const order: string[] = [];
	await sql`select 1 as x union select 2 as x`.cursor(async ([x]) => {
		order.push(x.x + "a");
		await delay(100);
		order.push(x.x + "b");
	});
	expect(order).toEqual(["1a", "1b", "2a", "2b"]);
});

test("Unsafe cursor", async () => {
	const order: string[] = [];
	await sql.unsafe("select 1 as x union select 2 as x").cursor(async ([x]) => {
		order.push(x.x + "a");
		await delay(100);
		order.push(x.x + "b");
	});
	expect(order).toEqual(["1a", "1b", "2a", "2b"]);
});

test("Cursor custom n", async () => {
	const order: number[] = [];
	await sql`select * from generate_series(1,20)`.cursor(10, async (x) => {
		order.push(x.length);
	});
	expect(order).toEqual([10, 10]);
});

test("Cursor custom with rest n", async () => {
	const order: number[] = [];
	await sql`select * from generate_series(1,20)`.cursor(11, async (x) => {
		order.push(x.length);
	});
	expect(order).toEqual([11, 9]);
});

test("Cursor custom with less results than batch size", async () => {
	const order: number[] = [];
	await sql`select * from generate_series(1,20)`.cursor(21, async (x) => {
		order.push(x.length);
	});
	expect(order).toEqual([20]);
});

test("Cursor cancel", async () => {
	let result;
	await sql`select * from generate_series(1,10) as x`.cursor(async ([{ x }]) => {
		result = x;
		return sql.CLOSE;
	});
	expect(result).toBe(1);
});

test("Cursor throw", async () => {
	const order: string[] = [];
	await sql`select 1 as x union select 2 as x`
		.cursor(async ([x]) => {
			order.push(x.x + "a");
			await delay(100);
			throw new Error("watty");
		})
		.catch(() => order.push("err"));
	expect(order).toEqual(["1a", "err"]);
});

test("Cursor error", async () => {
	expect(await sql`wat`.cursor(() => {}).catch((err) => err.code)).toBe("42601");
});

test("Multiple Cursors", async () => {
	const result: number[] = [];
	await sql.begin(async (tx) => [
		await tx`select 1 as cursor, x from generate_series(1,4) as x`.cursor(async ([row]) => {
			result.push(row.x);
			await new Promise((r) => setTimeout(r, 20));
		}),
		await tx`select 2 as cursor, x from generate_series(101,104) as x`.cursor(async ([row]) => {
			result.push(row.x);
			await new Promise((r) => setTimeout(r, 10));
		}),
	]);

	expect(result).toEqual([1, 2, 3, 4, 101, 102, 103, 104]);
});

test("Cursor as async iterator", async () => {
	const order = [];
	for await (const [x] of sql`select generate_series(1,2) as x;`.cursor()) {
		order.push(x.x + "a");
		await delay(10);
		order.push(x.x + "b");
	}

	expect(order).toEqual(["1a", "1b", "2a", "2b"]);
});

test("Cursor as async iterator with break", async () => {
	const order = [];
	for await (const xs of sql`select generate_series(1,2) as x;`.cursor()) {
		order.push(xs[0].x + "a");
		await delay(10);
		order.push(xs[0].x + "b");
		break;
	}

	expect(order).toEqual(["1a", "1b"]);
});

test("Async Iterator Unsafe cursor", async () => {
	const order = [];
	for await (const [x] of sql.unsafe("select 1 as x union select 2 as x").cursor()) {
		order.push(x.x + "a");
		await delay(10);
		order.push(x.x + "b");
	}
	expect(order).toEqual(["1a", "1b", "2a", "2b"]);
});

test("Async Iterator Cursor custom n", async () => {
	const order = [];
	for await (const x of sql`select * from generate_series(1,20)`.cursor(10)) {
		order.push(x.length);
	}

	expect(order).toEqual([10, 10]);
});

test("Async Iterator Cursor custom with rest n", async () => {
	const order = [];
	for await (const x of sql`select * from generate_series(1,20)`.cursor(11)) {
		order.push(x.length);
	}

	expect(order).toEqual([11, 9]);
});

test("Async Iterator Cursor custom with less results than batch size", async () => {
	const order = [];
	for await (const x of sql`select * from generate_series(1,20)`.cursor(21)) {
		order.push(x.length);
	}
	expect(order).toEqual([20]);
});

test("forEach has result as second argument", async () => {
	let x: { columns: { name: string }[] } | undefined;
	await sql`select 1 as x`.forEach((_, result) => (x = result));
	expect(x!.columns[0].name).toBe("x");
});

test("The last batch of a cursor on an unnamed statement has the parameter types in its statement", async () => {
	await using sql = postgres({ ...options, prepare: false, max: 1 });
	// Only the batch that completes the cursor has a statement; after the first batch, that is a step's
	let last!: { types: number[] };
	await sql.begin(async (tx) => {
		await tx`select ${1}::int as a, generate_series(1, 3) as x`.cursor(2, (rows) => {
			last = (rows as any).statement;
		});
	});
	expect(last.types).toEqual([23]);
});

test("concurrent cursors", async () => {
	const xs: number[] = [];

	await Promise.all(
		[...Array(7)].map((_, i) =>
			sql`select ${i}::int as a, generate_series(1, 2) as x`.cursor(([row]) =>
				xs.push(row.a + row.x),
			),
		),
	);

	expect(xs).toEqual([1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8]);
});

test("concurrent cursors multiple connections", async () => {
	const sql = postgres({ ...options, max: 2 });
	const xs: number[] = [];

	await Promise.all(
		[...Array(7)].map((_, i) =>
			sql`select ${i}::int as a, generate_series(1, 2) as x`.cursor(([row]) =>
				xs.push(row.a + row.x),
			),
		),
	);

	expect(xs.toSorted((a, b) => a - b)).toEqual([1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8]);
});

test("Async iterator cursor surfaces an error arriving between batches", async () => {
	const cursor = sql`select 1 / (3 - x) as x from generate_series(1, 5) as x`.cursor(1);
	const iterator = cursor[Symbol.asyncIterator]();
	await iterator.next();
	const code = await iterator
		.next()
		.then(() => iterator.next())
		.then(
			() => "no error",
			(e) => e.code,
		);
	await iterator.return!();
	expect(code).toBe("22012");
});

test("An async iterator cursor returned during a fetch gets that fetch's rows, then frees its connection", async () => {
	await using sql = postgres({ ...options, max: 1 });
	/**
	 * Calls return() on a cursor's iterator while a next() waits for the second of five rows
	 * @param sql - what the cursor runs on
	 * @returns what that next() gave, what a next() after the return() gave, and the rows of a query
	 *   made on `sql` afterwards, or "hung" if they didn't come within 2 s
	 */
	const early = async (sql: ISql) => {
		const cursor = sql`select x from generate_series(1, 5) as x`.cursor(1),
			iterator = cursor[Symbol.asyncIterator]();
		await iterator.next();
		const second = iterator.next();
		await iterator.return!();
		return [
			await second,
			await iterator.next(),
			await Promise.race([sql`select 'free' as x`, delay(2000).then(() => "hung")]),
		];
	};
	const outcomes = [await early(sql)];
	{
		using reserved = await sql.reserve();
		outcomes.push(await early(reserved));
	}
	outcomes.push(await sql.begin(early));
	const expected = [{ value: [{ x: 2 }], done: false }, { done: true }, [{ x: "free" }]];
	expect(outcomes).toEqual([expected, expected, expected]);
});

test("An async iterator cursor returned before its first next() doesn't run its query", async () => {
	let sockets = 0;
	await using sql = postgres({
		...options,
		socket: async () => {
			sockets++;
			return net.connect(pg_port, "localhost");
		},
	});
	const iterator = sql`select 1`.cursor(1)[Symbol.asyncIterator]();
	await iterator.return!();
	const next = await iterator.next();
	await delay(10);
	expect([next, sockets]).toEqual([{ done: true }, 0]);
});

test("An async iterator cursor that failed between batches is done after return()", async () => {
	await using sql = postgres({ ...options, max: 1 });
	const query = sql`select generate_series(1, 10) as x, pg_backend_pid() as pid`,
		iterator = query.cursor(1)[Symbol.asyncIterator](),
		{ value } = await iterator.next();
	await terminate(value[0].pid);
	const code = await query.catch((e) => e.code);
	await iterator.return!();
	expect([code, await iterator.next().then((x) => x)]).toEqual(["57P01", { done: true }]);
});

test("A cursor in a transaction that resumes while another query waits on its description gives each its own answer", async () => {
	await using sql = postgres(options);
	const out: unknown[] = [];
	await sql.begin(async (tx) => {
		let release!: (value?: unknown) => void;
		const batches: number[][] = [];
		const cursor = tx`select generate_series(1, 6) as x`.cursor(2, (rows) => {
			batches.push(rows.map((r) => r.x));
			return new Promise((r) => (release = r));
		});
		const done = cursor.then(() => batches),
			until = async (fn: () => unknown) => {
				while (!fn()) {
					await delay(5);
				}
			},
			next = async () => {
				const before = release;
				before();
				await until(() => release !== before || batches.length === 3);
			};
		await until(() => release);
		const q = tx`select ${"value"}::text as a, ${Math.random()}::float8 as cursor_order_shape`;
		q.catch(() => {});
		for (let i = 0; i < 10; i++) {
			await Promise.resolve();
		}
		await next();
		await next();
		release();
		out.push((await q)[0].a, await done);
	});
	expect(out).toEqual([
		"value",
		[
			[1, 2],
			[3, 4],
			[5, 6],
		],
	]);
});

test.each([false, true])(
	"A query made on a reserved connection between a cursor's batches waits for the cursor's last rows (in a transaction opened by hand: %s)",
	async (begun) => {
		await using sql = postgres(options);
		using reserved = await sql.reserve();
		if (begun) {
			await reserved`begin`;
		}
		const order: string[] = [];
		let query: Promise<unknown> | undefined;
		await reserved`select generate_series(1, 6) as x`.cursor(2, async (rows) => {
			order.push("batch " + rows.map((r) => r.x).join());
			// Not awaited, and not returned: the cursor and the query would wait for each other
			query ??= reserved`select 'q1' as a`.then(([{ a }]) => order.push(a));
			await delay(10);
		});
		await query;
		if (begun) {
			await reserved`rollback`;
		}
		expect(order).toEqual(["batch 1,2", "batch 3,4", "batch 5,6", "q1"]);
	},
);

test("A cursor that outlives its transaction is rejected instead of running in the next one", async () => {
	await using sql = postgres({ ...options, max: 1 });
	await sql`create table test (a int)`;
	let cursor!: Promise<unknown>;
	const first = await sql
		.begin((tx) => {
			cursor = tx`select generate_series(1, 6) as x`.cursor(2, () => delay(100));
			return Promise.all([cursor, tx`select 1/0`]);
		})
		.catch((e) => e.code);
	const second = await sql
		.begin(async (tx) => {
			await tx`insert into test values (1)`;
			await delay(300);
			await tx`insert into test values (2)`;
			return "committed";
		})
		.catch((e) => e.code);
	const outlived = await cursor.catch((e: Failure) => e.code);
	const [{ n }] = await sql`select count(*)::int as n from test`;
	expect([first, second, n, outlived !== undefined]).toEqual(["22012", "committed", 2, true]);
});

test("A pool cursor whose parameter serializer returns a number rejects and frees the connection", async () => {
	await using sql = postgres({
		...options,
		max: 1,
		types: { ms: { to: 20, from: [], serialize: (x: Date) => x.getTime() } as any },
	});
	const run = () =>
		sql`select ${sql.types.ms(new Date(0))}::int8 as x`
			.cursor(10, () => {})
			.then(
				() => "ok",
				(e) => e.name,
			);
	expect([await run(), await run(), (await sql`select 1 as x`)[0].x]).toEqual([
		"TypeError",
		"TypeError",
		1,
	]);
});

test("A transaction waits for a cursor it did not await before it commits", async () => {
	const batches: number[] = [];
	let cursor!: Promise<unknown>;
	await sql.begin(async (tx) => {
		cursor = tx`select generate_series(1, 4) as x`.cursor(1, async ([row]) => {
			batches.push(row.x);
			await delay(20);
		});
		cursor.catch(() => {});
		await delay(10);
	});
	expect([
		await cursor.then(
			() => "ok",
			(e) => e.code,
		),
		batches,
	]).toEqual(["ok", [1, 2, 3, 4]]);
});

test("A transaction that returns right after starting a cursor still lets the cursor finish", async () => {
	const batches: number[] = [];
	let cursor!: Promise<unknown>;
	await sql.begin((tx) => {
		cursor = tx`select generate_series(1, 3) as x`.cursor(1, ([row]) => {
			batches.push(row.x);
		});
		cursor.catch(() => {});
	});
	expect([
		await cursor.then(
			() => "ok",
			(e) => e.code,
		),
		batches,
	]).toEqual(["ok", [1, 2, 3]]);
});

test("A pool cursor whose callback throws on the last batch rejects and frees the connection", async () => {
	await using sql = postgres({ ...options, max: 1 });
	const error = await sql`select generate_series(1, 3) as x`
		.cursor(2, (rows) => {
			if (rows[0].x === 3) {
				throw new Error("last");
			}
		})
		.then(
			() => "resolved",
			(e) => e.message,
		);
	expect([error, (await sql`select 1 as x`)[0].x]).toEqual(["last", 1]);
});

test("A pool cursor whose column parser throws rejects and frees the connection", async () => {
	await using sql = postgres({
		...options,
		max: 1,
		types: {
			bad: {
				to: 0,
				from: [23],
				parse: (x: string) => {
					if (x === "3") {
						throw new Error("parser");
					}
					return +x;
				},
			} as any,
		},
	});
	const error = await sql`select generate_series(1, 6)::int as x`
		.cursor(2, () => {})
		.then(
			() => "resolved",
			(e) => e.message,
		);
	expect([error, (await sql`select 1 as x`)[0].x]).toEqual(["parser", 1]);
});

test("A reserved cursor whose callback throws on the last batch rejects and leaves the connection usable", async () => {
	await using sql = postgres({ ...options, max: 1 });
	using reserved = await sql.reserve();
	const error = await reserved`select generate_series(1, 3) as x`
		.cursor(2, (rows) => {
			if (rows[0].x === 3) {
				throw new Error("last");
			}
		})
		.then(
			() => "resolved",
			(e) => e.message,
		);
	const [{ x }] = await reserved`select 1 as x`;
	expect([error, x]).toEqual(["last", 1]);
});

/**
 * On a new pool with one connection, begins a transaction that runs a cursor and a query that
 * fails, so that the transaction fails while the cursor still runs; then begins a second
 * transaction.
 * @param fn - a function that the cursor's callback calls with the failed transaction (`tx`),
 *   100 ms after each batch of 2 rows; the callback returns what `fn` returns
 * @returns the outcome of the second transaction ("committed"), and the outcome of the cursor:
 *   "resolved N" for N rows, or the code (or else the message) of its error
 */
async function outlives(fn: (tx: TransactionSql) => unknown) {
	await using sql = postgres({ ...options, max: 1 });
	let cursor!: Promise<Row[]>;
	await sql
		.begin((tx) => {
			cursor = tx`select generate_series(1, 6) as x`.cursor(2, () => delay(100).then(() => fn(tx)));
			return Promise.all([cursor, tx`select 1/0`]);
		})
		.catch(() => {});
	const second = await sql.begin(async () => {
		await delay(300);
		return "committed";
	});
	const outcome = await cursor.then(
		(x) => "resolved " + x.length,
		(e) => e.code || e.message,
	);
	return [second, outcome];
}

test("A cursor that throws in its failed transaction rejects with its own error, and the next transaction commits", async () => {
	const [second, outcome] = await outlives(() => {
		throw new Error("late");
	});
	expect([second, outcome]).toEqual(["committed", "late"]);
});

test("A cursor that goes on in its failed transaction rejects with 25P02, and the next transaction commits", async () => {
	const [second, outcome] = await outlives(() => undefined);
	expect([second, outcome]).toEqual(["committed", "25P02"]);
});

/**
 * Run a cursor that aborts its own query from its first callback.
 * @param sql - the sql to run the query on: the pool, a reserved connection, or a transaction
 * @param how - "signal" to abort through an AbortSignal, or "cancel" to call query.cancel()
 * @returns the cursor's outcome ("resolved", or the code it rejected with), and how many times its
 * callback ran
 */
async function aborted(sql: ISql, how: string) {
	const controller = new AbortController(),
		query = sql`select generate_series(1, 10) as x`.signal(
			how === "signal" ? controller.signal : null,
		);
	let calls = 0;
	const outcome = await query
		.cursor(2, async () => {
			calls++;
			if (how === "signal") {
				controller.abort();
			} else {
				void query.cancel();
			}
			await delay(20);
		})
		.then(
			() => "resolved",
			(e) => e.code,
		);
	return [outcome, calls];
}

test("Aborting a pool cursor while its callback runs stops it with 57014", async () => {
	await using sql = postgres({ ...options, max: 1 });
	const outcomes = [
		await aborted(sql, "signal"),
		await aborted(sql, "cancel"),
		(await sql`select 1 as x`)[0].x,
	];
	expect(outcomes).toEqual([["57014", 1], ["57014", 1], 1]);
});

test("Cancelling a reserved cursor while its callback runs stops it with 57014", async () => {
	await using sql = postgres({ ...options, max: 1 });
	using reserved = await sql.reserve();
	const outcome = await aborted(reserved, "cancel"),
		[{ x }] = await reserved`select 1 as x`;
	expect([outcome, x]).toEqual([["57014", 1], 1]);
});

test("Aborting a cursor in a transaction stops it with 57014, which rejects the transaction", async () => {
	await using sql = postgres({ ...options, max: 1 });
	let inside;
	const outcome = await sql
		.begin(async (tx) => (inside = await aborted(tx, "signal")))
		.catch((e) => e.code);
	expect([inside, outcome]).toEqual([["57014", 1], "57014"]);
});

test("A cursor in a transaction canceled with a query written behind it stops at its next batch", async () => {
	await using sql = postgres({ ...options, max: 1 });
	let calls = 0,
		inside;
	const outcome = await sql
		.begin(async (tx) => {
			const [{ pid }] = await tx`select pg_backend_pid() as pid`,
				query = tx`select x, pg_sleep(0.05) from generate_series(1, 10) as x`,
				cursor = query
					.cursor(2, () => {
						calls++;
					})
					.then(
						() => "resolved",
						(e) => e.code,
					),
				behind = tx`select 1 as x`.execute();
			await until_sleeping(pid);
			// A cancel request could cancel `behind`
			const cancelled = await query.cancel();
			inside = [cancelled, await cursor, (await behind)[0].x];
		})
		.catch((e) => e.code);
	expect([inside, calls, outcome]).toEqual([[undefined, "57014", 1], 1, "57014"]);
});

/**
 * Cancels a cursor, and opens the socket of the cancel request only 300 ms after the cursor has got
 * the row of the fetch that the request should have stopped. The cursor has 20 rows, gets one per
 * fetch, and takes 500 ms for that fetch and 50 ms for each other one.
 * @param on - what the cursor runs on
 * @param queued - whether to cancel the cursor while it waits behind another query that its
 *   connection has sent, so that the request is for its first fetch; otherwise the cursor is
 *   canceled during its second fetch
 * @returns the `x` of the last row that the cursor got; its outcome ("done", or the code of its
 *   error); and how many sockets the pool opened: one, and one more for each cancel request
 */
async function canceled_late(on: "pool" | "reserved" | "transaction", queued: boolean) {
	const got_row = Promise.withResolvers<void>(),
		stopped = queued ? 1 : 2;
	let sockets = 0;
	await using pool = postgres({
		...options,
		max: 1,
		socket: async () => {
			if (++sockets > 1) {
				await got_row.promise;
				await delay(300);
			}
			return net.connect(pg_port, "localhost");
		},
	});

	const run = async (sql: ISql) => {
		const [{ pid }] = await sql`select pg_backend_pid() as pid`,
			// Without a parameter, for whose type the connection would have to ask the server first
			query = sql.unsafe(`
				select x, pg_sleep(case when x = ${stopped} then 0.5 else 0.05 end)
				from generate_series(1, 20) as x
			`),
			cancel = () => until_sleeping(pid).then(() => query.cancel());
		let last = 0,
			outcome = "done",
			cancelled: Promise<unknown> | undefined;
		if (queued) {
			void sql`select pg_sleep(0.5)`.execute();
			cancelled = cancel();
		}
		try {
			for await (const [{ x }] of query.cursor(1)) {
				last = x;
				if (x === 1 && !queued) {
					// The loop's next fetch begins once this body has ended, and is the one that sleeps for long
					cancelled = delay(100).then(cancel);
				}
				if (x === stopped) {
					got_row.resolve();
				}
			}
		} catch (e) {
			outcome = (e as Failure).code!;
		}
		got_row.resolve();
		await cancelled;
		return [last, outcome, sockets];
	};

	if (on === "pool") {
		return await run(pool);
	}
	if (on === "reserved") {
		using reserved = await pool.reserve();
		return await run(reserved);
	}
	let result;
	const ended = await pool
		.begin(async (tx) => {
			result = await run(tx);
		})
		.then(
			() => "committed",
			(e) => e.code,
		);
	expect(ended).toBe("57014");
	return result;
}

test("A cursor canceled during a fetch stops after it, also if the fetch finishes before the cancel request arrives", async () => {
	const outcomes = await Promise.all([
		canceled_late("pool", false),
		canceled_late("reserved", false),
		canceled_late("transaction", false),
	]);
	expect(outcomes).toEqual([
		[2, "57014", 2],
		[2, "57014", 2],
		[2, "57014", 2],
	]);
});

test("A cursor canceled behind another query stops after its first fetch, also if that fetch finishes before the cancel request arrives", async () => {
	const outcomes = await Promise.all([
		canceled_late("reserved", true),
		canceled_late("transaction", true),
	]);
	expect(outcomes).toEqual([
		[1, "57014", 2],
		[1, "57014", 2],
	]);
});

test("Canceling a cursor whose next fetch waits behind another query closes it, so that its transaction ends", async () => {
	await using sql = postgres({ ...options, max: 1 });
	let thrown;
	const outcome = await sql
		.begin(async (tx) => {
			const [{ pid }] = await tx`select pg_backend_pid() as pid`,
				query = tx`select generate_series(1, 10) as x`,
				iterator = query.cursor(2)[Symbol.asyncIterator]();
			await iterator.next();
			// Nothing is sent behind a query that has a signal
			void tx`select pg_sleep(0.3)`.signal(new AbortController().signal).execute();
			await until_sleeping(pid);
			const next = iterator.next().catch((e: Failure) => e.code);
			await delay(10);
			await query.cancel();
			thrown = [await next, await iterator.next()];
		})
		.catch((e) => e.code);
	const [{ x }] = await sql`select 1 as x`;
	expect([thrown, outcome, x]).toEqual([["57014", { done: true }], "57014", 1]);
});

test("A cursor whose cancel request can't be sent stops after the fetch that is in flight", async () => {
	let sockets = 0,
		calls = 0;
	await using sql = postgres({
		...options,
		max: 1,
		socket: async () => {
			// Every socket after the pool's connection is for a cancel request
			if (sockets++ > 0) {
				throw Object.assign(new Error("down"), { code: "DOWN" });
			}
			return net.connect(pg_port, "localhost");
		},
	});
	const [{ pid }] = await sql`select pg_backend_pid() as pid`,
		query = sql`select pg_sleep(0.3) from generate_series(1, 5)`,
		code = (e: Failure) => e.code,
		outcome = query
			.cursor(1, () => {
				calls++;
			})
			.then(() => "resolved", code);
	await until_sleeping(pid);
	const cancelled = await query.cancel().then(() => "resolved", code);
	expect([cancelled, await outcome, calls]).toEqual(["DOWN", "57014", 1]);
});

test("Aborting a cursor used as an async iterator stops it with 57014", async () => {
	const controller = new AbortController();
	let batches = 0,
		thrown;
	try {
		for await (const rows of sql`select generate_series(1, 10) as x`
			.signal(controller.signal)
			.cursor(2)) {
			batches += rows.length / 2;
			controller.abort();
		}
	} catch (e) {
		thrown = e;
	}
	expect([thrown, batches]).toEqual([expect.objectContaining({ code: "57014" }), 1]);
});

test("A cursor waits for the callback of its last batch, and rejects if it does", async () => {
	await using sql = postgres({ ...options, max: 1 });
	/**
	 * Run a cursor over two batches, [1, 2] and [3], whose callback waits a little for each.
	 * @param sql - the sql to run the query on: the pool or a reserved connection
	 * @param fail - whether the callback throws for the last batch
	 * @returns the first x of each batch that the callback got, and the cursor's outcome
	 * ("resolved", or the message of the error it rejected with)
	 */
	const last = async (sql: ISql, fail?: boolean) => {
		const seen: number[] = [];
		const outcome = await sql`select generate_series(1, 3) as x`
			.cursor(2, async (rows) => {
				await delay(20);
				seen.push(rows[0].x);
				if (fail && rows[0].x === 3) {
					throw new Error("last");
				}
			})
			.then(
				() => "resolved",
				(e) => e.message,
			);
		return [seen, outcome];
	};
	const outcomes = [await last(sql), await last(sql, true)];
	using reserved = await sql.reserve();
	outcomes.push(await last(reserved), await last(reserved, true));
	expect(outcomes).toEqual([
		[[1, 3], "resolved"],
		[[1, 3], "last"],
		[[1, 3], "resolved"],
		[[1, 3], "last"],
	]);
});

test("A reserved cursor whose callback throws at once rejects and leaves the connection open", async () => {
	await using sql = postgres({ ...options, max: 1 });
	using reserved = await sql.reserve();
	const error = await reserved`select generate_series(1, 10) as x`
		.cursor(2, () => {
			throw new Error("at once");
		})
		.catch((e) => e.message);
	const [{ x }] = await reserved`select 1 as x`;
	expect([error, x]).toEqual(["at once", 1]);
});

test("A cursor in a transaction whose callback rejects with no value rejects too", async () => {
	await using sql = postgres({ ...options, max: 1 });
	const outcome = await sql
		.begin((tx) => tx`select generate_series(1, 5) as x`.cursor(1, () => Promise.reject()))
		.then(
			() => "resolved",
			(e) => e.message,
		);
	expect(outcome).toBe("undefined");
});

test("A cursor gets the rows of a command whose tag has no row count", async () => {
	const batches: unknown[][] = [];
	await sql`show server_version`.cursor(10, (rows) => {
		batches.push(rows);
	});
	expect(batches.length).toBe(1);
});

test("An async iterator cursor rejects when its connection is terminated between batches (#1330)", async () => {
	let closed!: () => void;
	const onclose = new Promise<void>((r) => (closed = r));
	await using sql = postgres({ ...options, max: 1, onclose: () => closed() });
	const [{ pid }] = await sql`select pg_backend_pid() as pid`;
	let rows = 0,
		code: string | undefined = "no error";
	try {
		for await (const batch of sql`select generate_series(1, 100) as x`.cursor(10)) {
			rows += batch.length;
			if (rows === 20) {
				await terminate(pid);
				await onclose;
			}
		}
	} catch (e) {
		code = (e as Failure).code;
	}
	expect([code, rows]).toEqual(["57P01", 20]);
});

test("An async iterator cursor rejects when its socket closes between batches", async () => {
	await using proxy = await proxy_to_server();
	let closed!: () => void;
	const onclose = new Promise<void>((r) => (closed = r));
	await using sql = postgres({
		...options,
		host: proxy.host,
		port: proxy.port,
		max: 1,
		onclose: () => closed(),
	});
	let rows = 0,
		code: string | undefined = "no error";
	try {
		for await (const batch of sql`select generate_series(1, 100) as x`.cursor(10)) {
			rows += batch.length;
			if (rows === 20) {
				for (const c of proxy.connections) {
					c.client.destroy();
					c.server.destroy();
				}
				await onclose;
			}
		}
	} catch (e) {
		code = (e as Failure).code;
	}
	expect([code, rows]).toEqual(["CONNECTION_CLOSED", 20]);
});

test("An async iterator cursor removes its abort listener once it is done (#1342)", async () => {
	const controller = new AbortController();
	let removed = false;
	const remove = controller.signal.removeEventListener.bind(controller.signal);
	controller.signal.removeEventListener = (...args: Parameters<typeof remove>) => {
		removed = true;
		return remove(...args);
	};
	const rows = [];
	for await (const batch of sql`select 1 as x`.signal(controller.signal).cursor(1)) {
		rows.push(...batch);
	}
	expect([rows.length, removed]).toEqual([1, true]);
});

test("An async iterator cursor that fails in a transaction fails the transaction with its error", async () => {
	const code = await sql
		.begin(async (tx) => {
			try {
				for await (const _ of tx`select 1 / (x - 2) from generate_series(1, 3) x`.cursor(1)) {
					// Reads each row
				}
			} catch {
				// The transaction fails all the same, as with any failed query
			}
		})
		.catch((e) => e.code);
	expect(code).toBe("22012");
});

test("An async iterator cursor canceled before it runs leaves its reserved connection usable", async () => {
	await using reserved = await sql.reserve();
	const busy = reserved`select pg_sleep(0.1)`.execute();
	const q = reserved`select 1 as x`;
	const iterator = q.cursor(1)[Symbol.asyncIterator]();
	const next = iterator.next().catch((e: Failure) => e.code);
	await q.cancel();
	await busy;
	const after = await Promise.race([reserved`select 2 as x`, delay(2000).then(() => "hung")]);
	expect([await next, after]).toEqual(["57014", [{ x: 2 }]]);
});
