Candidates for reducing the complexity of src/, from a design review by Fable and Astra of 31731713fbe4 on 2026-12-12. Nothing here is done or decided. Astra's full review (with line numbers, proposed types and the tests that specify each behavior): `~/.ai-code-reviews/postgres-design-review-astra-31731713fbe4.md`.

## Why the code is hard

Six features each add a rule for "may something be written behind this exchange?", and they multiply: pipelining unrelated callers' queries, cancel, cursors (two mechanisms), COPY, the prepared-statement retry, and local exchanges. Of the 119 commits that touch src/connection.ts, 47 mention cancel, 29 the statement cache or retry, 26 COPY.

## Behavior-preserving (both reviewers agree)

- `.describe()`: give DescribeExchange the Query, drop DescribeJob, `describe_only()`, `c.describe()`'s promise and the three callbacks. Also makes `.describe()` able to honor its signal.
- `Query.onwrite` doesn't mean "written": `run()` calls it right after `c.send()` returns, which may only have queued the exchange. So the promise in `Lease.send()` waits for nothing. Fable removed the whole chain in a clone: typecheck passed, 688 of 689 integration tests passed; only `A describe() that a reserved connection gets as it is released rejects instead of running` (tests/reserve.test.ts) failed, which asserts the chain's own microtask gap. tests/simulate.ts was not run. Astra would keep `chain.then(() => query(q, x))` for that gap.
- State that is one record spread over several variables: the pool's outage (`retries`, `failing_since`, `next_attempt`, `retry_timer`, `failure`, `rejected`: `retries > 0` exactly when `failing_since !== null`); type loading (`types_loaded`, `types_loading`, `types_error`, `types_failed`, plus `c.loading`); the pool's ending; the connection's close (`closed`, `closing`, `resolve_closing`, `destroyed`, `terminated`, `connection_error`, `close_reason`); a query exchange's retry (`retried`, `previous`, `original`) and what it does with a description (`describing`, `learn`, `verify`).
- `QueryExchange.parses` is pushed at most once per exchange; `Entry.owner` only recovers what the exchange knows (it prepared the entry or borrowed it).
- `Result` and `Query.source` keep the whole Exchange for four fields of `.statement`.
- write() and described() both implement "run user code while encoding, then handle a throw, a self-cancel or a close".
- startup.ts: `attempt()` and `cancel()` both implement timeout, settle-once and socket ownership.
- The pool's slot for a connection: `lease`, `releasing`, `retiring`, `retired`; `release()` and `onready()` both decide whether a released connection can be reused.
- `scope()` in index.ts: a Scope class with a parent instead of the `above`/`outer` thunks.
- Pure moves: index.ts into options, listen and transaction modules; pool.ts's Statements, Queue and monitoring (about 250 lines of logging state and lines); connection.ts's exchange types and row readers.

## Needs the user's decision (each drops or changes behavior)

- Local exchanges and the refused query (`skipped()`, `settle_soon()`, `settling`, kind "local", about 50 references): they exist so that a query that fails to build aborts a transaction pipelined by hand on a reserved connection (tests/transactions.test.ts "Undefined value aborts a pipelined transaction on a reserved connection"). `sql.begin` rolls back on any failed query without them. Fable: candidate to drop; Astra: keep.
- The exception that lets a query with a signal be pipelined when its estimate is under 100 ms couples cancel to the scheduler's estimates (`lonely()`, the `cut` logic in `timed()`). Dropping it costs throughput (notes in "Upstream fixes triage.md": 119k vs 243k qps).
- A cancel of a sent query that is not the head (`x.cancel`, the second hold): `cancelling` is a counter only because one request can take two holds.
- The rollback of an unsafe transaction as an exchange of its own (kind "internal", `rolling`): closing the connection would do.
- Logical replication (src/subscribe.ts, 708 lines) as a separate package: Astra's strongest removal candidate.
- One cursor mechanism (named portals everywhere): both reviewers judge it not worth it, since a pooled cursor would need a transaction of its own.

## Not worth doing

Merging pool.ts and connection.ts; one queue for `waiting`, `pending` and `sent`; a class per exchange kind (Astra; Fable found it tempting, but frame() as the one dispatcher is the better center); the whole connection as one state machine; turning the Connection closure into a class of the same size.

## Bug found on the way

On a `sql.reserve()` connection, a query awaited between a cursor's batches hangs: `transaction()` in src/connection.ts gives a named portal only to a lease of kind "transaction", while the README says "Inside `sql.begin` or on a reserved connection every cursor has a portal of its own". Reproduced with `for await (const rows of reserved\`select generate_series(1, 6)\`.cursor(2)) { await reserved\`select 1\`; }`; the same loop inside `sql.begin` works.
