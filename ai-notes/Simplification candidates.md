Candidates for reducing the complexity of src/, from a design review of 31731713fbe4 by Fable and Astra on 2026-12-12, corrected by the reviews of 02c40b544759 (in `~/.ai-code-reviews/*/02c40b544759…`). Line numbers in those reviews are for 31731713fbe4; prime has moved since (22a3b2d reverted `kept` and `next_job()`, 5709b0a9eeee made `onready()` the only place that decides whether a released connection is reused).

## Why the code is hard

Six features each add a rule for "may something be written behind this exchange?", and they multiply: pipelining unrelated callers' queries, cancel, cursors (two mechanisms), COPY, the prepared-statement retry, and local exchanges. Cancel is the most frequent subject of the commits that touch src/connection.ts (`git log -i --grep=cancel -- src/connection.ts`: 44 of 119 since the rename to .ts).

## The user decided (2026-12-12)

- Keep local exchanges and the refused query. They settle a query that wrote nothing in order behind the queries ahead of it, settle a query that its own debug callback or serializer cancels (fca0e3ec0c08 fixed a hang that way), close a cursor that outlived its transaction, and abort the server's transaction when a query fails on the client. Without the refused query, `sql.begin` can commit after a query started with `.execute()` failed to build, because the scope checks for a failed query before that one has settled (a reviewer ran this).
- Keep the rollback exchange of an unsafe transaction (kind "internal", `rolling`). Closing the connection instead would also fail the queries that wait on it.
- Keep the exception that pipelines a query with a signal when its estimate is under 100 ms. Dropping it saves about one line: the rule in `timed()` that a failed run only raises an estimate also serves the placement of ordinary queries. Measured in 3bdbd71b4a56 with a signal on every `select 1`, 200 callers, `max: 10`: 243k qps with the exception, 119k with every signaled query alone, 255k without signals.
- Leave `Lease.send()`'s chain and `Query.onwrite` alone. `onwrite` fires when the query is handed to the connection, not when it is written, but every reduction changes which queries sent just before `release()` still run, and the chain's `q.then(resolve, resolve)` is the only rejection handler on an un-awaited query of a reserved connection.
- A cursor interleaves with other queries only inside `sql.begin`; the README and CHANGELOG said "or on a reserved connection" (from upstream's v4), and now don't. A named portal lives until its transaction ends, and outside a BEGIN block each Sync ends the implicit transaction, so naming the portal for every lease fails the second batch with 34000. Supporting a BEGIN sent by hand on a reserved connection would need the transaction state including what is still queued; declined.
- Do the refactors below now, in small commits, although another session works on cancel in the same files.

## To do, behavior kept

- Cancel of a sent query that is not the head: one hold from the deferred request until the cancel request settles, instead of two holds and a counter (`cancelling`). tests/queries.test.ts "Canceling …" around lines 780 to 960, and tests/simulate.ts, specify it.
- One record where several variables encode one state: type loading (`types_loaded`, `types_loading`, `types_error`, `types_failed`, plus `c.loading`; tests/simulate.ts sets `fetch_types: false`, so only the integration tests cover it); the pool's ending; a query exchange's retry (`retried`, `previous`, `original`).
- Wait for the other session's cancel work before the next two, which change `cancel()` in src/connection.ts.
- `.describe()`: the DescribeJob closure, `c.describe()`'s promise and the three callbacks can go if DescribeExchange carries the Query. Honoring its signal is a separate change: the pool treats a describe as always pipelined, and `cancel()` in src/connection.ts must not hand a describe to `stop()` unchanged.
- write() and described() both set `writing`, run user code, and read `withdrawn`. Share only that bookkeeping: write() settles its exchange itself when the socket closes (the exchange is not in `sent` yet), described() leaves that to onclose(), and described() must still end its exchange on the wire.
- startup.ts: `attempt()` and `cancel()` both implement the timeout and settle-once. Their success conditions differ, and the gap in `upgrade()` where no one owns the socket belongs in src/socket.ts.
- `scope()` in src/index.ts: a Scope class with a parent instead of the `above` and `outer` thunks.
- Pure moves: src/index.ts into options, listen and transaction modules; src/pool.ts's Statements, Queue and monitoring; src/connection.ts's exchange types and row readers. New modules go directly in src/: package.json publishes only `/dist/*.js`.
- Listen could take the factory of pools as an argument, as Subscribe does, instead of calling Postgres(), which is below it in src/index.ts (a cycle that local/declaration-order is disabled for); Listen could then move to its own module without an import cycle.

## Done

- da02629d7464, c37723d0b1aa: `QueryExchange.prepares` replaces `QueryExchange.parses` and `Entry.owner`. `fresh` is still a second field for the entry before write() registers it.
- 3a1d27e5bacc, 3a6aaac97e32: `Result` and `Query` hold `{ name, string, types, columns }`, not the exchange; each result of a simple query with several statements has its own columns in `.statement`.
- 197912fd5f75: the pool's `outage` record.
- 0ec95d6d76cd: the connection's `closing` is a `PromiseWithResolvers`.
- c50c5ec2e7e8 repaired two regressions of 197912fd5f75 that its review found (a falsy connection error, a NaN backoff): a refactor of state here needs the reviews before the next one builds on it.
- 74f45e4b37bf, 41eec590e851: the docs about cursors.
- a82ba8ec6234: `recover()` does all the cache work for a query that the server answered with an error, and says whether the query runs again; `failed()` and `again_or_fail()` are gone.
- The closures that kept state are classes, which the design review had filed under "Not worth doing" for Connection: see "Closures that became classes.md". The variables that the entries above and below name are `#private` fields now.
- 84a6b61b3474: `usable()` accepts only a described entry, so `BindComplete()` only sets `bound`, and a query never binds a name whose ParseComplete hasn't come.

## Not worth doing

- One enum for what a query exchange does with a description (`describing`, `learn`, `verify`): fail() would need a special case for `learn`, and `described` must stay as a phase, because a serial socket holds later queries until the described exchange is done.
- One state for the connection's close: a destroy() after Terminate was sent, with nothing in flight, still counts as an orderly close, so `destroyed` and `terminated` are separate facts.
- Merging pool.ts and connection.ts; one queue for `waiting`, `pending` and `sent`; a class per exchange kind; the whole connection as one state machine; one cursor mechanism (a pooled cursor would need a transaction of its own, and the server keeps a named portal until the transaction ends unless the client closes it); logical replication as a separate package (COPY BOTH and its walsender rules would stay in the connection).
