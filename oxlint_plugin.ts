// This project's own rules for oxlint, which .oxlintrc.json loads as the plugin "local". Oxlint's
// JS plugins are alpha: a release of oxlint may change their API without a major version.

import type { RuleTester } from "oxlint/plugins-dev";

// oxlint doesn't export the types of a plugin, but RuleTester takes a rule
type Rule = Parameters<RuleTester["run"]>[1];
type Context = Parameters<Extract<Rule, { create: unknown }>["create"]>[0];
type Variable = ReturnType<Context["sourceCode"]["getScope"]>["variables"][number];
/** A reference, with the getter that oxlint has (as TypeScript-ESLint does), but doesn't type */
type Reference = Variable["references"][number] & { readonly isValueReference: boolean };

/**
 * @param variable - a variable of the module's top level
 * @returns where `variable` is declared: the name in its declaration, if it is a `const`, `let`,
 *   `var`, function or class (an import has no place in the order)
 */
function declared(variable: Variable) {
	const definition = variable.defs.find(
		(d) => d.type === "Variable" || d.type === "FunctionName" || d.type === "ClassName",
	);
	return definition?.name;
}

/**
 * Reports each reference to a declaration of the module's top level that comes before the
 * declaration, so that each declaration is below the declarations that its code uses; a recursion
 * disables the rule where it must refer down. A reference counts even in a function that runs
 * later, but not in a type, nor in an `export { ... }` list: neither evaluates anything there.
 */
const declaration_order: Rule = {
	meta: {
		type: "suggestion",
		docs: { description: "Put each top-level declaration below the declarations that it uses" },
		messages: {
			above:
				"{{name}} is declared below, on line {{line}}: move its declaration up, or this code down",
		},
	},
	create(context) {
		return {
			"Program:exit"(program) {
				const global = context.sourceCode.getScope(program),
					module = global.childScopes.find((s) => s.type === "module") ?? global;
				for (const variable of module.variables) {
					const name = declared(variable);
					if (!name) {
						continue;
					}
					for (const reference of variable.references as Reference[]) {
						const id = reference.identifier;
						if (
							id.start < name.start &&
							reference.isValueReference &&
							id.parent?.type !== "ExportSpecifier"
						) {
							context.report({
								node: id,
								messageId: "above",
								data: { name: variable.name, line: String(name.loc.start.line) },
							});
						}
					}
				}
			},
		};
	},
};

export default {
	meta: { name: "local" },
	rules: { "declaration-order": declaration_order },
};
