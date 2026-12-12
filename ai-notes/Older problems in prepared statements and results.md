Problems that the reviews of da02629d7464 and 3a1d27e5bacc (2026-12-12, in `~/.ai-code-reviews/*/<sha>`) found in code that those commits didn't write. A reviewer reproduced each one marked "run"; the others are from reading. Only the ones under "Fixed" are fixed.

## Prepared statements (src/connection.ts)

- Wrong result, run (reviews of 733e4e5bc8cc..8cfdd4ef46b3): `extended()` binds another exchange's typed entry while it is still "parsing" (`usable()` allows it). If that Parse fails with 42P05, because the connection has another statement under the name (a pooler that shares server connections), the follower runs that statement: one reviewer got 889 instead of 1, another a write to the wrong table. Either don't bind an entry before its ParseComplete, or fail the followers of a failed Parse.
- A 26000 before BindComplete for an exchange that also has an `own` error (UNSAFE_TRANSACTION) leaves the "ready" entry in the cache; the next use gets 26000 too, and only a query that can be retried recovers.
- Run: a query that uses an entry still "parsing" gets 26000 when the preparing exchange's Parse fails, and rejects with 26000 instead of the Parse's error (four copies of `select nonexistent` on `max: 1`: 42703, 26000, 26000, 42703). Its retry also passes the undescribed entry as `previous`, so `same()` is false and `statement.version++` makes every connection prepare the statement again.
- Run: after a column is renamed, or `varchar(10)` becomes `varchar(20)`, the query fails with 0A000 every time: `same()` compares only type oids, sees the same shape, and keeps the cached statement.
- Run: a `transform.column.from` that throws while a statement is described is retried as if the statement were stale; the query then runs.
- Two connections that both get 42P05 for name N rename twice (N_, then N__), and the warning names the wrong statement; the warning also says "under another name" when the retry uses the unnamed statement. Suggested: in `failed()`, log `entry.name`, and append `_` only if `x.statement.name === entry.name`.
- `register()` writes the Close of an evicted statement after the messages of the preparing exchange. If those end in Flush (an untyped query, an unnamed cursor) and the Parse fails, the server discards the Close: the client has forgotten a statement that the server keeps, and the next Parse of it fails with 42P05.
- Run: with `max_pipeline` above 1000, more than 1000 typed statements can be registered before any ParseComplete; "parsing" entries aren't evicted, and nothing evicts later.
- A typed entry is "ready" at ParseComplete but has `version: -1` until its RowDescription, so a query written between the two closes and parses the statement again.
- A retried query's trace keeps `firstByte` of the first attempt and gets a new `sent`.

## Results

- `result.statement.name` is the pool's name, not the one that the exchange used: wrong after a 42P05 on another connection, and non-empty for a retry that ran unnamed (run).
- `result.statement` is null for a cursor batch that PortalSuspended ends, for a cursor ended with CLOSE, for an empty query, and in a forEach callback; the types say it is never null. `result.columns` is null for a statement of the simple protocol without rows, though the types say otherwise and the extended protocol gives `[]`.
- Run: `result.columns` and `result.statement.columns` are the connection's cache arrays. `r.statement.columns.reverse()` changes how later rows of that statement are read.
- Run: two `COPY ... FROM STDIN` in one `sql.unsafe(...).writable()`: the second CopyInResponse makes a stream that nobody gets, and the connection hangs.
- Run: `start /* or -- comment */ transaction` with a line comment isn't recognized by `opens()` in src/pool.ts; the queries pipelined behind it, including a COMMIT that committed, reject with UNSAFE_TRANSACTION.

## Tests and docs

- "late 26000" test passes with the identity check removed from `drop()`; the duplicate-name test passes without the rename; the cache-limit test never fills the cache with pending Parses; the empty-query test's "prepared" case uses the simple protocol (`sql.unsafe` with no arguments).
- Docstrings in src/connection.ts: `usable()` says the entry is described, but it accepts a "parsing" entry with known parameter types; `bind_described()` says Sync, but an unnamed cursor gets Flush, and the Sync-only branch also needs `x.original`; `failed()` says the error is the server's, but a `transform.column.from` that throws reaches it too.
- README: says descriptions are learned once per pool (each connection learns its own); says a reserved connection gets the stale-statement error (an idle one retries; CHANGELOG.md line 66 too); says every parameterized query with `prepare: false` takes a round trip for its description (only one with an untyped parameter does).

## Fixed

- 733e4e5bc8cc: the wrong result of a described query. A query that waits for its description bound `x.statement.name`, the pool's name, which `failed()` on another connection may have changed after a 42P05; `bind_described()` now binds the name of the exchange's own entry.
- 8cfdd4ef46b3: the stuck statement. After `unsafe()` gave an exchange an `own` error, a failed Parse left its entry "parsing", and later uses threw STATEMENT_PENDING; `settle()` now drops the entry of any exchange that didn't get a ParseComplete (`unparsed()`), before `unfence()`, and `failed()` doesn't. The test hides the transaction's start from `opens()` in src/pool.ts with a line comment (the last problem under "Results"): once `opens()` sees through that, the test needs another way to pipeline a query behind one that leaves a transaction open, and if the pool doesn't allow any, the test can go.
- Side effects twice (run): a 26000 that a function raised while the server planned the Bind (before BindComplete) was taken for a missing statement, and the query ran again. `failed()` now takes for a missing statement only a 26000 that doesn't have a context (`where`): the server's own lookup error doesn't have one, and an error raised in a function of a procedural language has one. Still open (a reviewer ran both on PostgreSQL 18.7): a function written in C can raise 26000 without a context, and is retried as before; and a 26000 with a context goes the way of any other error before BindComplete, so if the query can be retried and its statement then describes differently (a column changed type meanwhile), the query runs again and so does the function.
- Two of the five reviewers of that range (gpt-6.2-sol general and approach) were stopped by the provider's content filter. The approach reviewer's last line says it reproduced "failed Parses leaving server-side statements behind", without details; its transcript is in `~/.ai-code-reviews/gpt-6.2-sol+approach/`.
