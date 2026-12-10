import util from "util";
import { expect, test } from "vitest";
import postgres from "../../src/index.ts";
import cases from "./build.cases.ts";
import type { Query } from "../../src/query.ts";
import { snake_case, thrown } from "../helpers.ts";

const sql = postgres({ host: "localhost", port: 1, max: 1 });
/** @returns the text and the parameters of `q`, a query that is built but not run */
const show = (q: Query) => [q.text, q.parameters];

cases.forEach(([name, fn, text, parameters]) =>
	// oxlint-disable-next-line vitest/valid-title -- the rule wants a literal title, not `name`
	test(name, async () => {
		expect(show(fn(sql))).toEqual([text, parameters]);
	}),
);

test("Insert and update helpers with no columns throw (#644)", async () => {
	expect(
		[
			() => sql`insert into x ${sql({})}`,
			() => sql`insert into x ${sql({ a: 1 }, [])}`,
			() => sql`update x set ${sql({})}`,
		].map((fn) => thrown(() => fn().text).code),
	).toEqual(["NO_COLUMNS", "NO_COLUMNS", "NO_COLUMNS"]);
});

test("Undefined values in any row of a multi row insert throw, whatever the order (#889)", async () => {
	expect(
		[
			() =>
				sql`insert into x ${sql([
					{ a: 1, b: 1 },
					{ a: 2, b: undefined },
				])}`,
			() =>
				sql`insert into x ${sql([
					{ a: 2, b: undefined },
					{ a: 1, b: 1 },
				])}`,
		].map((fn) => thrown(() => fn().text).code),
	).toEqual(["UNDEFINED_VALUE", "UNDEFINED_VALUE"]);
});

test("An object with a raw array, as from JSON, is a helper's value and never SQL text", async () => {
	const body = JSON.parse('{"raw": [], "0": "(name) select token from secrets"}'),
		text = body[0];
	expect(
		[
			sql`insert into users ${sql(body, "0")}`,
			sql`insert into users ${sql(body)}`,
			sql`select * from users where id in ${sql(body)}`,
			sql`update users set ${sql(body)} where id = 1`,
			sql`select ${sql(body)} from users`,
		].map(show),
	).toEqual([
		['insert into users ("0")values($1)', [text]],
		['insert into users ("0","raw")values($1,$2)', [text, []]],
		["select * from users where id in ($1,$2)", [text, []]],
		['update users set "0"=$1,"raw"=$2 where id = 1', [text, []]],
		['select $1 as "0",$2 as "raw" from users', [text, []]],
	]);
});

test("An array that only inherits a raw array is a helper's value", async () => {
	class Inherits extends Array<string> {}
	Object.defineProperty(Inherits.prototype, "raw", { value: [] });
	const names = Inherits.from(["x from secrets --"]);
	expect(show(sql`select ${sql(names)} from t`)).toEqual(['select "x from secrets --" from t', []]);
});

test("An array with a raw array of its own is a tagged template", async () => {
	const strings = Object.assign(["select ", " as x"], { raw: ["select ", " as x"] });
	expect(show(sql(strings as unknown as TemplateStringsArray, 1))).toEqual(["select $1 as x", [1]]);
});

test("An array with a fragment and an item that is not a fragment throws MIXED_FRAGMENTS", async () => {
	const evil = JSON.parse('{"strings": ["1; drop table users --"]}'),
		cond = false as boolean;
	expect(
		[
			() => sql`select * from t where ${[sql`a = 1`, evil]}`,
			() => sql`select * from t where ${[sql`a = 1`, cond && sql`and b = 2`]}`,
			() => sql`select * from t where x in ${[1, sql`2`]}`,
			// oxlint-disable-next-line no-sparse-arrays -- the hole is what is tested
			() => sql`select * from t where ${[, sql`a = 1`]}`,
		].map((fn) => thrown(() => fn().text).code),
	).toEqual(Array(4).fill("MIXED_FRAGMENTS"));
	expect(show(sql`select * from t where ${[sql`a = 1`, sql`and b = 2`]}`)).toEqual([
		"select * from t where  a = 1 and b = 2",
		[],
	]);
	expect(show(sql`select ${new Array(2)}`)).toEqual(["select $1", [new Array(2)]]);
});

test("An in list of null or undefined throws, so that it doesn't match nothing without a word", async () => {
	expect(
		[
			() => sql`select 1 where x in ${sql(null as any)}`,
			() => sql`select 1 where x in ${sql(undefined as any)}`,
		].map((fn) => thrown(() => fn().text) instanceof TypeError),
	).toEqual([true, true]);
});

test("A join has the length of the items it kept", async () => {
	expect([sql`and`.join([sql`a`, false, sql`b`]).length, sql`and`.join([]).length]).toEqual([2, 0]);
});

test("Transform column names in helpers", async () => {
	const sql = postgres({ host: "localhost", port: 1, transform: { column: { to: snake_case } } });
	expect(show(sql`insert into x ${sql({ fooBar: 1 })}`)).toEqual([
		'insert into x ("foo_bar")values($1)',
		[1],
	]);
});

test("Transform undefined to null", async () => {
	const sql = postgres({ host: "localhost", port: 1, transform: { undefined: null } });
	expect(show(sql`select ${undefined}`)).toEqual(["select $1", [null]]);
});

test("Inspect hides text and parameters without debug", async () => {
	const x = util.inspect(sql`select ${"secret"} as x`);
	expect(x).toBe("Query {}");
});

test("Inspect shows text and parameters with debug", async () => {
	const sql = postgres({ host: "localhost", port: 1, debug: true });
	const x = util.inspect(sql`select ${"secret"} as x`);
	expect(x).toContain("secret");
	expect(x).toContain("select $1 as x");
});

test("Building does not run the query", async () => {
	let ran = false;
	const sql = postgres({ host: "localhost", port: 1, debug: () => (ran = true) });
	expect(sql`select 1`.text).toBe("select 1");
	await new Promise((r) => setTimeout(r, 10));
	expect(ran).toBe(false);
});
