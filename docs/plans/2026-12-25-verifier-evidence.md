# Preserve suite, dependency and automatic page update evidence for verification

Issue #587

## Scope

Give the verifier the start and end of long test reports, let callers retain selected lockfiles, and show what happened while a browser assertion waited for a page update. Keep Nare as the model harness. Preserve existing criteria, decision rules, redaction and execution isolation.

## Assumptions

- The saved suite stream is authoritative. Its existing capture limit still applies. Give each end up to 16 KiB after redaction. Keep a middle that fits in one more excerpt and label any gap.
- An include can relax only a default lockfile exclusion. Explicit exclusions take priority.
- Only a driver observation can show a state change. The evidence must distinguish an initially visible result from a result that appeared later. The driver never refreshes the page to make an assertion pass.

## Tasks

- [x] Cover the former 16 KiB boundary, both streams, redaction, missing data and large reports with suite and judge tests.
- [x] Exercise the workflow against a real Git diff with a root lockfile, nested lockfile, generated output and a caller exclusion.
- [x] Replay an automatic update and a stalled page. Retain the relevant row and column headers and show any earlier observation without recording unrelated data.
