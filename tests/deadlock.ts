// Shows when transactions whose callbacks await queries on the pool deadlock the pool, on one or
// more versions of the library:
//
//	node tests/deadlock.ts [LIBRARY_ENTRY...]
//
// LIBRARY_ENTRY is the path of a version's module; without one, this repository's src/index.ts. To
// compare with another revision, clone it and name its module (upstream's is src/index.js, and
// upstream's clone doesn't need the node_modules):
//
//	git clone --shared . /tmp/other && git -C /tmp/other checkout --detach REVISION
//	ln -s "$PWD/node_modules" /tmp/other/node_modules
//	node tests/deadlock.ts src/index.ts /tmp/other/src/index.ts
//
// A checkout is a sql.begin whose callback makes a query on the transaction, then queries on the
// pool one after another, then another query on the transaction. So it keeps one connection while
// it waits for another, and once every connection is leased to such a callback, none of them goes
// on. The script starts a PostgreSQL server of its own, and runs each scenario on a pool of `max`
// connections, all of them open and with nothing in flight when the scenario starts.
//
// The output has a line for each version, and under it a line for each scenario: whether its
// checkouts finished, were rejected (and with which error codes), or had not all settled after
// `hung_after` (HUNG); how many committed; how many of the pool's backends were idle in a
// transaction then; and whether the pool answered a query within a second after that.
//
// QUEUE_TIMEOUT=SECONDS in the environment sets the pools' `queue_timeout`.
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Sql } from "../types/index.js";
import { pg_vars, replace_pg_vars } from "./pg_env.ts";
import { start_pg_tmp } from "./pg_tmp.ts";

/** A version of the library: its default export */
type Library = typeof import("../types/index.js").default;

/** A way to start checkouts, for one line of the output */
type Scenario = {
	name: string;
	/**
	 * Starts the scenario's checkouts with `checkouts`, whose pool is `pool`, and returns once it
	 * has started the last one
	 */
	start: (checkouts: Checkouts, pool: Sql) => Promise<void>;
};

/** How many connections each pool has */
const max = 20;

/**
 * @returns the pools' `queue_timeout`, in seconds, from QUEUE_TIMEOUT in the environment; 0 (also
 *   when QUEUE_TIMEOUT isn't set) means that a wait for a connection isn't limited
 * @throws {Error} unless it is 0 or from 1 to 60: a shorter timeout would reject the queries that
 *   open a pool's connections before a scenario starts, and `hung_after` grows with it
 */
function read_queue_timeout() {
	const seconds = Number(process.env.QUEUE_TIMEOUT || 0);
	if (!(seconds === 0 || (seconds >= 1 && seconds <= 60))) {
		throw new Error("QUEUE_TIMEOUT must be 0, or from 1 to 60: " + process.env.QUEUE_TIMEOUT);
	}
	return seconds;
}

const queue_timeout = read_queue_timeout();

/**
 * Milliseconds, counted from when a scenario has started its last checkout, after which the
 * scenario counts as hung unless every checkout has settled. The slowest scenario that finishes
 * takes about 1 second, plus the waits that `queue_timeout` ends.
 */
const hung_after = 4000 + 3000 * queue_timeout;

/** The checkouts of one scenario on one pool */
class Checkouts {
	/** How many checkouts have committed */
	committed = 0;
	/** How many checkouts have reached their gate (each holds its lease from then on) */
	at_gate = 0;
	/** One promise for each checkout started; a rejection of it is handled */
	readonly started: Promise<void>[] = [];
	readonly #pool: Sql;

	/** @param pool - the pool that the checkouts lease from and make their pool queries on */
	constructor(pool: Sql) {
		this.#pool = pool;
	}

