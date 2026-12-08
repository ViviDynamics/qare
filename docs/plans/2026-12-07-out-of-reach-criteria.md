# A criterion only CI, a release or a later run can show is counted as a gap on every pull request run

Issue #546

## Scope
In: a fixed class on every unplannable answer (`ci`, `release`, `deployment`, `after-merge`, `process`, `gap`), held in code; the planner told to mark such criteria unplannable instead of planning static checks of their config; a wording rule so a criterion a pull request run could check cannot escape into an out-of-reach class; the comment, run summary and check run listing these criteria together with their class; the standing report and the fleet report giving the rate as today and within a pull request's reach, counted by one shared function; the `draft-criteria` and `review-criteria` skills flagging such wording; SPEC.md naming the classes and the rule.
Out: any change to an outcome. An out-of-reach criterion stays unverified, is never proven or waived by its class, and nothing is read from another job's result (CONSTITUTION §4). The fleet target stays on the rate as today. Bumping the qare release the fleet workflow pins is done where that workflow lives.

## Assumptions
- The class rides in the reason code writes, after the opening every planning gap has: `the planner could not plan it (outside a pull request's reach: <class>): <reason>`. Every reader of that opening (the execute step's green rule, evidence, main findings, #547's reason class) keeps working, and metrics records written since #547 already keep the reason, so no new record field is needed.
- #547's reason classes gain one class, `out-of-reach`, read before `planning`; `gap` is #547's planning class, not a new list.
- An out-of-list class is a loader error, so it is corrected once and then refused like any other plan gap.
- An out-of-reach class whose words the criterion does not hold is corrected once; an answer that still holds it stands with that criterion unplannable as a `gap`, so the escape is closed without costing the rest of the answer its plan. The check runs after every refusing rule, so it never spends their one correction.
- The wording rule is a floor, not a judge: each class has patterns for the thing it is about, tested against real criteria from qare's own issues, and a criterion with none of them cannot leave the gap count.

## Tasks
- [x] 1. `reach.ts`: classes, meanings, wording patterns, the reason opening and its reader: the wording test over real criteria.
- [x] 2. Plan loader takes `unplannableClass`, refuses one outside the list or on a planned criterion: loader tests, and a planner turn corrected once then refused.
- [x] 3. Planner prompt and answer schema name the classes and the static-check rule: prompt test.
- [x] 4. Escape guard in the plan step: corrected once, then counted as a gap, other criteria untouched.
- [x] 5. Job reason carries the class; runJob keeps the criterion unverified and the run blocked; the execute step stays green.
- [x] 6. Comment, report and check run list the criteria together with their class and count them beside the totals.
- [x] 7. `rate.ts` `outOfReachOf` and `reachableRateText`, used by the standing report and the fleet report; #547's reason class `out-of-reach`.
- [x] 8. Plan summary and plan lock keep the class.
- [x] 9. SPEC.md, schemas.md, writing-criteria.md, and the two criteria skills.
