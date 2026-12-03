# Hold a target profile's flows to elements the target showed

Issue #464

## Scope
In: `explore: target` on a target profile; the plan job serving a read-only
browser on the running target to the planner (no boot, no docker access), with
snapshots held to the target's declared hosts; the plan step's existing
grounding guard (`exploredGap`) holding target flows the way it holds base
flows; a criterion whose flow still names an element nobody saw ending
unplannable on its own, so its batch-mates keep their plans; qare's own
profile turning it on; `docs/pipeline.md`; the explore check script.
Out: exploring the head (still refused, ADR-0011); following a flow onto a
declared host other than the target's own origin (flows open by path on the
target, so the planner never needs one); probing the target's health check
before serving it (a target that does not load stops the serve step by name).

## Assumptions
- `explore: target` is the one exploring value a target profile takes, and
  `explore: base` stays the one an app profile takes. Each is refused on the
  other kind, naming the right one. Both need `flavour: web`.
- `qare explore boot` on a target profile boots nothing: it writes `app.json`
  with the target URL and its declared hosts (the target's own host plus
  `target.hosts`) and no `isolation.json`, so teardown reaps nothing. The
  plan job runs it with no docker access.
- `qare explore serve --hosts` holds snapshots to those hosts: a page that a
  redirect took to a host the target does not declare is not snapshotted.
  Navigation stays on the target's origin, as it stays on the base app's.
- A flow element the explored app never showed is corrected once, as today.
  When the second answer still names one, that criterion is marked
  unplannable with the reason, and the rest of the batch is kept. Today the
  whole batch was lost; this applies to `explore: base` too.
- The blocked verdict made only of unplannable criteria already stays green
  (`the planner could not plan it`), so no pipeline change is needed there.
- qare's own QARE run executes with the newest published release the base
  contains, and that release's profile loader refuses `explore: target`. So
  the change ships in two pull requests: this one (the code, docs and check),
  and a follow-up that turns on `explore: target` in `.qa/config.yml` once a
  release carrying this code is published.

## Tasks
- [x] 1. Profile: `explore: target` on a target profile, refused elsewhere: core profile tests
- [x] 2. Plan step: an unseen element after the correction makes that criterion unplannable, its batch-mates kept: core plan-explored tests
- [x] 3. Serve side: snapshots held to the declared hosts: core explore-page tests
- [x] 4. CLI: `qare explore boot` for a target writes the target and its hosts and boots nothing; `serve --hosts`; `qare plan --explore` accepts a target profile: cli explore tests
- [x] 5. Pipeline: the plan job explores a target with no boot and no docker access: cli pipeline-explore tests
- [x] 6. The explore check script (check=target), docs
- [ ] 7. Follow-up pull request: qare's own profile says `explore: target`, and QA.md tells the planner
