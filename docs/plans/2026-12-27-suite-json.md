# Save a command suite’s JSON output as redacted evidence

Issue #599

## Scope

Save a small record supplied by an unfiltered command suite so a verifier
can read it even after the command cleans up. Enabling this for the mail
self-check is separate work in #597.

## Assumptions

- The profile chooses a basename. The runner reads only the captured bytes.
- A record must be complete and safe to publish. Exit status still matters.

## Tasks

- [x] Check that the verifier gets a redacted receipt and stdout points to it.
- [x] Reject unsafe names, missing, truncated or invalid records and preserve failures.
- [x] Keep existing suites unchanged and document the opt-in.