	/**
	 * Starts one checkout.
	 * @param pool_queries - how many queries the callback makes on the pool, one after another,
	 *   before the wait of `request_ms`
	 * @param gate - if given, the callback waits for it (while it holds its lease) before its first
	 *   pool query
	 * @param request_ms - if not 0, the callback then waits this many milliseconds, as for an HTTP
	 *   request, and makes one more pool query
	 */
	start(pool_queries: number, gate: Promise<void> | null = null, request_ms = 0) {
		const pool = this.#pool;
		const checkout = pool
			.begin(async (tx) => {
				await tx`select 1 as cart`;
				if (gate) {
					this.at_gate++;
					await gate;
				}
				for (let i = 0; i < pool_queries; i++) {
					await pool`select 1 as quote`;
				}
				if (request_ms) {
					await delay(request_ms);
					await pool`select 1 as saved_quote`;
				}
				await tx`select 1 as inserted_order`;
			})
			.then(() => {
				this.committed++;
			});
		// A checkout may be rejected (say with QUEUE_TIMEOUT) before run() looks at how it settled
		checkout.catch(() => {});
		this.started.push(checkout);
	}
}

/**
 * @param promise - a promise that does not reject
 * @param ms - how many milliseconds to wait for it
 * @returns what `promise` resolves with, or undefined if it has not resolved after `ms`
 */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), ms);
	});
	try {
		return await Promise.race([promise, late]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * @param results - how each checkout of a scenario settled
 * @returns "finished" if every checkout committed; otherwise, how many checkouts were rejected
 *   with each error code (or error, if it has no code)
 */
function summary(results: PromiseSettledResult<void>[]) {
	const codes = new Map<string, number>();
	for (const x of results) {
		if (x.status === "rejected") {
			const code = String(x.reason?.code ?? x.reason);
			codes.set(code, (codes.get(code) ?? 0) + 1);
		}
	}
	return codes.size === 0
		? "finished"
		: "rejected: " + [...codes].map(([code, n]) => n + " " + code).join(", ");
}

/**
 * @param n - how many checkouts
 * @returns a scenario that starts `n` checkouts at once, each with 2 pool queries
 */
function at_once(n: number): Scenario {
	return {
		name: n + " at once",
		start: async (checkouts) => {
			for (let i = 0; i < n; i++) {
				checkouts.start(2);
			}
		},
	};
}

/**
 * @param n - how many checkouts
 * @returns a scenario that starts a checkout, waits 10 ms, and so on; each checkout makes 2 pool
 *   queries, waits 300 ms and makes a third pool query, so that the checkouts overlap in their
 *   waits (unless timers run very late)
 */
function overlapping(n: number): Scenario {
	return {
		name: n + ", one every 10 ms, with a wait of 300 ms",
		start: async (checkouts) => {
			for (let i = 0; i < n; i++) {
				checkouts.start(2, null, 300);
				await delay(10);
			}
		},
	};
}

/**
 * @param pool_queries - how many pool queries each checkout makes
 * @param sleeps - how many seconds each of the 2 ordinary queries sleeps, in the order sent
 * @returns a scenario in which `max - 2` checkouts hold leases, 2 ordinary queries are sent (which
 *   a pool puts on the other 2 connections), 2 more checkouts ask for leases, and then the first
 *   checkouts make their pool queries, while both ordinary queries still sleep. A pool that grants
 *   the 2 waiting leases before it places those pool queries ends with every connection leased.
 */
function late_leases(pool_queries: number, sleeps: [number, number]): Scenario {
	return {
		name: `${max - 2} leased + 2 late; pool queries: ${pool_queries}; sleeps: ${sleeps.join(" s, ")} s`,
		start: async (checkouts, pool) => {
			const { promise: gate, resolve: open } = Promise.withResolvers<void>();
			for (let i = 0; i < max - 2; i++) {
				checkouts.start(pool_queries, gate);
			}
			while (checkouts.at_gate < max - 2) {
				await delay(5);
			}

			const sent = performance.now();
			for (const seconds of sleeps) {
				// It is rejected if run() destroys the pool while it still sleeps
				pool`select pg_sleep(${seconds}::float8)`.catch(() => {});
			}
			await delay(20);
			checkouts.start(pool_queries);
			checkouts.start(pool_queries);
			await delay(20);
			const elapsed = performance.now() - sent;
			if (elapsed >= Math.min(...sleeps) * 1000) {
				throw new Error(
					"The gate would open " +
						Math.round(elapsed) +
						" ms after the sleeps were sent, when the shorter sleep may have ended: " +
						"this machine is too busy for the scenario",
				);
			}
			open();
		},
	};
}

const scenarios = [
	at_once(max - 1),
	at_once(max),
	overlapping(max - 1),
	overlapping(max),
	late_leases(1, [0.3, 0.3]),
	late_leases(2, [0.3, 0.3]),
	late_leases(3, [0.3, 0.3]),
	late_leases(2, [0.8, 0.08]),
	late_leases(3, [0.8, 0.08]),
	late_leases(2, [0.08, 0.8]),
];

/**
 * Runs one scenario on a new pool of one version of the library, and destroys the pool.
 * @param library - the version
 * @param scenario - the scenario
 * @param observer - a pool of 1 connection to the same server, for looking at the backends
 * @param app - an `application_name` that the backends of the earlier pools did not have
 * @returns the scenario's line of output
 */
async function run(library: Library, scenario: Scenario, observer: Sql, app: string) {
	const pool = library({ max, queue_timeout, connection: { application_name: app } });
	try {
		await Promise.all(Array.from({ length: max }, () => pool`select pg_sleep(0.05)`));
		const [{ open }] = await observer<{ open: number }[]>`
			select count(*)::int as open from pg_stat_activity where application_name = ${app}
		`;
		if (open !== max) {
			throw new Error("The pool opened " + open + " connections, not " + max);
		}

		const checkouts = new Checkouts(pool);
		await scenario.start(checkouts, pool);
		const settled = Promise.allSettled(checkouts.started).then(summary);
		const outcome = (await within(settled, hung_after)) ?? "HUNG";
		const [{ in_transaction }] = await observer<{ in_transaction: number }[]>`
			select count(*)::int as in_transaction from pg_stat_activity
			where application_name = ${app} and state = 'idle in transaction'
		`;
		const answer = pool`select 1`.then(
			() => "answered",
			(error) => "rejected (" + (error.code || error) + ")",
		);
		const probe = (await within(answer, 1000)) ?? "not answered within 1 s";

		return (
			scenario.name.padEnd(60) +
			outcome.padEnd(28) +
			" committed " +
			checkouts.committed +
			"/" +
			checkouts.started.length +
			"; idle in transaction " +
			in_transaction +
			"; a query afterwards: " +
			probe
		);
	} finally {
		await pool.end({ timeout: 0 });
	}
}

/**
 * @param entry - the path of a version's module
 * @returns the version: the module's default export
 */
async function load(entry: string): Promise<Library> {
	const module = await import(pathToFileURL(path.resolve(entry)).href);
	return module.default;
}

/**
 * Runs every scenario on every version named on the command line (or on this repository's), and
 * prints their lines.
 */
async function main() {
	const own = path.join(import.meta.dirname, "../src/index.ts"),
		given = process.argv.slice(2),
		entries = given.length ? given : [own];

	const { port } = await start_pg_tmp();
	replace_pg_vars(pg_vars(port));
	const postgres = await load(own);
	// Its connection also keeps the server running between the scenarios
	const observer = postgres({ max: 1 });
	try {
		let runs = 0;
		for (const entry of entries) {
			const library = await load(entry);
			console.log(entry + (queue_timeout ? ", QUEUE_TIMEOUT=" + queue_timeout : ""));
			for (const scenario of scenarios) {
				const line = await run(library, scenario, observer, "deadlock-" + runs++);
				console.log("  " + line);
			}
		}
	} finally {
		await observer.end();
	}
}

await main();
