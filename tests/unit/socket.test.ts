import { EventEmitter } from "events";
import tls from "tls";
import { expect, test, vi } from "vitest";
import { open_socket, secured, reads_onread } from "../../src/socket.ts";
import type { RawSocket } from "../../src/socket.ts";
import type { Options } from "../../src/index.ts";
import { port_of } from "../helpers.ts";

/** @returns a fake net.Socket, which records what is written to it */
function fake() {
	const x: any = new EventEmitter();
	x.written = [];
	x.write = (data: Buffer) => {
		x.written.push(data);
		return true;
	};
	x.end = (data?: Buffer) => {
		if (data) {
			x.written.push(data);
		}
		x.ended = true;
	};
	x.destroy = () => x.emit("close", true);
	x.pause = () => (x.paused = true);
	x.resume = () => (x.paused = false);
	return x as RawSocket & Record<string, any>;
}

/**
 * @returns `x` as a pool's options, for open_socket() and secured(), which read only a few of them; with
 *   `onread: true` unless `x` says otherwise, as parse_options() gives
 */
const opts = (x: Partial<Options>) => ({ onread: true, ...x }) as Options;

test("An upgrade to TLS checks the certificate against an IP host, not localhost", async () => {
	// Node 22 and 24 check against `localhost` when neither `host` nor `servername` is given
	const connect = vi.spyOn(tls, "connect").mockImplementation(() => fake() as any);
	try {
		const socket = await open_socket(opts({ socket: () => fake() }), "127.0.0.1", 5432);
		void socket.upgrade();
		expect(connect.mock.calls[0][0]).toMatchObject({ host: "127.0.0.1", servername: undefined });
	} finally {
		connect.mockRestore();
	}
});

test("onread is used on Node.js, Bun and Deno from 2.8 (#1346)", async () => {
	expect(
		[
			"",
			"Node.js/22",
			"Bun/1.3.0",
			"Deno/2.1.4",
			"Deno/2.7.9",
			"Deno/2.8.0",
			"Deno/3.0.0",
			"Cloudflare-Workers",
		].map(reads_onread),
	).toEqual([true, true, true, false, false, true, true, false]);
});

test("A socket of the application's stays serial after an upgrade to TLS", async () => {
	const connect = vi.spyOn(tls, "connect").mockImplementation(() => {
		const secure = fake();
		setImmediate(() => secure.emit("secureConnect"));
		return secure as any;
	});
	try {
		const socket = await open_socket(
			opts({ socket: () => Object.assign(fake(), { serial: true }) }),
			"localhost",
			5432,
		);
		await socket.upgrade();
		expect(socket.serial).toBe(true);
	} finally {
		connect.mockRestore();
	}
});

test("Socket takes the user socket", async () => {
	const raw = fake(),
		socket = await open_socket(opts({ socket: () => raw }), "localhost", 5432);
	expect(socket.raw === raw).toBe(true);
});

test("Socket passes data, drain and writes through", async () => {
	const raw = fake(),
		socket = await open_socket(opts({ socket: async () => raw }), "localhost", 5432),
		got: string[] = [];
	socket.ondata = (x) => got.push(x.toString());
	socket.ondrain = () => got.push("drain");
	raw.emit("data", Buffer.from("a"));
	raw.emit("drain");
	socket.write(Buffer.from("b"));
	expect([got, raw.written]).toEqual([["a", "drain"], [Buffer.from("b")]]);
});

test("Socket closes once with the error that came before", async () => {
	const raw = fake(),
		socket = await open_socket(opts({ socket: () => raw }), "localhost", 5432),
		closes: unknown[] = [];
	socket.onclose = (x) => closes.push(x && x.code);
	raw.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }));
	raw.emit("close", true);
	raw.emit("close", true);
	expect(closes).toEqual(["ECONNRESET"]);
});

test("Socket does not write after close", async () => {
	const raw = fake(),
		socket = await open_socket(opts({ socket: () => raw }), "localhost", 5432);
	raw.emit("close", false);
	expect([socket.write(Buffer.from("x")), raw.written.length, socket.closed]).toEqual([
		false,
		0,
		true,
	]);
});

test("Socket pause and resume reach the user socket", async () => {
	const raw = fake(),
		socket = await open_socket(opts({ socket: () => raw }), "localhost", 5432);
	socket.pause();
	const paused = raw.paused;
	socket.resume();
	expect([paused, raw.paused]).toEqual([true, false]);
});

test("Socket rejects when the user socket fails", async () => {
	expect(
		await open_socket(
			opts({
				socket: () => {
					throw new Error("nope");
				},
			}),
			"localhost",
			5432,
		).catch((e) => e.message),
	).toBe("nope");
});

test("Socket reads plain TCP through a shared buffer unless onread is false", async () => {
	const net = await import("net"),
		server = net.createServer((x) => x.end());
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = port_of(server),
		shared = await open_socket(opts({ ssl: false }), "127.0.0.1", port),
		stream = await open_socket(opts({ ssl: false, onread: false }), "127.0.0.1", port);
	shared.destroy();
	stream.destroy();
	server.close();
	expect([shared.shared, stream.shared]).toEqual([true, false]);
});

test("A connection asks for TLS when ssl is set, but not over a Unix-domain socket, as in libpq", async () => {
	const path = "/run/postgresql/.s.PGSQL.5432";
	expect([
		secured(opts({ ssl: "require" })),
		secured(opts({ ssl: "require", path })),
		secured(opts({ ssl: { ca: [] }, path })),
		secured(opts({ ssl: false })),
	]).toEqual([true, false, false, false]);
});
