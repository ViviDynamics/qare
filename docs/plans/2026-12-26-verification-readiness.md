# Explain skipped checks and rehearse a profile

Issue #591

## Scope

Give PR authors a draft when collection finds no criteria. Show setup
problems in both onboarding commands. Run a suite or the active ledger
on demand and save local evidence. Changes to publication policy and
approval of new criteria stay with the maintainer.

## Assumptions

- Suggestions use fixed language selected from path categories. Text supplied
  by the PR never becomes part of a bot-authored draft.
- Static setup advice cannot prove a run. The rehearsal is explicit and uses
  the normal execution harness with a local output directory.
- A rehearsal can check a new suite before a ledger exists. It never edits
  the ledger, requests a model or publishes to GitHub.

## Tasks

- [x] Exercise a skipped PR and an edit in the fake GitHub server. Verify the
  draft stays separate from checks, decisions and issue text.
- [x] Exercise incomplete workflow wiring, browser configuration and unwanted
  network calls through init and readiness on disposable repositories.
- [x] Run a real local check and failing, missing and unverified controls.
  Check evidence and ensure a rehearsal cannot record a pass on main.
