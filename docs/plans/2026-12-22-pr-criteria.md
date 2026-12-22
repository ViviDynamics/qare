# Check criteria from the pull request description

Issue #560

## Scope

Use criteria the author writes in the pull request when the issues it closes
supply none. Keep the existing planner, evidence, verdict and ledger rules.
Do not infer requirements from a diff.

## Assumptions

- Read all linked issues first. A malformed section or a fetch error stops
  collection. A PR body cannot replace a requirement in an issue.
- Markdown examples and hidden template instructions are common in PRs.
  Ignore fenced code and HTML comments when reading the description.
- A change that states no criteria still skips planning. The summary and a
  notice must explain what was skipped and what the author can do next.

## Tasks

- [x] Exercise the CLI with visible criteria, examples, comments and malformed input.
- [x] Run the collect script against local PRs with and without linked criteria.
- [x] Update the installer, init guidance, quickstart, pipeline documentation and self-checks.
