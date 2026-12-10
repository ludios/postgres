import { expect, test } from "vitest";
import { parse_event } from "../../src/subscribe.ts";

test("A subscribe pattern is read part by part, each optional", async () => {
	expect(
		[
			"*",
			"",
			"insert",
			"INSERT:users",
			"*:users",
			":users",
			"users",
			"s.t",
			"update:users=1",
			"update:public.users=1",
			"users=1",
		].map(parse_event),
	).toEqual([
		"*",
		"*",
		"insert",
		"insert:public.users",
		"*:public.users",
		"*:public.users",
		"*:public.users",
		"*:s.t",
		"update:public.users=1",
		"update:public.users=1",
		"*:public.users=1",
	]);
});

test("A table named like an operation, or of one letter, is a table", async () => {
	expect(["deleted_items", "inserts", "t", "insert:t"].map(parse_event)).toEqual([
		"*:public.deleted_items",
		"*:public.inserts",
		"*:public.t",
		"insert:public.t",
	]);
});
