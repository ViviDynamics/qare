# The explore boot runs the base stack uncontained, so stub hosts never resolve there

Issue #485

## Scope

In: the plan job's explore boot runs the base stack contained, as the execute
job's boot does (#382, #408): the step hands `qare explore boot` the image it
runs in as `QARE_IMAGE_REF` (with its digest and tag, as execute does). The
boot fails closed: a stack it cannot contain is never booted beside the model
key. `qare explore boot` then exits 3 and writes `skipped.json` with the
reason, and the workflow plans without exploring, saying why in the job
summary. A contained boot says so in `app.json` and in the summary. The docs
(SPEC, pipeline.md, ADR-0011) say the explored stack is contained and whether
the base boot in the plan job holds under constitution rule 7.

Out: serving stub hosts to the exploring browser (#454 carries them to a
run's browser; exploration only needs the app to come up). Containing image
builds (`docker build` has the network in every job, before any key is
written).

## Assumptions

- The root cause is the step's environment, not core: `containStack` takes the
  resolver's image from `QARE_IMAGE_REF`, and the explore boot step passes
  none, so `containStack` returns `uncontained` with `NO_EGRESS_IMAGE` and the
  stack boots open. Execute (head, base, shards) and the main lane pass it.
- "Fail closed" for exploration means not exploring rather than stopping the
  plan job: an uncontainable stack is the profile's shape, not a boot failure,
  and the plan without exploration is the plan the job wrote before #377.
  A boot that fails for any other reason still stops the job by name.
- Exit 3 is the refusal code the CLI already uses for "qare will not pretend".

## Tasks

- [x] 1. `bootApp` with `requireContainment` refuses a stack it cannot contain, takes down what it started, and never boots it as it is: core tests for no image, an uncontainable stack, and a containment that fails part way.
- [x] 2. `qare explore boot` boots only contained: exit 3, `skipped.json` and no `app.json` when refused; `app.json` says `contained` when up: cli tests.
- [x] 3. The boot step passes `QARE_IMAGE_REF`, `QARE_IMAGE_DIGEST` and `QARE_IMAGE_TAG`, writes whether the stack was contained to the summary, and skips serving on a refusal: workflow tests.
- [x] 4. The real steps boot examples/egress-app contained: its stub answers by the vendor's name, an undeclared vendor and a literal address are blocked: `scripts/explore-boot.sh` in CI.
- [x] 5. Docs: SPEC, pipeline.md, ADR-0011 with the rule 7 conclusion.
