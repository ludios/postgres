On 2026-12-13 the user asked that the top-level declarations of each module in src/ be sorted as the members of the classes were (see Order of the members in a class.md): the helpers on top, and the main declarations at the bottom. Commits 9241b88e6bec..1bf237c3c275 (one for each file) only move statements, and .git-blame-ignore-revs lists them, with 09651670dacd, which moved two stranded docstrings back above their functions.

The rule: each top-level declaration is below every declaration of its file that its code names as a value, even from inside a callback (which the rule for members allows to point down). A name in a type doesn't count, and the types mostly stayed where they were. `node "ai-notes/Check the order of the top-level declarations.ts" src/*.ts` prints each reference that breaks the rule. It should print only the references in these cycles, each of which has one reference that must point down:

- build.ts: the text of a value may hold other values, so fragment() calls stringify(), and joined(), values_builder(), update() and call() call part().
- index.ts: Listen calls Postgres() to make the pool of its listener connection.
- types.ts: the default serializer, `string`, calls serialize_array(), whose default serializer of an element is `string`.

Many orders keep the rule. The commits moved a caller down below what it uses, or a helper up above its first user, whichever moved less and kept related declarations together. The default export of index.ts and cf.ts, and the statements after it that run code (Object.assign(), throw_on_casing_transforms()), went to the bottom.

log.ts, large.ts and result.ts already kept the rule. Nobody has sorted tests/.

oxlint's no-use-before-define can't enforce the rule: it checks every scope, so it also flags the 55 inner functions in src/ (at 1bf237c3c275) that are called in their enclosing function above their declarations.

`git blame --ignore-revs-file .git-blame-ignore-revs` still gives many moved lines to the commits that moved them (218 lines of src/index.ts to 1bf237c3c275, 332 of src/pool.ts to 5ca9719f4e82), as git matches an ignored commit's lines only within each hunk; `-M -C` barely helps.
