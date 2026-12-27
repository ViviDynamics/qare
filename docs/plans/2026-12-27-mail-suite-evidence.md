# Retain the message after the mail self-check

Issue #597

## Scope

Let the verifier inspect the saved, redacted message after the nested job
cleans up. Keep the approved criteria and independent verdicts unchanged.

## Assumptions

- The profile can opt an unfiltered command suite into a single JSON output.
  Only the runner chooses where to write evidence. It reads no path from a suite.
- A missing, unreadable or oversized record cannot establish success. A
  nonzero exit still carries the original failure.

## Tasks

- [x] Exercise the mail suite through the checkout profile and follow the
  evidence link offered to the verifier.
- [x] Check missing, malformed, truncated and sensitive output.
- [x] Document the output contract and exercise the evidence redaction used before upload.
