# Organization settings for QARE (#617)

## Scope

Share four numeric model settings between repositories. Use an explicit local
catalog or a selected, immutable repository policy in the reusable workflow.
Keep the profile, ledger, model route and execution boundary unchanged.

## Assumptions

Operators control the catalog. A repository reviews its own lock. Workflow
inputs have authority only from a trusted caller. An unenrolled repository
keeps its existing behavior. Deployment follows a qualified release and a canary.

## Tasks

- [x] Validate and resolve optional local settings, inspect them offline and
  use them for planning, verification and advisory calls.
- [ ] Export only the selected numeric layers. Bind each hosted run to the
  approved pin, consumer, image, revisions and attempt.
- [ ] Check stage-specific settings before model access in both lanes.
- [ ] Exercise real workflow steps with synthetic inputs and document rollback.
- [ ] Review, run the full quality gate and ship through CI.
