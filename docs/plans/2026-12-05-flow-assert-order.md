# A flow cannot assert order, so a criterion about order is checked by presence and an order regression passes

Issue #498

## Scope
In: a flow action `assertOrder` that asserts named items of one role appear in a given
order inside a container, or hold given positions in it ("the first row"), judged in the
harness's own code from the driver's accessibility snapshot, with the snapshot and the
order it read saved as evidence. The browser and Electron drivers declare it (both have
a snapshot seam). The planner is offered it and told to use it for a criterion about
order or position, and the plan step asks once more for a criterion whose text is about
order when its flow asserts only presence. The verifier is told a presence-only check of
an order criterion is thin evidence.
Out: the MCP driver, whose snapshot is the host tool's own; it leaves `assertOrder`
undeclared, so a plan naming it there is refused at load as for any undeclared action.
Criterion 3 of the issue (the proving ground's `planted-regression` scenario ending
`failed` with criterion 2 a regression) is proven by the proving ground's next run
against a qare release that carries this change, not by this repository's tests.

## Assumptions
- Shape: `{"action":"assertOrder","role":"row","names":["A","B"]}`, with an optional
  `"within":{"role":"table","name":"Tasks"}` container and an optional `"position":1`.
  Without `position` the named items must appear in that relative order, other items
  allowed between them. With `position` the first name must be item `position` and each
  next name the item after it.
- Items are the nodes of `role` in the container, in document order, without descending
  into an item (a nested list's items are not counted). A `row` that holds a
  `columnheader` is a header row and is not an item, so "the first row" is the first
  row of data.
- An item answers a name the way a driver reference does: the name, case and spacing
  aside, is part of the item's label. The label is the item's accessible name, or, for
  an item with none (a `listitem`), the text inside it. An item whose label is the name
  exactly wins over ones that only contain it.
- To read a list item's text, the snapshot keeps the text a node carries inline
  (`- listitem: One`) as an optional `text` field. Nothing else in the schema changes.
- A name no item answers, or a container that is not there, fails the assertion: what it
  named was not there. A name two items answer equally, or two containers, leaves it
  unverified: the reference does not say which. A driver without a snapshot, or a
  snapshot that throws, leaves it unverified.
- The snapshot is read again until the order holds or five seconds pass, as `assertUrl`
  waits out a redirect, and it fails with the order it last read.
- The plan step's correction is a nudge, not a refusal: whether a criterion is about
  order is read from its text with a pattern, which can be wrong, so the second answer
  stands and the first is kept when the second is refused. A `proofNote` saying why no
  order assertion fits stops the nudge.
- Run values may appear in the names, as in other flow strings.

## Tasks
- [x] 1. The plan loader parses `assertOrder` and refuses a bad shape: plan tests.
- [x] 2. The snapshot keeps inline text: snapshot tests.
- [x] 3. `orderMismatch` judges order and position from a snapshot, with header rows,
  nested items, labels, ambiguity and missing items: flow tests.
- [x] 4. `runFlowCheck` runs `assertOrder` through the snapshot seam, waits, saves the
  snapshot and the observed order, fails or stays unverified as above: flow tests.
- [x] 5. The browser and Electron drivers declare it; run values substitute into names:
  driver and run tests.
- [x] 6. The planner is offered `assertOrder` and told when to use it, and a
  presence-only flow for an order criterion is nudged once: plan-step tests.
- [x] 7. The verifier is told presence alone does not show order: judge test.
- [x] 8. Docs: SPEC, schemas.
