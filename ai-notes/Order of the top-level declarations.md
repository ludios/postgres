On 2026-12-13 the user asked that the top-level declarations of each module in src/ be sorted as the members of the classes were (see Order of the members in a class.md): the helpers on top, and the main declarations at the bottom. The 13 commits from 9241b88e6bec to 1bf237c3c275, both included (one for each file), and 87b264363e63 only move statements; .git-blame-ignore-revs lists them, with 09651670dacd, which moved two stranded docstrings back above their functions.

The rule: each top-level declaration is below every declaration of its file that its code names as a value, even from inside a callback (which the rule for members allows to point down). A name in a type doesn't count, nor a name in an `export { ... }` list; the types mostly stayed where they were. The lint rule local/declaration-order (oxlint_plugin.ts, a JS plugin of oxlint's, which are alpha) enforces it in src/. A comment disables it at the six references in cycles, which have to point down:

- build.ts: the text of a value may hold other values, so fragment() calls stringify(), and joined(), values_builder(), update() and call() call part().
- index.ts: Listen calls Postgres() to make the pool of its listener connection.

types.ts had a cycle too, until f9a6b6f87b26 dropped the default serializer of serialize_array(), which no caller used.

Many orders keep the rule. The commits moved a caller down below what it uses, or a helper up above its first user, whichever moved less and kept related declarations together. The default export of index.ts and cf.ts, and the statements after it that run code (Object.assign(), throw_on_casing_transforms()), went to the bottom.

log.ts, large.ts and result.ts already kept the rule. tests/ hasn't been sorted.

oxlint's built-in no-use-before-define checks every scope, so it can't enforce the rule: in src/ at 1bf237c3c275, it gave 55 diagnostics, most of them for inner functions that are called in their enclosing function above their declarations.

With git 2.56.1 and diff.algorithm=histogram, `git blame --ignore-revs-file .git-blame-ignore-revs` still gives many moved lines to the commits that moved them: 218 lines of src/index.ts to 1bf237c3c275 (278 with git's default diff algorithm).

The reviews of these commits (`~/.ai-code-reviews/*/7a76920611458d0f4ece573ca2a78cd2ffa4460d..0385e873d1e903e41bc13bb367bbe327ec374439`) list older problems that nobody has acted on: protocol.ts's error() and row_description() loop forever on a field that lacks its NUL; types.ts's parse_array() loops forever on a malformed array text; postgres({ host: "," }) throws a TypeError from parse_options(), as the host list is empty; MAX_PARAMETERS_EXCEEDED says that 65534 was exceeded when a query has exactly 65534 parameters; and the review "gpt-6.2-sol+text" lists about 40 comments that misdescribe the code.
