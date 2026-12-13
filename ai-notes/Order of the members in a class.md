On 2026-12-12 the user asked that the methods of the classes be topologically sorted, with the main ones toward the bottom. Commits 8fe1a7997d2b..78aefdd2601e (one for each class), 5a33b6010eb9 and 7f3c8e10744f only move members, and .git-blame-ignore-revs lists them. They put each member of every class in src/ below the members that it calls directly.

- A call through a callback (a timer, a promise's handler, a listener, a microtask, a method of a Lease, a handler that the constructor gives the socket or Frames) may point down, even when the callback runs before the caller returns, as when Connection's `#unpause()` resumes Frames, which calls `#frame()`. That breaks every cycle: Connection's `#settle_soon()` → `#settle()` (a microtask); Pool's `#connect()` → `#opened()` and `#failed()`, `#watch()` → `#tick()`, and the Lease of `#grant()` → `query()` and `#onready()`; Listen's `#connection()` → `#relisten()` (the onclose of the listener connection). Through direct calls alone, no class has a cycle.
- A dispatcher goes below the handlers that it calls through a callback: Connection's `#frame()`, and subscribe.ts Stream's `#data()`, which calls `#begin()`, `#commit()` and `#change()` through the handlers that it gives `parse()`.
- The constructor stays at the top, below the fields that hold data (a field that holds a function moves like a method), although the constructors of cf.ts's Stream, of Socket and of Types call methods directly.
- Getters, and small public methods that call no other member, stay at the top; the other public methods go last.
- Pool and Connection follow themes, which their commit messages list.
- A comment above a group of members keeps the group together: Socket's four listener fields, and cf.ts's `#written` and `#fail`.

The script that checked and wrote the orders read the references as `this.x` and `#x` with TypeScript's compiler API (`typescript5`), counted a reference inside a nested function as deferred, and compared each file with HEAD to prove that only members moved. It was not kept.

The reviews of the first 14 commits (`~/.ai-code-reviews/*/bb8825f56079be5072c3fe209d3718e43a764060..78aefdd2601ea804a884639bb82b7a81e90a6f76`) list about 90 older problems that nobody has checked or acted on. Among them, in src/subscribe.ts: the override of `sql.end` drops the `{ timeout: 0 }` that end() passes; a subscribe() while a restart fails calls `onsubscribe` with no stream up, and again once a restart succeeds; and the restart's backoff timer is not cleared by `sql.end`.

The top-level declarations of each module are sorted too: see Order of the top-level declarations.md.
