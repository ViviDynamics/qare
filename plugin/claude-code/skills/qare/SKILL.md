---
name: qare
description: QA a change with qare. Boots the app against stubbed services, checks acceptance criteria with executed evidence, and lets code decide the verdict. Use before pushing, on a pull request, or whenever a qare verdict, ledger, or plan is asked about.
---

# qare: QA with evidence, decided by code

qare is an external engine, not a persona. You never decide quality
yourself and you never judge evidence: you run qare, then read what it
wrote. Everything in this skill follows the repo constitution
(`CONSTITUTION.md`): verdicts are computed by qare's code, evidence is
produced only by the harness, criteria change only through review, and
every path fails closed.

## Running qare

All engine access goes through the CLI (or the MCP server, or the GitHub
Action). From this plugin you only use the CLI:

- For help writing a requirement, use the project's `qare-author` skill. Offer `qare init --author-only` to install it or `--author-skill` during setup. Draft in chat and wait for approval of the exact text and destination before saving.
- `qare init [path] [--target <url>] [--health <path>]`: onboard a repo. It writes a starting `.qa/` profile and the workflow that calls the qare pipeline, never overwrites either, and ends with the gaps `qare readiness` still reports. A repo with no compose file needs `--target <url>`, and `--health <path>` when the app's root answers with a redirect. The `TODO(qare init):` lines it leaves are for a person who knows the app; do not invent their answers.
- `qare check "<criterion>"... [--profile <dir>]`: check criteria stated in plain words. It plans them through nare, runs and judges them, prints each outcome, the verdict and the evidence directory, and exits like `qare run`. Use it for "check that this works" when there is no issue or diff. The MCP server's `check` tool is the same entry.
- `qare run` — plan, execute and judge; writes evidence and `result.json`.
- `qare judge` — re-judge from existing evidence. Its verifier needs `--plan` and `--diff`; `--runner none` judges without it.
- `qare ledger` — inspect the criteria ledger.
- `qare redact --evidence <dir> [--profile <dir>]` — redact an evidence directory in place before publishing it; fails, naming the file, when it meets one it cannot vouch for.
- `qare reap [project...]` — tear down the named compose project qare booted, or, with no names, every running project qare booted (`qare-*`). It is the cleanup for a canceled or crashed run, so its leftovers stop holding the port and network; the no-names sweep downs active runs too, so use it only when no qare run is left working.

If the CLI is not installed, say so and stop; do not approximate qare by
writing checks or verdicts yourself.

## result.json is the machine contract

Every run finishes with a `result.json` inside the job's evidence
directory. It carries:

- `schemaVersion` ("1"), `verdict` (`passed`, `failed`, `blocked`,
  `refused`, or `waived`), and a `criteria` array whose entries are
  `proven`, `failed`, or `unverified` with evidence paths.
- Optional `job.id` and `waived` (array of `{ criterionId, by }`).
- Optional `target` (`{ url, comparison: "none" }`) when the run checked an
  app qare did not boot: there was no base revision, so never describe
  such a run as having found no regressions.

Read it; never edit it, and never hand-write one. A hand-written or
edited result is a schema violation, and the hook below treats it as
such.

## Stop hook

The plugin wires a Stop hook (hooks/hooks.json, hooks/stop.mjs). When a
conversation turn ends, the hook reads qare's result.json and maps the
verdict to its exit code:

- `passed` — exit 0, the stop proceeds.
- `failed` — exit 2, named message `QARE_FAILED`; fix the change and
  rerun qare.
- `blocked` — exit 2, named message `QARE_BLOCKED`; fix the run setup.
- `refused` — exit 2, named message `QARE_REFUSED`; read the named
  reason in result.json.
- `waived` — exit 2, named message `QARE_WAIVED`; a human waiver is not
  a pass.
- Missing or malformed result — exit 2 with a named `QARE_RESULT_*`
  error. Fail closed, always.

The hook finds result.json in this order: first CLI argument, then the
`QARE_RESULT_PATH` environment variable, then a `result_path` field in
the hook's stdin JSON, then the default `<project>/.qare/result.json`.
Set `QARE_RESULT_PATH` (or pass the path) when the job's evidence
directory is not `.qare/`.

The hook contains no engine logic. It only reads and shape-validates
result.json; it cannot compute or change a verdict.

## Verifier subagent

After a run, you may ask the read-only `qare-verifier` agent to review
the evidence behind a verdict. Its only permitted outcome changes are
confirmations and downgrades: it may argue that the evidence does not
support a `proven` criterion, which should be recorded as an outcome downgrade in qare's next run (never an upgrade).
It never upgrades an outcome and never introduces a verdict; verdicts
stay in qare's code. Criteria themselves change only through review, as
pull requests against the ledger.
