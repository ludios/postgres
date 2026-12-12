// src/cf.ts, the entry point for Cloudflare Workers, on a fake "cloudflare:sockets" module that
// connects with Node's net module.
import { once } from "events";
import net from "net";
import { Duplex } from "stream";
import { finished } from "stream/promises";
import { expect, test, vi } from "vitest";
import type Pg from "../types/index.js";
import { delay, options, pg_port } from "./setup.ts";

/** The sockets that the fake module has opened, in order */
const opened: net.Socket[] = [];

vi.mock("cloudflare:sockets", () => ({
	/** @returns a socket of Cloudflare Workers' shape (see src/cloudflare.d.ts), without TLS */
	connect({ hostname, port }: { hostname: string; port: number }) {
		const socket = net.connect(port, hostname),
			{ readable, writable } = Duplex.toWeb(socket);
		opened.push(socket);
		return {
			readable,
			writable,
			opened: once(socket, "connect"),
			// Not once(), which rejects if the socket fails: nothing awaits this promise
			closed: new Promise<void>((resolve) => socket.once("close", () => resolve())),
			async close() {
				socket.destroy();
			},
			startTls() {
				throw new Error("The fake cloudflare:sockets module does not do TLS");
			},
		};
	},
}));

const workers: typeof Pg = (await import("../src/cf.ts")).default as unknown as typeof Pg;

/** The options that connect src/cf.ts to the test server, by TCP as a Worker must */
const worker_options = { ...options, host: "localhost", port: pg_port };

test("The Workers entry point runs queries over a Workers socket", async () => {
	const sql = workers(worker_options);
	// The parameter is larger than the 16384 bytes that the adapter writes at once, and the result
	// is larger than one read
	const text = "x".repeat(100_000),
		[{ n, echoed }] = await sql`select ${1}::int + 1 as n, ${text}::text as echoed`,
		rows = await sql`select repeat('y', 100) as y from generate_series(1, 5000)`;
	await sql.end();
	expect([n, echoed === text, rows.length, opened.at(-1)!.destroyed]).toEqual([
		2,
		true,
		5000,
		true,
	]);
});

test("The Workers entry point stops reading its socket while a COPY's reader is behind", async () => {
	const sql = workers(worker_options),
		readable =
			await sql`copy (select repeat('y', 1000) from generate_series(1, 20000)) to stdout`.readable();
	// The reader starts late, so the stream fills, and the connection pauses the socket
	await delay(100);
	const read_early = opened.at(-1)!.bytesRead;
	let bytes = 0;
	for await (const chunk of readable) {
		bytes += chunk.length;
	}
	await sql.end();
	// Without the pause, the socket has read all of it by the time the reader starts
	expect([bytes, read_early < bytes / 4]).toEqual([20000 * 1001, true]);
});

test("The Workers entry point goes on with a COPY once its socket has written what was pending", async () => {
	const sql = workers(worker_options);
	await sql`create temp table workers_copy (x text)`;
	const writable = await sql`copy workers_copy from stdin`.writable(),
		// More than the adapter takes at once (16 writes of 16384 bytes) before it says to wait
		lines = ("y".repeat(999) + "\n").repeat(1000);
	for (let i = 0; i < 5; i++) {
		writable.write(lines);
	}
	writable.end();
	await finished(writable);
	const [{ count }] = await sql`select count(*)::int from workers_copy`;
	await sql.end();
	expect(count).toBe(5000);
});

test("The Workers entry point reports a connection that the server closes", async () => {
	const sql = workers(worker_options),
		[{ pid }] = await sql`select pg_backend_pid() as pid`,
		admin = workers({ ...worker_options, user: "postgres" }),
		waiting = sql`select pg_sleep(10)`.catch((e) => e.code);
	await admin`select pg_terminate_backend(${pid}::int)`;
	const code = await waiting,
		// The pool opens a new Workers socket for the next query
		[{ x }] = await sql`select 1 as x`;
	await Promise.all([sql.end(), admin.end()]);
	expect([code, x]).toEqual(["57P01", 1]);
});

test("The Workers entry point destroys its socket when the pool ends at once", async () => {
	const sql = workers(worker_options);
	await sql`select 1`;
	const socket = opened.at(-1)!,
		waiting = sql`select pg_sleep(10)`.catch((e) => e.code);
	await sql.end({ timeout: 0 });
	expect([await waiting, socket.destroyed]).toEqual(["CONNECTION_DESTROYED", true]);
});
