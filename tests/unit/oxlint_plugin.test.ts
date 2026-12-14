import { describe, expect, it } from "vitest";
import { RuleTester } from "oxlint/plugins-dev";
import plugin from "../../oxlint_plugin.ts";

RuleTester.describe = describe;
RuleTester.it = (text, fn) =>
	// oxlint-disable-next-line vitest/valid-title -- each title is a case's code, which RuleTester gives
	it(text, () => {
		// RuleTester throws if the rule misbehaves; vitest wants an assertion too
		expect(fn).not.toThrow();
	});

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } }),
	rule = plugin.rules["declaration-order"];

/** @returns the error for a reference to `name`, whose declaration is below, on line `line` */
function above(name: string, line: number) {
	return {
		message: `${name} is declared below, on line ${line}: move its declaration up, or this code down`,
	};
}

tester.run("declaration-order", rule, {
	valid: [
		"function helper() {}\nfunction main() { helper(); }",
		// A function may call itself
		"function walk(n: number): number { return n ? walk(n - 1) : 0; }",
		// A type erases to nothing, and so does `export type`
		"type T = { a: Late };\nexport type { Late };\nlet x: Late | null = null;\nclass Late {}",
		// A list of exports evaluates nothing
		"export { late };\nconst late = 1;",
		// A local of a function is not a declaration of the module
		"function f() { const g = () => h(); function h() {} return g; }",
		// An import has no place in the order
		'function f() { return path; }\nimport path from "node:path";',
	],
	invalid: [
		{
			code: "function main() { helper(); }\nfunction helper() {}",
			errors: [above("helper", 2)],
		},
		// Even from a function that runs later
		{
			code: "const f = () => setTimeout(() => later());\nfunction later() {}",
			errors: [above("later", 2)],
		},
		// A value that a type assertion holds
		{
			code: "const x = y as number;\nconst y = 1;",
			errors: [above("y", 2)],
		},
		// Between the declarations of one statement
		{
			code: "const a = () => b(),\n\tb = () => 1;",
			errors: [above("b", 2)],
		},
		// A name that a destructuring declares
		{
			code: "function f() { return port; }\nconst { port } = { port: 1 };",
			errors: [above("port", 2)],
		},
		// A class that a class extends
		{
			code: "class A extends B {}\nclass B {}",
			errors: [above("B", 2)],
		},
	],
});
