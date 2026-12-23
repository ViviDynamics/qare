# Verify CI observations and recover a repetitive judge response

Issue #565

## Scope

Use observations from completed jobs and the runner's VM record to help
the verifier interpret passing checks. Exercise the actual PR criteria parser
on each checkout. Have nare handle one cut-off answer when the verifier
already asks about a single criterion.

## Assumptions

- A run cannot attest to its own final outcome. The execution job status
  describes that job alone. The VM network record covers both revisions
  together and cannot attribute a request to one build step.
- Neither context nor a model response can turn an unchecked claim into a
  pass. The judge needs no GitHub token or additional checkout.
- A verifier batch gets one recovery strategy. Singletons use nare's
  correction. Larger batches split once.

## Tasks

- [x] Exercise interrupted answers and accounting with the pinned nare.
- [ ] Test CI and VM observations with missing, partial and refused records.
- [ ] Run blank and filled templates through the collector's parser on disk.
- [ ] Verify the planner, executor and judge together and document the limits.
