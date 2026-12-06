# With explore: base, a flow names a control by the base's label, so a criterion about a renamed control fails at the head

Issue #504

## Scope
In: a flow element may name a control by the label the change gives it, with
`renamedFrom` naming the label the explored snapshot showed. Code holds it to the
snapshot under the old label (provenance stays what the bridge recorded) and to the diff
(a removed line carries the old label, an added line the new one), then the head runs
the new label. At the base, where the old label stands, the element actions (click,
type, choose, waitFor and the secret-typing actions) reach the control by its old label,
so the base can still be compared; an assertion is never relabelled, since it asserts
what the head must show. The plan step asks once more when a flow names a control by a
label the diff only removes. A suite check whose filter fills a token that stands alone
as the runner's operand, and matches no path the checkout or the change carries, is
asked about once too. At run time, a filtered suite that exited non-zero with a report
that shows no test ran has disproven nothing: unverified, not failed.
Out: the verifier reading failed criteria. Its findings may only lower an outcome
(CONSTITUTION 3), and a failed criterion turned unverified would raise the verdict, so a
false failed is prevented in the plan and in code, never argued down by a model. A
renamed landmark or container above the control (only the control's own name is
relabelled). Criterion text is unchanged; proving-ground criterion 2 of `renamed-label`
ending proven is shown by the proving ground's next scored release.

## Assumptions
- Shape: `{"role":"button","name":"Log out","at":"document/banner/navigation \"Main\"/button \"Log out\"","page":"/tasks","renamedFrom":"Sign out"}`.
  `name` and the last step of `at` are the head's label (parsePlan's terminal rule is
  unchanged); the snapshot path with the last step's name set to `renamedFrom` must be
  in the snapshot of `page`.
- The diff backs a rename when some removed line holds the old label and some added
  line holds the new one, each as a whole word run, raw or HTML or JSON escaped. A label
  built at run time from parts is not backed, and the planner is told to mark the
  criterion unplannable or name what the head shows some other way.
- A label "only removed" is one that some removed line holds and no added line does.
- A filter "stands alone" when its placeholder is the whole token and the token before
  it is not an option that takes a value (a `-x` or `--name` without `=`).

## Tasks
- [x] 1. parsePlan accepts `renamedFrom` on a role-and-name element and refuses it on a test id, empty, or equal to `name`: plan.test.ts
- [x] 2. exploredGaps holds a renamed element to the snapshot under its old label and to the diff: plan-explored.test.ts
- [x] 3. At the base, element actions use the old label and assertions keep the new one: flow-renamed.test.ts and a two-sided run test
- [x] 4. A flow naming a label the diff only removes is asked about once: plan-explored.test.ts
- [x] 5. A standalone suite filter that matches no path is asked about once: plan-suite-filter.test.ts
- [x] 6. A filtered suite that exits non-zero and ran no test is unverified: run suite test
- [x] 7. Prompt, SPEC and pipeline docs say all of the above
