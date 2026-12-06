# The planner infers an unrelated suite check for a criterion nothing declared can reach, instead of marking it unplannable

Issue #497

## Scope
In: the planner is told an inferred check must show its criterion's own subject, and
that a criterion about a device, a client or a service the profile does not declare is
unplannable, naming what is missing. After the batches are merged, a criterion whose
every check is inferred and is a check another criterion of the plan uses (the same
suite and filter, the same command, the same request) is planned again once, alone,
told which criterion that check belongs to; an answer that still leans on it is
refused, and the criterion is unplannable with the reason.
Out: judging whether a check shows a subject, which no code can read; the rule holds the
one shape code can see. Criterion 3 of the issue (the proving ground's
`unplannable-criterion` criterion 2 planned unplannable) is shown by its next scored
release.

## Assumptions
- A check's identity: a suite with its filter, a command as written, an http method and
  path. Action flows, visual, a11y and mail checks have none here: two flows rarely
  match token for token, and a shared flow is a real way to show two criteria.
- When two criteria lean wholly on the same inferred checks, the later one is sent back.
- The pass runs after the merge, so it sees across batches (one criterion a batch is the
  default) and gives the same plan at any concurrency.

## Tasks
- [ ] 1. The prompt says what an inferred check must show and when a criterion is unplannable: plan-shared-check.test.ts
- [ ] 2. A criterion leaning wholly on another's check is planned again once, then refused: plan-shared-check.test.ts
- [ ] 3. SPEC says so
