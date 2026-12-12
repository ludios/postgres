// Shows when transactions whose callbacks await queries on the pool deadlock the pool, on one or
// more versions of the library:
//
//	node tests/deadlock.ts [LIBRARY_ENTRY...]
//
// LIBRARY_ENTRY is the path of a version's module; without one, this repository's src/index.ts. To
// compare with another revision, clone it and name its module (upstream's is src/index.js, and
// needs no node_modules):
//
//	git clone --shared . /tmp/other && git -C /tmp/other checkout --detach REVISION
//	ln -s "$PWD/node_modules" /tmp/other/node_modules
//	node tests/deadlock.ts src/index.ts /tmp/other/src/index.ts
//
// A checkout is a sql.begin whose callback makes a query on the transaction, then queries on the
// pool one after another, then another query on the transaction. So it keeps one connection while
// it waits for another, and once every connection is leased to such a callback, none of them goes
// on. The script starts a PostgreSQL server of its own, and runs each scenario on a pool of `max`
// connections, all of them open and with nothing in flight when the scenario starts. Each line of
// output is one scenario: whether its checkouts finished, hung or were rejected, how many
// committed, how many backends were idle in a transaction at the end, and whether the pool
// answered a query afterwards.
//
// QUEUE_TIMEOUT=SECONDS in the environment sets the pools' `queue_timeout`.
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Sql } from "../types/index.js";
import { delay } from "./common.ts";
import { pg_vars, replace_pg_vars } from "./pg_env.ts";
import { start_pg_tmp } from "./pg_tmp.ts";

/** A version of the library: its default export */
type Library = typeof import("../types/index.js").default;

/** A way to start checkouts, for one line of the output */
type Scenario = {
	name: string;
	/** Starts the scenario's checkouts on `pool`, and returns once all of them have been started */
	start: (checkouts: Checkouts, pool: Sql) => Promise<void>;
};

/** How many connections each pool has */
const max = 20;

/** The pools' `queue_timeout`, in seconds; 0 for no limit */
const queue_timeout = Number(process.env.QUEUE_TIMEOUT || 0);

/**
 * Milliseconds after which a scenario whose checkouts have not all settled counts as hung. The
 * slowest scenario that finishes takes about 1 second, plus the waits that `queue_timeout` ends.
 */
const hung_after = 4000 + 3000 * queue_timeout;

/** The checkouts of one scenario on one pool */
class Checkouts {
	/** How many checkouts the scenario has started */
	total = 0;
	/** How many checkouts have committed */
	committed = 0;
	/** How many checkouts hold their lease and wait for their gate */
	at_gate = 0;
	/** The promise of everything that the scenario started: each checkout, and each other query */
	readonly started: Promise<unknown>[] = [];
	readonly #pool: Sql;

	/** @param pool - the pool that the checkouts lease from and make their pool queries on */
	constructor(pool: Sql) {
		this.#pool = pool;
	}

	/**
	 * Starts one checkout.
	 * @param pool_queries - how many queries the callback makes on the pool, one after another
	 * @param gate - if given, the callback waits for it (while it holds its lease) before its first
	 *   pool query
	 * @param request_ms - if not 0, the callback then waits this many milliseconds, as for an HTTP
	 *   request, and makes one more pool query
	 */
	start(pool_queries: number, gate: Promise<void> | null = null, request_ms = 0) {
		const pool = this.#pool;
		this.total++;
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
 * @returns a scenario that starts a checkout every 10 ms, each with 2 pool queries, a wait of
 *   300 ms and a third pool query, so that the checkouts overlap in their waits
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
 * @returns a scenario in which `max - 2` checkouts hold leases, 2 ordinary queries occupy the other
 *   connections, 2 more checkouts ask for leases, and then the first checkouts make their pool
 *   queries. A pool that grants the 2 waiting leases before it places those pool queries ends with
 *   every connection leased.
 */
function late_leases(pool_queries: number, sleeps: [number, number]): Scenario {
	return {
		name: `${max - 2} leased + 2 late; pool queries: ${pool_queries}; sleeps: ${sleeps.join(" s, ")} s`,
		start: async (checkouts, pool) => {
			let open = () => {};
			const gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			for (let i = 0; i < max - 2; i++) {
				checkouts.start(pool_queries, gate);
			}
			while (checkouts.at_gate < max - 2) {
				await delay(5);
			}
			for (const seconds of sleeps) {
				checkouts.started.push(pool`select pg_sleep(${seconds}::float8)`.execute());
			}
			await delay(20);
			checkouts.start(pool_queries);
			checkouts.start(pool_queries);
			await delay(20);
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
 * @param app - an `application_name` that no other pool's backends have had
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
		const settled = Promise.allSettled(checkouts.started).then((results) => {
			const rejected = results.filter((x) => x.status === "rejected");
			return rejected.length === 0
				? "finished"
				: rejected.length + " rejected (" + (rejected[0].reason.code || rejected[0].reason) + ")";
		});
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
			checkouts.total +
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
 * Runs every scenario on every version named on the command line (or on this repository's), and
 * prints their lines.
 */
async function main() {
	const given = process.argv.slice(2),
		entries = given.length ? given : [path.join(import.meta.dirname, "../src/index.ts")];

	const { port } = await start_pg_tmp();
	replace_pg_vars(pg_vars(port));
	// Its connection also keeps the server running between the scenarios
	const observer = (await import("../src/index.ts")).default({ max: 1 });
	try {
		let runs = 0;
		for (const entry of entries) {
			const library: Library = (await import(pathToFileURL(path.resolve(entry)).href)).default;
			console.log(entry + (queue_timeout ? ", queue_timeout " + queue_timeout + " s" : ""));
			for (const scenario of scenarios) {
				console.log("  " + (await run(library, scenario, observer, "deadlock-" + runs++)));
			}
		}
	} finally {
		await observer.end();
	}
}

await main();
