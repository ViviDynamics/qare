# Proving ground: block a release on a false proven

Issue #483

## Scope
In: every release is published with `--latest=false` and moves no shared
image alias; a Promote workflow marks the newest release cleared by the
proving ground's public score latest and moves the `latest` and month-line
image aliases to it; an admin override that names every scenario with a false
proven; docs/pipeline.md "Releases and the gate".
Out: changing what the pipeline's run summary compares against (it names the
newest published release, which a pin to an older release should still hear
about); the proving ground's own scorer, which picks the newest published
release instead of the latest one in its own pull request.

## Assumptions
- No credential crosses repositories: the gate reads the proving ground's
  `results/<release>.json` and `scenarios/` listing through the public API
  with qare's own workflow token.
- A score clears a release only when it covers every scenario the proving
  ground holds, so a partial score of a few scenarios never clears one.
- The override needs a full score too: it waives a false proven, not a
  missing score.
- Only a release newer than the latest is promoted, so the aliases never
  move backward.

## Tasks
- [x] 1. The gate's decision: `packages/cli/test/release-gate.test.ts` runs
  `scripts/release-gate.mjs` against a fake API (cleared, waiting, blocked,
  partial score, override granted and refused).
- [x] 2. The release workflow publishes without latest and moves no alias;
  the Promote workflow promotes on the gate's answer alone: the workflow
  tests in `release-gate.test.ts`, `workflow.test.ts` and
  `workflow-pins.test.ts`.
- [x] 3. docs/pipeline.md "Releases and the gate", and the README line.
