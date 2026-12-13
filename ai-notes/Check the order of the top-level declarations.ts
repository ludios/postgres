// Usage, in the repository's top directory:
//
//	node "ai-notes/Check the order of the top-level declarations.ts" FILE...
//
// Prints each reference from a top-level statement of FILE to a declaration below it in FILE, and
// exits with status 1 if it printed any. "Order of the top-level declarations.md" says why the
// declarations are in this order, and which references point down on purpose.
//
// A name in a type isn't a reference. Each name is resolved by the type checker, so a local that
// has the name of a top-level declaration isn't a reference either. Each reference is printed
// with when it is evaluated: "at load" (as the module loads, as in a const's initializer), "in
// body" (in the body of the function or class that the statement declares), or "in callback" (in
// a function inside that body).

import path from "node:path";
import ts from "typescript5";

type When = "at load" | "in body" | "in callback";

/**
 * @param node - an identifier in the code of a top-level statement
 * @returns the symbol that `node` names, if it names one: for `{ x }`, the variable `x`, not the
 *   property; for `export { x }`, the local `x`
 */
function symbol_of(checker: ts.TypeChecker, node: ts.Identifier) {
	const parent = node.parent;
	if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
		return checker.getShorthandAssignmentValueSymbol(parent);
	}
	if (ts.isExportSpecifier(parent)) {
		return checker.getExportSpecifierLocalTargetSymbol(parent);
	}
	return checker.getSymbolAtLocation(node);
}

/**
 * @returns the index (in `sf.statements`) of the statement that makes each value declaration of
 *   `sf`'s top level, by the declaration's node
 */
function owners(sf: ts.SourceFile) {
	const owner = new Map<ts.Node, number>();
	sf.statements.forEach((s, i) => {
		if (ts.isVariableStatement(s)) {
			for (const d of s.declarationList.declarations) {
				owner.set(d, i);
			}
		} else if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) {
			owner.set(s, i);
		}
	});
	return owner;
}

/** @returns whether `node` is a static member of a class */
function is_static(node: ts.Node) {
	return (
		ts.canHaveModifiers(node) &&
		(ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
	);
}

/**
 * Calls `found` with each identifier in the code of `statement` that may be a reference.
 * @param found - called with the identifier, and when it is evaluated
 */
function walk(statement: ts.Statement, found: (id: ts.Identifier, when: When) => void) {
	const visit = (node: ts.Node, depth: number) => {
		// The `extends` of a class is an ExpressionWithTypeArguments, which is a value
		const in_type = ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node);
		if (
			in_type ||
			ts.isImportDeclaration(node) ||
			ts.isInterfaceDeclaration(node) ||
			ts.isTypeAliasDeclaration(node) ||
			(ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword)
		) {
			return;
		}
		if (ts.isIdentifier(node)) {
			found(node, depth === 0 ? "at load" : depth === 1 ? "in body" : "in callback");
			return;
		}

		if (ts.isPropertyDeclaration(node) && !is_static(node)) {
			// The initializer of an instance property is evaluated when an instance is made
			ts.forEachChild(node, (child) =>
				visit(child, child === node.initializer ? depth + 1 : depth),
			);
			return;
		}

		// A function's parameters and body are evaluated when it is called
		const inner = ts.isFunctionLike(node) ? depth + 1 : depth;
		ts.forEachChild(node, (child) => visit(child, inner));
	};
	visit(statement, 0);
}

/**
 * @param id - an identifier in `statement`
 * @returns the name of what `statement` declares: of the variable whose initializer has `id`, for a
 *   statement that declares several; "line N" for a statement that declares nothing
 */
function name_of(sf: ts.SourceFile, statement: ts.Statement, id: ts.Identifier) {
	if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
		return statement.name.text;
	}
	for (let n: ts.Node = id; n !== statement; n = n.parent) {
		if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
			return n.name.text;
		}
	}
	return "line " + (sf.getLineAndCharacterOfPosition(statement.getStart()).line + 1);
}

/**
 * Prints the references of `sf` that point down.
 * @returns how many it printed
 */
function check(checker: ts.TypeChecker, sf: ts.SourceFile, root: string) {
	const owner = owners(sf),
		rank: Record<When, number> = { "in callback": 0, "in body": 1, "at load": 2 },
		line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
	let printed = 0;
	sf.statements.forEach((statement, i) => {
		// The first reference to each declaration below, and the earliest time that it is evaluated
		const below = new Map<number, { id: ts.Identifier; when: When }>();
		walk(statement, (id, when) => {
			const declaration = symbol_of(checker, id)?.valueDeclaration,
				j = declaration && owner.get(declaration);
			if (j === undefined || j <= i) {
				return;
			}
			const seen = below.get(j);
			if (!seen) {
				below.set(j, { id, when });
			} else if (rank[when] > rank[seen.when]) {
				seen.when = when;
			}
		});
		for (const [j, { id, when }] of below) {
			const target = sf.statements[j];
			console.error(
				`${path.relative(root, sf.fileName)}:${line(id)}: ${name_of(sf, statement, id)} refers to ` +
					`${id.text} (line ${line(target)}), ${when}`,
			);
			printed++;
		}
	});
	return printed;
}

function main() {
	const files = process.argv.slice(2).map((x) => path.resolve(x));
	if (!files.length) {
		throw new Error("Usage: node CHECKER FILE...");
	}

	const root = path.resolve(import.meta.dirname, ".."),
		config = ts.parseJsonConfigFileContent(
			ts.readConfigFile(root + "/tsconfig.json", (x) => ts.sys.readFile(x)).config,
			ts.sys,
			root,
		),
		program = ts.createProgram(files, config.options),
		checker = program.getTypeChecker();

	let printed = 0;
	for (const file of files) {
		const sf = program.getSourceFile(file);
		if (!sf) {
			throw new Error(file + " can't be read as a source file");
		}
		printed += check(checker, sf, root);
	}
	process.exitCode = printed ? 1 : 0;
}

main();
