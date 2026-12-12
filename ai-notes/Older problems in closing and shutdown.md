Problems that the reviews of 0ec95d6d76cd (2026-12-12, in `~/.ai-code-reviews/*/0ec95d6d76cd…`) found in closing a connection and ending the pool, in code that the commit didn't write. A reviewer reproduced each one marked "run". Only the one under "Fixed" is fixed.

- Run: `sql.close()` (or `c.close()`) after `destroy()` resolves before the socket has closed and before its queries are rejected: `destroy()` in src/connection.ts makes `closing` already resolved, while Node emits the socket's close later. A `close()` before `destroy()` does wait.
- Run: with `unref_sockets`, if `idle_timeout` has begun to close a connection, `close_awaited()` in src/pool.ts sees `c.closing` and doesn't ref the socket, so Node can exit before `sql.end()` or `sql.close()` settles.
- Run: a query made right after `sql.end()` is called, before its promise is awaited, still runs: `end()` in src/index.ts awaits the listener and the subscription before `pool.end()` marks the pool as ending.
- Run: `sql.close()` resolves while a connection attempt is still in progress, which then opens a connection (it takes a snapshot of the open connections only).
- Run: `sql.end()` can finish while the callback of a pooled cursor's last batch is still pending (ReadyForQuery has removed the exchange, and `running` doesn't have the query), and while a cancel request's socket is still open.
- Run: a socket that delivers CopyOutResponse and closes in the same turn destroys the stream before the caller can attach an error listener: an uncaught error.
- Run: if `socket.write()` returned false for a COPY FROM chunk and the socket closes before the drain, the write's callback in `drained` is never called.
- Run: an `own` error that is frozen (thrown by a debug callback) makes `settle()` throw in `onclose()` as it adds the query's fields, which stops the teardown and leaves `closing` unresolved.
- Run: a PANIC ErrorResponse before a disconnect is dropped: the close path looks only for severity FATAL (also noted in "Upstream fixes triage.md").
- Run: a destroy after Terminate was sent is reported as an orderly close, so the pool's close event doesn't have the error.
- Tests: the forced-shutdown test and the lost-socket test in tests/connection.test.ts would pass if `sql.close()` resolved at once; "Connection ended timeout" never reaches the timeout (the pool has no connection); nothing calls `close()` after `destroy()` has begun.
- The pool still keeps `ending` and `resolve_ending` apart, and `c.retired` is a second list of waiters for a leased connection's close.

## Fixed

- The promise of `sql.close()` fulfilled with an array, though the types say `Promise<void>`; `close()` in src/pool.ts now resolves with undefined.
