# Verify PR edits and report current coverage

Issue #567

## Scope

Give authors an actionable result when a PR has no criteria, then verify
criteria added in a description edit. Count current passes on the default
branch in fleet coverage and update the shared nare wheel. Keep issue
precedence, identity selection and execution isolation intact. No changes
to pass recording, model choice or verdict policy.

## Assumptions

- The standing report's rules for expiration and changed entries apply to fleet coverage.
- An edit to a description may change linked issues as well as inline criteria.
- Only the caller can subscribe to edited events. Callers without this trigger still support a push.

## Tasks

- [x] Pin the released nare wheel and run the offline contract tests.
- [x] Count current main passes. Test expiration, edits and missing or unreadable records.
- [x] Report a skip on the PR. Test replacement, failure handling and identity boundaries.
- [x] Enable description edits in generated and local callers. Test trigger and concurrency behavior.
