// Usage, in the repository's top directory:
//
//	node "ai-notes/Codemod that turns a closure into a class.ts" FILE FUNCTION [--report]
//
// Turns the top-level function FUNCTION of FILE, which keeps state in its local variables and
// returns an object whose members close over that state, into a class of the same name, and
// writes FILE. With --report, it only prints what it found. It made the classes of
// "Closures that became classes.md", which also says what was done by hand afterwards.
//
// - A local variable or a parameter that an inner function reads becomes a #private field.
// - An inner function becomes a #private method.
// - A member of the returned object becomes a public member.
// - The other statements become the constructor.
// - In comments, `name()` of a private method becomes `#name()`, and a private field's name in
//   backticks gets its `#`.
//
// Each reference is rewritten by the declaration that the type checker resolves it to, not by its
// name, so a local that has the name of a state variable stays a local. The script prints what it
// can't decide, for a person to fix before or after it runs:
//
// - "method used as a value": the method loses its `this`; wrap it in an arrow function.
// - "reference inside a function with its own `this`": a nested `function`, or a method of an
//   object literal; make it an arrow function first.
// - "call of a function held in a field": the function gets the instance as its `this`; for a
//   function of the application's, read the field into a local first.
// - every comment that it changed, since a name may mean something else in a comment.
//
// What it leaves to a person: the type of a field that the constructor assigns is printed as the
// checker infers it, which is often long (name the type); `new` at the call sites, and
// `ReturnType<typeof FUNCTION>` in types; the docstrings of the class and of its constructor (the
// function's own docstring stays above the class); and oxfmt.
//
// It handles a function declared at the top level of the file that returns an object literal,
// or a variable that holds one. For anything else (a function that returns a function, a closure
// nested in another), first bring it to that shape by hand.
//
// It needs the compiler API of TypeScript 5 (the package `typescript5`), which TypeScript 7 does
// not have.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript5";

const [file_arg, fn_name, ...flags] = process.argv.slice(2),
	report_only = flags.includes("--report"),
	file = path.resolve(file_arg),
	root = path.resolve(import.meta.dirname, "..");

const config = ts.parseJsonConfigFileContent(
	ts.readConfigFile(root + "/tsconfig.json", (x) => ts.sys.readFile(x)).config,
	ts.sys,
	root,
);
const program = ts.createProgram([file], config.options),
	checker = program.getTypeChecker(),
	sf = program.getSourceFile(file)!,
	text = sf.text;

const F = sf.statements.find(
	(s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === fn_name,
);
if (!F || !F.body) {
	throw new Error("no top-level function " + fn_name);
}
const body = F.body;

const notes: string[] = [];
/** Records something for a person to look at, with the line of `node`. */
function note(node: ts.Node, what: string) {
	const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart());
	notes.push(
		`${line + 1}:${character + 1} ${what}: ${node.getText().slice(0, 60).replace(/\s+/g, " ")}`,
	);
}

type Member = {
	name: string;
	kind: "param" | "var" | "function" | "self";
	/** Whether the class exposes it without the # */
	public: boolean;
	/** Whether it becomes a field (a variable or a parameter that only the constructor reads stays a local) */
	field: boolean;
	/** Whether it was declared with const (or is a parameter that is not assigned) */
	constant: boolean;
};
const members = new Map<ts.Symbol, Member>();

/** Adds each name that `name` binds as a member. */
function bind(name: ts.BindingName, kind: Member["kind"], constant: boolean) {
	if (ts.isIdentifier(name)) {
		members.set(checker.getSymbolAtLocation(name)!, {
			name: name.text,
			kind,
			public: false,
			field: false,
			constant,
		});
		return;
	}
	for (const e of name.elements) {
		if (ts.isBindingElement(e)) {
			bind(e.name, kind, constant);
		}
	}
}

for (const p of F.parameters) {
	bind(p.name, "param", true);
}

// The object that the function returns: a literal in the return statement, or the initializer of
// the variable that the return statement names.
let self_literal: ts.ObjectLiteralExpression | null = null,
	self_decl: ts.VariableDeclaration | null = null;
