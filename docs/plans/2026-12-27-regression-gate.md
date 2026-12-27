# Require the planted regression to be caught before promoting a release

Issue #601

## Scope

In scope are the promotion decision, its summary, score fixtures and release documentation.
Versioned publication, image builds and the benchmark's expected answers stay unchanged.

## Assumptions

- A catch requires a proven base and a failed head marked as a regression in the same run.
- At least three distinct runs are needed. A strict majority must catch the regression.
  Runs without a decision stay in the denominator.
- An administrator can only waive false proofs. Missing scenarios and insufficient
  regression evidence always prevent promotion.

## Tasks

- [x] 1. Exercise the Promote script with one catch, two catches, missing evidence,
  repeated runs, stale scores and the administrator override.
- [x] 2. Enforce the decision and explain the blocking reason in the workflow summary.
- [x] 3. Document the rule and replay published scores before the full checks.
