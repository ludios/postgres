Problems that the reviews of da02629d7464 and 3a1d27e5bacc (2026-12-12, in `~/.ai-code-reviews/*/<sha>`) found in code that those commits didn't write. A reviewer reproduced each one marked "run"; the others are from reading. None is fixed.

## Prepared statements (src/connection.ts)

- Wrong result, run: a query that waits for its description binds `x.statement.name` (in `bind_described()`), which is the pool's name. If another connection gets 42P05 meanwhile, `failed()` appends `_` to that shared name, and the first connection binds a statement that it didn't parse; a reviewer got 999 from an existing `N_` instead of 111. Fix: bind the name that the exchange parsed (its entry's).
- Stuck statement, run: after `unsafe()` gives every exchange of `sent` an `own` error, `settle()` doesn't call `failed()`, so the entry of an exchange whose Parse failed stays "parsing" with `oids: null`. Every later use of that statement on that connection throws STATEMENT_PENDING until the connection closes. Fix: drop a "parsing" entry of a failed preparing exchange in ReadyForQuery too.
- Side effects twice, run: a 26000 that a function raises while the server plans the Bind (before BindComplete) is taken for a missing statement, and the query is retried.
- Run: a query that uses an entry still "parsing" gets 26000 when the preparing exchange's Parse fails, and rejects with 26000 instead of the Parse's error (four copies of `select nonexistent` on `max: 1`: 42703, 26000, 26000, 42703). Its retry also passes the undescribed entry as `previous`, so `same()` is false and `statement.version++` makes every connection prepare the statement again.
- Run: after a column is renamed, or `varchar(10)` becomes `varchar(20)`, the query fails with 0A000 every time: `same()` compares only type oids, sees the same shape, and keeps the cached statement.
- Run: a `transform.column.from` that throws while a statement is described is retried as if the statement were stale; the query then runs.
- Two connections that both get 42P05 for name N rename twice (N_, then N__), and the warning names the wrong statement; the warning also says "under another name" when the retry uses the unnamed statement.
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
- README: says descriptions are learned once per pool (each connection learns its own); says a reserved connection gets the stale-statement error (an idle one retries; CHANGELOG.md line 66 too); says every parameterized query with `prepare: false` takes a round trip for its description (only one with an untyped parameter does).
