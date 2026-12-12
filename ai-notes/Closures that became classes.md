On 2026-12-12 the user asked that every function which keeps state in its local variables, and returns an object whose members close over them, become a class with `#private` members (AGENTS.md's rule for classes). Each has its own commit, "Make … a class": Queue, Statements, Writer, Frames, Auth, cf.ts's Stream, Socket (which wrap() returned; the function that opens a socket is `open_socket()`), Types, Listen, Subscribe and its Stream, Pool, Connection.

## How, and what to check in a later conversion

"Codemod that turns a closure into a class.ts", in this directory, rewrote each reference by the declaration that TypeScript's checker resolves it to (`typescript5` has the compiler API; `typescript` 7 does not). Its header says how to run it, what it reports, and what it leaves to a person: the fields' types, the constructors and the docstrings were edited by hand afterwards. It converted Queue, Statements, Writer, Frames, Types, Listen, Pool and Connection as they were (after the arrow functions that its report asked for), and Auth, Subscribe and Subscribe's Stream after a rewrite by hand into a function that returns an object literal (Stream was nested in Subscribe; the commit says what it gets from its owner). cf.ts's Stream and Socket were written by hand. The script has been changed since, after its review: for the closures it converted, it still writes the same files. tsconfig.json includes ai-notes/, so that `pnpm typecheck` and `pnpm lint` keep the script working. Three hazards, which the script reports:

- A method used as a value loses its `this`. oxlint's `typescript/unbound-method` is on (through the `correctness` category) and catches it, also for `#private` methods. The fix is an arrow function that calls the method, or (for a listener that must be removed again) a field that holds an arrow function, as in Socket.
- A reference inside a nested `function`, or inside a method of an object literal, has another `this`: make the function an arrow function. The Lease in `Pool.#grant()` and the options of a COPY's stream are such objects.
- `this.#f()` on a field that holds a function gives the function the instance as its `this`. For a function of the application's, read the field into a local first, as Auth's `#password()` does.

Comments name a private member with its `#` (`#sent`, `#write()`). The older notes in this directory name the same functions and variables without it.

## Speed

On aclank (Node 26, medians of 8 interleaved runs), decefba06218 against the tree with every class: `select 1` from 200 callers on 10 connections, 260k → 376k queries a second; a query with three parameters, 230k → 321k; `sql.unsafe("select 1")`, 212k → 269k; reading 200,000-row results, 6.10M → 6.37M rows a second. Writer alone: 3.8M → 5.2M groups of Bind, Execute and Sync a second; Frames alone: 195M → 220M frames a second. xclank was too loaded to measure that day: the same code differed by a factor of 3 between runs.

## Left as they are

- `Postgres()` in src/index.ts: it returns `sql`, which is called as a tagged template, and its inner functions close over constants only.
- The Lease that `Pool.#grant()` makes: a class would need the pool's private methods.
- `attempt()` and `cancel()` in src/startup.ts, `largeObject()`, and the exchange constructors in src/connection.ts (plain records).

The methods of each class were reordered later: see "Order of the members in a class.md".

## What the work found

- src/cf.ts had no test. tests/cloudflare.test.ts runs it on a fake `cloudflare:sockets` module that connects with Node's net module. It does not cover TLS, or the entry point that package.json's `workerd` condition names.
- The default `options.timers` called the global `clearTimeout`, `setImmediate` and `clearImmediate` as methods of the timers object, which a runtime that checks the receiver refuses; they are wrapped now ("Call the global timer functions as plain functions, whoever calls ours").
- "A begin used again runs alone again" (tests/transactions.test.ts) could end while its last rollback was in flight, and failed under CPU contention with either form of Connection (7 of 60 runs with the closure). It waits for the pool to be idle now. Other tests that end right after an unsafe `begin` on a pool with `max` above 1 may have the same race.
- The reviews (`~/.ai-code-reviews/*/` for the ranges decefba062188..24eb4692d403, 24eb4692d403..c5db5dde4581, c53baaaa0c7f..cc042d118633 and for e0ee066186d1, which are the hashes before the commit messages were reworded) list many older problems in the converted code that nobody has acted on: Writer keeps a grown buffer after truncate(); Statements scans every entry to evict one, and its texts are evicted in insertion order; the Workers adapter can miss a close while it is paused; SCRAM does not apply SASLprep.
