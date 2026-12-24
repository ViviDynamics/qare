# Longer waits for temporary model failures

Issue #569

## Scope

Give the hosted planner and both verifiers a bounded wait inside the current
nare request. Leave transport decisions, delays and attempt counts with
nare. Keep the existing CLI defaults and workflow triggers.

## Assumptions

- Six resends allow a minute-long interruption to clear. The total wait
  budget is two minutes per request, separate from the request timeout.
- Keeping the work in the original run preserves cancellation on a new
  revision or body edit and the existing live PR check before publication.

## Tasks

- [x] Check that only the three model containers get the same bounds.
- [x] Exercise four temporary refusals followed by success, an excessive
  requested delay and a permanent refusal against the pinned wheel.
- [x] Verify the current PR safeguards and document both limits.
- [x] Verify the latest stable nare wheel against the release digest and run the hosted budget through that pin.
