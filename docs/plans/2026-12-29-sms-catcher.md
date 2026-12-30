# Read SMS messages in a disposable Compose stack

Issue #611

## Scope

Exercise an app's sign-in flow with a code or link read from a local SMS catcher. Real providers on a deployment belong in the follow-up with #217. Voice calls are outside this change.

## Assumptions

- Only the app's published loopback port can expose the catcher to a run. The stack uses synthetic numbers, no provider account and no outside delivery.
- The profile owns a bounded range. The catcher reserves a number atomically for one run, including when two runs request the same candidate. An exhausted range cannot provide evidence.
- Message bodies stay inside the check. The evidence names timing, counts, matches and cleanup. Links and codes remain usable in memory.
- Reuse the mail check's single-use and ordering rules with a distinct SMS namespace.

## Tasks

- [x] 1. Test reservation conflicts, delivery and owner-only cleanup against a local provider fixture.
- [ ] 2. Parse the profile, job and plan. Keep message checks and their consumers ordered and expose the check to the planner.
- [ ] 3. Collect fresh messages, withhold sensitive evidence, record cleanup and test unavailable sources.
- [ ] 4. Boot an example, send and redeem a code in a flow, and exercise it in CI. Document the contract and limits.
