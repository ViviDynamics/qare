# Give each repository's proven-or-failed rate in the fleet report, measured as #383's target is

Issue #465

## Scope
In: a `window` and a `target` in the fleet config; for each repository, the
proven-or-failed rate over the window from each pull request's latest run,
with the pull requests and criteria it rests on; the target status (met,
below the rate, short of the sample); a rate that could not be read is unread
and needs attention; the docs; a private repository that runs the report daily
over qare and the three pilots.
Out: the standing report's own rate (#373), which stays an all-runs figure for
one repository; the target in the summary issue, which lists only what needs
attention and would otherwise be rewritten as each pilot's sample grows.

## Assumptions
- The window is whole UTC days: `since` from 00:00, `until` (optional) to the
  end of its day. A record counts when its `recordedAt` is inside.
- The latest run of a pull request is the one with the latest `recordedAt`.
  Its outcome counts stand for that pull request, whatever the verdict.
- The rate is (proven + failed) / every outcome counted, as #373 counts it.
  With no outcome counted there is no rate, and it is not zero.
- A target needs a window: it is measured over one, and an all-time target
  would be met or missed by runs from before anyone set it.
- A repository meets the target only with at least the minimum pull requests
  and criteria, and a rate at or above the target's (exact fraction, not the
  rounded percentage).
- Records are found by their path's day, inside the window, then held to it by
  `recordedAt`. More records in the window than the report reads (400) make
  the rate unread, as a busy day already does for the latest runs.
- Below the rate or short of the sample is not a thing needing attention: it
  is on the page. An unread rate is, like every other unread part.

## Tasks
- [ ] 1. Config: `window` and `target` parsed and refused when malformed or unknown: core fleet tests
- [ ] 2. `fleetRateOf`: latest run per pull request in the window, runs without one left out and counted, target status: core fleet tests
- [ ] 3. The page: a rate column and line per repository when a window is set, unchanged otherwise; an unread rate needs attention: core fleet tests
- [ ] 4. Reading: every record in the window read from `qa-assets`, one unreadable record or too many makes the rate unread: action fleet-report tests
- [ ] 5. Docs: `docs/pipeline.md` fleet section
- [ ] 6. Deployment: a private repository runs it daily for #383
