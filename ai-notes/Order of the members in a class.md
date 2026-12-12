On 2026-12-12 the user asked that the methods of the classes be topologically sorted, with the main ones toward the bottom. Commits 8fe1a7997d2b..78aefdd2601e (one for each class; only members moved) put each member of every class in src/ below the members that it calls directly.

- A call that runs later, from a callback (a timer, a promise's handler, a listener, a microtask, a method of a Lease), may point down. That breaks every cycle: Connection's `#settle_soon()` → `#settle()` (a microtask); Pool's `#connect()` → `#opened()` and `#failed()`, `#watch()` → `#tick()`, and the Lease of `#grant()` → `query()` and `#onready()`; Listen's `#connection()` → `#relisten()` (the onclose of the listener connection). Through direct calls alone, no class has a cycle.
- The fields and the constructor stay at the top, although the constructors of cf.ts's Stream, of Socket and of Types call methods directly.
- Getters, and small public methods that call no other member, stay at the top; the other public methods go last.
- Pool and Connection follow themes, which their commit messages list.
- A comment above a group of members keeps the group together: Socket's four listener fields, and cf.ts's `#written` and `#fail`.

The script that checked and wrote the orders read the references as `this.x` and `#x` with TypeScript's compiler API (`typescript5`), counted a reference inside a nested function as deferred, and compared each file with HEAD to prove that only members moved. It was not kept.