const returned = body.statements.find(ts.isReturnStatement);
if (!returned || !returned.expression) {
	throw new Error("no return statement at the top level of " + fn_name);
}
for (const s of body.statements) {
	if (ts.isVariableStatement(s)) {
		const constant = !!(s.declarationList.flags & ts.NodeFlags.Const);
		for (const d of s.declarationList.declarations) {
			bind(d.name, "var", constant);
			if (
				ts.isIdentifier(returned.expression) &&
				ts.isIdentifier(d.name) &&
				d.name.text === returned.expression.text
			) {
				if (!d.initializer || !ts.isObjectLiteralExpression(d.initializer)) {
					throw new Error("the returned variable is not an object literal");
				}
				self_decl = d;
				self_literal = d.initializer;
				members.get(checker.getSymbolAtLocation(d.name)!)!.kind = "self";
			}
		}
	} else if (ts.isFunctionDeclaration(s)) {
		if (s.name) {
			bind(s.name, "function", true);
		}
	} else if (s.pos > returned.pos) {
		note(s, "statement after the return");
	}
}
if (ts.isObjectLiteralExpression(returned.expression)) {
	self_literal = returned.expression;
}
if (!self_literal) {
	throw new Error("the function does not return an object literal, or a variable that holds one");
}
const literal = self_literal;

// The members that the returned object exposes under their own name
for (const p of literal.properties) {
	if (ts.isShorthandPropertyAssignment(p)) {
		const m = members.get(checker.getShorthandAssignmentValueSymbol(p)!);
		if (m) {
			m.public = true;
			m.field = true;
		} else {
			note(p, "shorthand property that is not a member");
		}
	} else if (ts.isSpreadAssignment(p)) {
		note(p, "spread in the returned object");
	}
}

/** @returns the member that the identifier `id` refers to, if it refers to one (and is not its declaration) */
function member_of(id: ts.Identifier) {
	const parent = id.parent;
	if (
		(ts.isPropertyAccessExpression(parent) && parent.name === id) ||
		(ts.isPropertyAssignment(parent) && parent.name === id) ||
		(ts.isQualifiedName(parent) && parent.right === id) ||
		((ts.isMethodDeclaration(parent) ||
			ts.isGetAccessor(parent) ||
			ts.isSetAccessor(parent) ||
			ts.isPropertySignature(parent) ||
			ts.isMethodSignature(parent) ||
			ts.isBindingElement(parent)) &&
			(parent as { propertyName?: ts.Node; name: ts.Node }).name === id &&
			!ts.isBindingElement(parent)) ||
		(ts.isBindingElement(parent) && parent.propertyName === id)
	) {
		return null;
	}
	const symbol = ts.isShorthandPropertyAssignment(parent)
		? checker.getShorthandAssignmentValueSymbol(parent)
		: checker.getSymbolAtLocation(id);
	const m = symbol && members.get(symbol);
	if (!m) {
		return null;
	}
	// The declaration itself
	if (
		(ts.isVariableDeclaration(parent) ||
			ts.isParameter(parent) ||
			ts.isFunctionDeclaration(parent) ||
			ts.isBindingElement(parent)) &&
		(parent as { name: ts.Node }).name === id
	) {
		return null;
	}
	return m;
}

const is_function_like = (n: ts.Node) =>
	ts.isFunctionDeclaration(n) ||
	ts.isFunctionExpression(n) ||
	ts.isArrowFunction(n) ||
	ts.isMethodDeclaration(n) ||
	ts.isGetAccessor(n) ||
	ts.isSetAccessor(n) ||
	ts.isConstructorDeclaration(n);

/**
 * @returns where the reference `id` sits: "ctor" (directly in a statement of the function's own
 *   body), "closure" (inside a function that will have the instance as its `this`), or "foreign"
 *   (inside a function with a `this` of its own)
 */
function context(id: ts.Node): "ctor" | "closure" | "foreign" {
	let inside_function = false;
	for (let n = id.parent; n && n !== F; n = n.parent) {
		if (!is_function_like(n)) {
			continue;
		}
		// An inner function becomes a method, and so does a member of the returned object
		if (n.parent === body || (n.parent === literal && !ts.isArrowFunction(n))) {
			return "closure";
		}
		if (ts.isPropertyAssignment(n.parent) && n.parent.parent === literal) {
			return "closure";
		}
		if (!ts.isArrowFunction(n)) {
			return "foreign";
		}
		inside_function = true;
	}
	return inside_function ? "closure" : "ctor";
}

