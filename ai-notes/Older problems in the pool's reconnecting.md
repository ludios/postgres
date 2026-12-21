Problems that the reviews of 197912fd5f75 (2026-12-12, in `~/.ai-code-reviews/*/197912fd5f75…`) found in src/pool.ts's handling of failed connection attempts, in code that the commit didn't write. A reviewer reproduced each one marked "run". Only the ones under "Fixed" are fixed. The state is the `outage` record; see `attempted()`, `grow()`, `fail_fast()` and `recovered()`.

- Run: after one failed attempt to add a connection, a pool that still has a working connection can stay at that size: `pick()` pipelines onto busy connections while `outage !== null`, so nothing waits, and `grow()` retries only while a request waits. `min` isn't restored either (`min: 2, max: 2`: one connection, and no retry scheduled).
- Run: with `max: 2`, a failed second attempt leaves a queued query waiting (until QUEUE_TIMEOUT, another request, or a ready connection) though `pick()` would now pipeline it: `failed()` calls only `grow()`, not `drain()`. Don't just call `drain()` there (3885d0f317bf did, and was reverted): the waiting job is what makes `grow()` schedule the next attempt, so once it is pipelined, nothing tries to connect again, which is the problem of the item above. Fix that one first.
- Run: a `backoff` function that throws leaves `attempted()` half done: the queue is not rejected, no attempt is scheduled, and the rejection is unhandled. One that returns Infinity, or more than 24.8 days, makes `grow()` loop on a 1 ms timer (`setTimeout` gets the delay unclamped).
- Run: a `backoff` callback that cancels a waiting query runs `drain()` and `grow()` while `next_attempt` of the new record is still 0, so the next attempt comes at once.
- Run: the retry timer stays set after the last waiting job was canceled or timed out, and it is a referenced timer.
- `recovered()` ends the outage when the type load settles (also with TYPE_NOT_FOUND), though attempts to open more connections may still be failing; the next failure then counts from 1.
- Run: "connected to … after N failed attempts" is logged by each connection that opens during an outage, also while it still waits for the types, so one outage can log it several times.
- Run: the `connect_timeout` budget for transient failures (`expired` in `attempted()`) runs from the outage's start even while existing connections serve every request.
- Run: `sql.close()` leaves the outage in place, so a query right after it can fail fast without an attempt, though the README says the next query opens a connection again. After `sql.end()` the record, with its error, stays as long as the client is referenced.
- A log sink that cancels a waiting job from the "connecting failed" line makes `rejecting` count a job that then isn't rejected.
- Neither the outage at clock 0 that `pick()` now sees, nor the retry timer that `recovered()` now cancels, has a test.

Claimed by the reviews of 0f7e45defade (2026-12-21, in `~/.ai-code-reviews/*/35b68d8310f3…`, its ID before a reword), and not checked:

- A server that accepts the login and then never answers the type load leaves the queries waiting forever: `connect_timeout` is checked only when an attempt fails.
- A `debug` callback that throws on the type query makes the pool repeat that query in microtasks, which starves timers.
- A type load that ends halfway keeps its array types, so after a failover to a server with other OIDs, those stay.
- An ERROR that ends the type load, such as a `statement_timeout` (57014), leaves arrays of custom types as text for the rest of the pool's life.

## Fixed

- A short blip rejected every request for 10 to 20 s: `grow()` opens up to `max` connections in parallel while the pool is not in an outage, and `attempted()` counted each of their failures as one more "in a row". Now a failure counts only if an attempt began after the latest counted failure (`Outage.retrying`), which also covers connections that close together while they wait for the types. The "connected … after N failed attempts in a row" line therefore counts attempts that failed together as one. Only attempts that fail together have a test (tests/connection.test.ts); connections that close together while they wait for the types, and the log line of a failure that isn't counted, don't.
