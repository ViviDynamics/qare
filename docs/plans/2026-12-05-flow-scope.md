# The planner's flow can fall short of what its criterion names, which the verifier then rightly leaves unverified

Issue #503

## Scope
In: what code can hold a plan to, and the tools a plan needs to do what its criterion
names.
- QA.md reaches the planner up to 16000 characters, not 4000: the proving ground's
  page list sat past the old cap, so "every page QA.md lists" was a list the planner was
  never shown.
- A flow may name a control the change adds (`"added": true`). With `explore: base`
  the snapshot cannot show it (the planted-regression "Title" link is new), so the
  planner opened the link's target instead of clicking it. Code holds such an element to
  the diff (an added line holds its label) and to the snapshot of its page (no node
  there has that role and name, else it is not new).
- `assertAbsent`, judged in code from the accessibility snapshot: no node (of a named
  role, or of any) whose name, text or value holds the text. It must come
  after a positive assertion on the same page (since the last open or action), so an
  absence is never read off a page that has not rendered yet. The browser and Electron
  drivers declare it, as for `assertOrder`.
- Three nudges, asked once with the answer standing (as for #414 and #498), each ended
  by a `proofNote` saying what the flow leaves out: a criterion that says clicking
  "X" whose flows never click an element named X; a criterion about every page (or
  each, or all pages) whose flows reach fewer of the pages QA.md lists; a criterion
  that says one text replaces another ("where it showed Y", "instead of Y", "rather
  than Y", "in place of Y") whose flows never assert Y absent.
- The verifier is told the same three shapes are thin evidence.
Out: refusing those plans. Each rule reads criterion words with a pattern, which can
mistake a criterion, so none of them refuses. The proving ground's two criteria ending
proven is shown by its next scored release.

## Assumptions
- QA.md's pages are the bullet lines that start with a backticked path (`- \`/tasks\``)
  under a heading that names pages, or anywhere when no heading does. A path segment in
  angle brackets, braces or after a colon (`<id>`, `{id}`, `:id`) matches any segment.
- A flow reaches a page by an `open` of its path or an `assertUrl` of it.
- An absence text matches a node whose name, text or value holds it, case and spacing
  aside, of the named role when the assertion names one. It names no element: an
  element reference would have to be one the explored session was shown, and the text
  a criterion says is gone is all it needs. A present node is waited out for the
  assertion timeout, as an order is, then fails the assertion.

## Tasks
- [x] 1. QA.md is capped at 16000 characters: plan-step.test.ts
- [x] 2. `added` elements parse and are held to the diff and the snapshot: plan.test.ts, plan-explored.test.ts
- [x] 3. `assertAbsent` parses, is ordered after a positive assertion, and is judged from the snapshot: plan.test.ts, flow-assert-absent.test.ts
- [x] 4. The clicked-control nudge: plan-flow-scope.test.ts
- [x] 5. The every-page nudge: plan-flow-scope.test.ts
- [x] 6. The replacement nudge: plan-flow-scope.test.ts
- [x] 7. Verifier guidance, prompt text, SPEC and docs