// First pass: which variables and parameters must be fields, and what needs a person
const references: { id: ts.Identifier; m: Member; where: ReturnType<typeof context> }[] = [];
function visit(n: ts.Node) {
	if (n.kind === ts.SyntaxKind.ThisKeyword) {
		note(n, "the function already uses `this`");
	}
	if (ts.isIdentifier(n)) {
		if (n.text === "arguments") {
			note(n, "`arguments`");
		}
		const m = member_of(n);
		if (m) {
			const where = context(n);
			references.push({ id: n, m, where });
			if (where !== "ctor" && (m.kind === "var" || m.kind === "param")) {
				m.field = true;
			}
			if (where === "foreign") {
				note(n, "reference inside a function with its own `this`");
			}
			if (m.kind === "function") {
				const p = n.parent;
				if (
					!(ts.isCallExpression(p) && p.expression === n) &&
					!ts.isShorthandPropertyAssignment(p)
				) {
					note(n, "method used as a value");
				} else if (ts.isShorthandPropertyAssignment(p) && p.parent !== literal) {
					note(n, "method used as a value (shorthand)");
				}
			}
			if (
				(m.kind === "var" || m.kind === "param") &&
				ts.isCallExpression(n.parent) &&
				n.parent.expression === n &&
				where !== "ctor"
			) {
				note(n, "call of a function held in a field (it gets the instance as `this`)");
			}
			if (ts.isTypeQueryNode(n.parent)) {
				note(n, "`typeof` of a member in a type");
			}
			if (
				m.kind === "param" &&
				ts.isBinaryExpression(n.parent) &&
				n.parent.left === n &&
				n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
			) {
				note(n, "assignment to a parameter");
			}
		}
	}
	ts.forEachChild(n, visit);
}
for (const p of F.parameters) {
	if (p.initializer) {
		visit(p.initializer);
	}
}
visit(body);
// A variable that the constructor's code changes is a field wherever it is read
for (const m of members.values()) {
	if (m.kind === "function" || m.kind === "self") {
		m.field = true;
	}
}

/** @returns the expression that reads member `m` from a place of kind `where` */
function access(m: Member, where: "ctor" | "closure" | "foreign") {
	if (m.kind === "self") {
		return "this";
	}
	if (!m.field || (m.kind === "param" && where === "ctor")) {
		return m.name;
	}
	return (m.public ? "this." : "this.#") + m.name;
}

