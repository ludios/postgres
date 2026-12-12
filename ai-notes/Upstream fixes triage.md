Which porsager/postgres fixes are in this fork: those on `origin/master` since the fork point 2279b5d51f4e, and those on `origin/v3` (the 3.4.x releases) since it left master at e7dfa14519f3 (3.4.9). Reviewed on 2026-12-12 through b093f908ad19 (v4.3.0) on master and 501f4c16e067 (3.4.11) on v3. The next check starts with `git fetch origin && git log b093f908ad19..origin/master && git log 501f4c16e067..origin/v3`.

The two fixes on `origin/v3` that aren't on master:

- 9d7367551c45 (3.4.11), `sql()` and `sql.savepoint()` take only an array with a `raw` array as a tagged template: the same change as master's b0faec16a141, ported as 5059f60cefb8.
- c9a09ced71d6 (3.4.10), a query that fails to build or to serialize no longer breaks its connection: doesn't apply. `query()` in src/pool.ts builds a query before any connection gets it (`unbuilt()` rejects one that fails), and `write()` in src/connection.ts catches a parameter that fails to serialize. tests/queries.test.ts ("Undefined value in a pipelined query…", "…cursor…") and tests/transactions.test.ts ("…outside a transaction leaves the connection usable") check the same results as upstream's test. On purpose, the fork differs inside a transaction: the failed query aborts it (CHANGELOG.md, "Upgrading from v3"), where v3 lets a transaction opened by hand commit the rest.

The fork can't cherry-pick (TypeScript, oxfmt, vitest), so each port is a rewrite whose commit message says "Ported from upstream's SHA (#issue)": `git log --grep "Ported from upstream"`. CHANGELOG.md's v4.0.0 "Fixed" section lists the ports of 2026-12-10, except 5059f60cefb8, which is under "Security".

## Declined by the user (don't ask again unless upstream changes them)

query_timeout and cancel_timeout (cd9c7d00557f), sql.batch (5d58913733b9), fewer round trips with lazy types and eager_types (3be56d641743, 5361bd5f6e1a, 32e5cd191f86). Fixes that only touch these are N/A, as are those for features the fork removed or lacks: casing transforms, Temporal, `.parsers()`, `decode`, `require_auth`, `sql.identifier`, `.transform(false)`, listen's `onerror`, cancelable `sql.begin`.

## Applies, not ported (minor; each would be a small change)

- cc556f9bd226: with `infer: true`, a `timestamp` in a daylight saving gap is read an hour off (`parse_timestamp` in src/types.ts builds it in year 2000, then `setFullYear`). Listed in the README.
- #1328: a comma separated port list in a url or PGPORT gives NaN; `?port=abc` isn't checked either.
- #1356: a Date before year 1 or after 9999 serializes as `toISOString()` writes it, which PostgreSQL refuses.
- #1383: holes in an array parameter are skipped (`serialize_array` uses `map`), giving `{,x}`.
- #1346 (25909226a673): no per-type cap on a message's length (libpq's 30,000 bytes), so a stream out of step can allocate up to 1 GB.
- 952468b851ed: a COPY chunk of 2 GB or more leaves part of a message in the write buffer.
- #1341: `insert into x ${sql([])}` builds `insert into x ()` instead of throwing NO_COLUMNS.
- #1298: the listener connection closes after the last `unlisten()`, so the next `listen()` connects again.
- The helper look-back in src/build.ts (#1329, #1380, #1365, #1374, #1373, #1376, #1369): mostly throws `x.replace is not a function`, with a few silent cases (`select a in (1,2) as b, ${sql({c:1})}`). A forward tokenizer that blanks comments and string constants fixes most at once, but a naive one made building 3–4× slower on text with comments; blank each appended chunk once in `stringify()` instead.

## Found on the way (not upstream fixes)

- Fixed: canceling a query with another already sent behind it canceled that one instead (20 of 20). `query.cancel()` now doesn't send a request, and rejects with `CANCEL_NOT_SENT` (`nothing_behind()` in src/connection.ts). A query that has a signal runs alone (`lonely()` in src/pool.ts), unless the scheduler's estimate is under 100 ms: like `sql.begin`, it waits at the head of the pool's queue (strict FIFO) for a connection with nothing in flight; on a lease, `release()` in src/connection.ts holds it in `pending` until nothing is in flight. Letting jobs pass a waiting exclusive job was tried (31731713fbe4) and dropped: whichever connection is kept for it is a guess, so it starved under staggered pipelines, misjudged without the scheduler, served bursts serially, and rescanned the queue (O(n) per placement); Fable measured 243k vs 255k qps with a signal on every `select 1` (119k without the gate). `tests/simulate.ts` checks that a query gets 57014 only if a cancel request was sent for it.
- Not fixed, found while fixing that: `.describe()` ignores its signal (`describe_only()` makes a DescribeExchange without a query); a COPY's AbortSignal listener is removed once the query resolves with its stream; an abort during a cursor's last callback (after CommandComplete) lets the cursor resolve; a listener that calls `stopImmediatePropagation()` before ours keeps `.signal()` from canceling; a pending cursor step canceled in a transaction leaves its portal open; a column transform (user code at RowDescription) can cancel between Describe and Bind with a real cancel request; `opens()` in src/pool.ts misses `START -- comment` + newline + `TRANSACTION`, and takes `select 'begin'` as opening a transaction; a cursor on a reserved connection gets an unnamed portal even after a manual `begin` (only a `sql.begin` lease gets named portals), so its callback deadlocks if it awaits a query on that connection, although the README says reserved connections get named portals.
- Idea (Fable): a per-query `.timeout(ms)` that the server enforces and that keeps pipelining: an Execute of `select set_config('statement_timeout', '<ms>', true)` in the query's own Sync group (it stopped `pg_sleep(1)` at about 200 ms, and the next Sync group had `statement_timeout = 0` again). It can't serve an AbortSignal, and in a transaction block the setting lasts until the block ends.
- Client-only libpq url parameters (`hostaddr`, `passfile`, `service`, `sslcert`, `sslkey`, `sslpassword`, …) go to the server as settings and fail with 42704; `?database=` overrides the startup database while `options.database` says otherwise.
- `sql.unsafe('… $1 …', [x])` as a fragment drops its parameters (`fragment()` in src/build.ts).
- `sql.end()` while a connection is in its TLS handshake waits for connect_timeout (`upgrade()` in src/socket.ts unlistens the raw socket).
- Two savepoints started side by side abort the transaction when both fail (the second is nested in the first on the server).
- On Deno, COPY backpressure still pauses and resumes the socket, which #1346 says corrupts node:tls reads there.
- A PANIC is not treated as FATAL in src/connection.ts's close path.
