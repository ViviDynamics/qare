# A model call that fails for a passing reason leaves every criterion it was asked about unverified, with no second try

Issue #545

## Scope

In:
- The runner reads back every retry nare made inside a call (its `retry` and `schema_correction` progress events) and nare's failure record, by class alone.
- The runner pins nare's one schema correction (`--max-corrections 1`) and maps `schema_violation` to its own stop reason.
- A call that failed for good names its class in the published reason: `(HTTP 503, after 4 attempts)`, `(HTTP 401, not retried)`.
- The verifier asks a batch of more than one criterion cut off at `max_tokens` again once, as two halves; a half is never split again.
- The verifier, the planner and the UX review write every retry to the run's log by class.
- `scripts/nare-compat.mjs` injects each failure class into the endpoint the pinned nare calls.

Out:
- A transport retry in qare. nare already resends a request after HTTP 429, 502, 503, 504, 524 or 529, a closed connection, a read timeout or a dropped stream (up to 3 retries by default, waits of 2, 4 and 8 seconds), and never after a 401 or 403. CONSTITUTION §1 puts retries in nare, and a second layer would multiply the attempts.
- HTTP 500 on the openai rail, which nare treats as permanent on purpose: behind a proxy it is often a translation failure that resending repeats.
- A planner batch split. The planner already re-asks a cut-off turn once for a compact plan (#358).

## Assumptions

- "Tried once more after a backoff" is met by nare's retry, which tries at least once more. qare adds at most one try of its own per turn.
- nare's failed attempts report no usage, so the tokens a retry costs are the tokens of the turns that answered, which qare already sums (#51).

## Tasks

- [x] 1. Runner: retries, failure record, `--max-corrections 1`, `schema_violation`: `nare-runner.test.ts` (#545 tests).
- [x] 2. Verifier split on `max_tokens`, once: `model-retry.test.ts`, `verifier-batches.test.ts`.
- [x] 3. Retry log lines in the verifier, the planner (`onRetry`) and the UX review: `model-retry.test.ts`.
- [x] 4. Each failure class through the real pinned nare: `scripts/nare-compat.mjs`.
- [x] 5. SPEC and pipeline docs.