const edits: { pos: number; end: number; text: string }[] = [];
for (const { id, m, where } of references) {
	if (ts.isShorthandPropertyAssignment(id.parent)) {
		if (id.parent.parent === literal) {
			continue;
		}
		const to = access(m, where);
		if (to !== m.name) {
			edits.push({ pos: id.getStart(), end: id.end, text: m.name + ": " + to });
		}
		continue;
	}
	const to = access(m, where);
	if (to !== m.name) {
		edits.push({ pos: id.getStart(), end: id.end, text: to });
	}
}
// Comments name members too: `name()` for a function, and a name in backticks for a variable.
// Each change is printed, for a person to read: a name may mean something else in a comment.
const comment_changes: string[] = [];
{
	const module_names = new Set<string>();
	for (const s of sf.statements) {
		if (ts.isFunctionDeclaration(s) && s.name && s !== F) {
			module_names.add(s.name.text);
		} else if (ts.isVariableStatement(s)) {
			for (const d of s.declarationList.declarations) {
				if (ts.isIdentifier(d.name)) {
					module_names.add(d.name.text);
				}
			}
		}
	}
	const private_functions = new Set<string>(),
		private_fields = new Set<string>();
	for (const m of members.values()) {
		if (m.public || m.kind === "self" || !m.field) {
			continue;
		}
		if (m.kind === "function") {
			private_functions.add(m.name);
		} else if (m.kind === "var") {
			// Not a parameter: `options.x` in a comment is about the option
			private_fields.add(m.name);
		}
	}
	const ranges = new Map<number, number>();
	const gather = (n: ts.Node) => {
		for (const r of ts.getLeadingCommentRanges(text, n.getFullStart()) || []) {
			ranges.set(r.pos, r.end);
		}
		for (const r of ts.getTrailingCommentRanges(text, n.getEnd()) || []) {
			ranges.set(r.pos, r.end);
		}
		n.getChildren().forEach(gather);
	};
	gather(sf);
	for (const [pos, end] of ranges) {
		const comment = text.slice(pos, end),
			inside = pos >= F.getStart() && end <= F.end;
		const add = (index: number, name: string, why: string) => {
			const at = pos + index,
				{ line } = sf.getLineAndCharacterOfPosition(at),
				whole = text.split("\n")[line].trim();
			if (module_names.has(name)) {
				comment_changes.push(`${line + 1} SKIPPED (also a module-level name) ${name}: ${whole}`);
				return;
			}
			edits.push({ pos: at, end: at + name.length, text: "#" + name });
			comment_changes.push(`${line + 1}${inside ? "" : " OUTSIDE"} ${why} ${name}: ${whole}`);
		};
		for (const m of comment.matchAll(/(?<![\w.#$])([A-Za-z_]\w*)(?=\(\))/g)) {
			if (private_functions.has(m[1])) {
				add(m.index, m[1], "call");
			}
		}
		for (const m of comment.matchAll(/(?<=`)([A-Za-z_]\w*)(?=[`.[ ])/g)) {
			if (private_fields.has(m[1])) {
				if (inside) {
					add(m.index, m[1], "field");
				} else {
					const { line } = sf.getLineAndCharacterOfPosition(pos + m.index);
					comment_changes.push(
						`${line + 1} CANDIDATE (outside the function, unchanged) ${m[1]}: ${text.split("\n")[line].trim()}`,
					);
				}
			}
		}
	}
}
edits.sort((a, b) => a.pos - b.pos);

/** @returns the source text from `pos` to `end`, with the references in it rewritten */
function render(pos: number, end: number) {
	let out = "",
		at = pos;
	for (const e of edits) {
		if (e.pos < pos || e.end > end) {
			continue;
		}
		out += text.slice(at, e.pos) + e.text;
		at = e.end;
	}
	return out + text.slice(at, end);
}

/** @returns whether the code from `pos` to `end` reads a member (so it can't be a field's initializer) */
function depends(n: ts.Node) {
	return references.some((r) => r.id.pos >= n.pos && r.id.end <= n.end);
}

const type_of = (n: ts.Node) =>
	checker.typeToString(
		checker.getTypeAtLocation(n),
		n,
		ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
	);

/** @returns the comments before `n`, each on its own line */
const comments = (pos: number, start: number) => {
	const c = render(pos, start).trim();
	return c ? c + "\n" : "";
};

const fields: string[] = [],
	ctor: string[] = [],
	publics: string[] = [],
	methods: string[] = [];

/** @returns `p` (a property of the returned object) as a class member */
function public_member(p: ts.ObjectLiteralElementLike) {
	const lead = comments(p.pos, p.getStart());
	if (ts.isShorthandPropertyAssignment(p)) {
		const m = members.get(checker.getShorthandAssignmentValueSymbol(p)!);
		if (!m) {
			fields.push(`${lead}${p.name.text} = ${p.name.text};`);
		}
		return;
	}
	if (ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) {
		publics.push(lead + render(p.getStart(), p.end));
		return;
	}
	if (!ts.isPropertyAssignment(p)) {
		note(p, "member of the returned object that the script can't convert");
		return;
	}
	const name = p.name.getText(),
		init = p.initializer;
	if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
		const is_async = init.modifiers?.some((x) => x.kind === ts.SyntaxKind.AsyncKeyword)
				? "async "
				: "",
			params = render(init.parameters.pos, init.parameters.end),
			type_params = init.typeParameters
				? "<" + render(init.typeParameters.pos, init.typeParameters.end) + ">"
				: "",
			returns = init.type ? ": " + render(init.type.pos, init.type.end) : "",
			block = ts.isBlock(init.body)
				? render(init.body.getStart(), init.body.end)
				: "{\nreturn " + render(init.body.getStart(), init.body.end) + ";\n}";
		publics.push(`${lead}${is_async}${name}${type_params}(${params})${returns} ${block}`);
		return;
	}
	if (depends(init)) {
		fields.push(`${lead}${name}: ${type_of(init)};`);
		ctor.push(`this.${name} = ${render(init.getStart(), init.end)};`);
	} else {
		fields.push(`${lead}${name} = ${render(init.getStart(), init.end)};`);
	}
}

// The parameters that inner functions read
for (const p of F.parameters) {
	// The type as the parameter's annotation writes it, where it has one
	const written = (name: ts.Identifier) => {
		if (name === p.name && p.type) {
			return p.type.getText();
		}
		if (p.type && ts.isTypeLiteralNode(p.type) && name.parent.parent === p.name) {
			const key = ((name.parent as ts.BindingElement).propertyName || name).getText(),
				member = p.type.members.find(
					(x): x is ts.PropertySignature => ts.isPropertySignature(x) && x.name.getText() === key,
				);
			if (member && member.type && !member.questionToken) {
				return member.type.getText();
			}
		}
		return type_of(name);
	};
	const add = (name: ts.BindingName) => {
		if (ts.isIdentifier(name)) {
			const m = members.get(checker.getSymbolAtLocation(name)!)!;
			if (m.field) {
				fields.push(`readonly #${m.name}: ${written(name)};`);
				ctor.push(`this.#${m.name} = ${m.name};`);
			}
			return;
		}
		for (const e of name.elements) {
			if (ts.isBindingElement(e)) {
				add(e.name);
			}
		}
	};
	add(p.name);
}

for (const s of body.statements) {
	if (ts.isFunctionDeclaration(s)) {
		const lead = comments(s.pos, s.getStart()),
			is_async = s.modifiers?.some((x) => x.kind === ts.SyntaxKind.AsyncKeyword) ? "async " : "",
			star = s.asteriskToken ? "*" : "",
			m = members.get(checker.getSymbolAtLocation(s.name!)!)!;
		methods.push(
			`${lead}${is_async}${star}${m.public ? "" : "#"}${m.name}${render(s.name!.end, s.end)}`,
		);
		continue;
	}
	if (ts.isReturnStatement(s)) {
		if (s.expression === literal) {
			literal.properties.forEach(public_member);
		}
		continue;
	}
	if (!ts.isVariableStatement(s)) {
		ctor.push(comments(s.pos, s.getStart()) + render(s.getStart(), s.end));
		continue;
	}
	const keyword = s.declarationList.flags & ts.NodeFlags.Const ? "const" : "let";
	s.declarationList.declarations.forEach((d, i) => {
		// The first declarator's comments may come before the keyword
		const lead =
			(i === 0 ? comments(s.pos, s.getStart()) : "") +
			comments(i === 0 ? s.declarationList.getStart() + keyword.length : d.pos, d.name.getStart());
		if (d === self_decl) {
			literal.properties.forEach(public_member);
			return;
		}
		const type = d.type ? ": " + render(d.type.getStart(), d.type.end) : "",
			init = d.initializer ? render(d.initializer.getStart(), d.initializer.end) : null;
		if (!ts.isIdentifier(d.name)) {
			// A destructuring: the constructor keeps it, and copies what must be a field
			ctor.push(`${lead}${keyword} ${d.name.getText()}${type} = ${init};`);
			const copy = (name: ts.BindingName) => {
				if (ts.isIdentifier(name)) {
					const m = members.get(checker.getSymbolAtLocation(name)!)!;
					if (m.field) {
						fields.push(
							`${m.constant ? "readonly " : ""}${m.public ? "" : "#"}${m.name}: ${type_of(name)};`,
						);
						ctor.push(`${access(m, "closure")} = ${m.name};`);
					}
					return;
				}
				for (const e of name.elements) {
					if (ts.isBindingElement(e)) {
						copy(e.name);
					}
				}
			};
			copy(d.name);
			return;
		}
		const m = members.get(checker.getSymbolAtLocation(d.name)!)!;
		if (!m.field) {
			ctor.push(`${lead}${keyword} ${m.name}${type}${init === null ? "" : " = " + init};`);
			return;
		}
		const readonly = m.constant ? "readonly " : "",
			name = (m.public ? "" : "#") + m.name;
		if (init === null) {
			fields.push(`${lead}${readonly}${name}${type || ": " + type_of(d.name)};`);
			note(d, "field without an initializer");
		} else if (depends(d.initializer!)) {
			fields.push(`${lead}${readonly}${name}${type || ": " + type_of(d.name)};`);
			ctor.push(`${access(m, "closure")} = ${init};`);
		} else {
			fields.push(`${lead}${readonly}${name}${type} = ${init};`);
		}
	});
}

if (F.type) {
	note(F.type, "the function's return type is dropped");
}

console.error(notes.join("\n"));
console.error(comment_changes.map((x) => "comment " + x).join("\n"));
console.error(`${comment_changes.length} comment changes`);
console.error(
	`${members.size} members: ` +
		`${[...members.values()].filter((m) => m.kind === "function").length} methods, ` +
		`${fields.length} fields, ${references.length} references`,
);
if (report_only) {
	process.exit(0);
}

const modifiers = (F.modifiers || []).map((m) => m.getText()).join(" "),
	type_params = F.typeParameters
		? "<" + text.slice(F.typeParameters.pos, F.typeParameters.end) + ">"
		: "",
	params = render(F.parameters.pos, F.parameters.end),
	out =
		`${modifiers ? modifiers + " " : ""}class ${fn_name}${type_params} {\n` +
		fields.join("\n") +
		`\n\nconstructor(${params}) {\n` +
		ctor.join("\n") +
		"\n}\n\n" +
		publics.join("\n\n") +
		(publics.length ? "\n\n" : "") +
		methods.join("\n\n") +
		"\n}";

fs.writeFileSync(file, render(0, F.getStart()) + out + render(F.end, text.length));
