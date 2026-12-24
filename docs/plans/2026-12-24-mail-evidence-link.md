# Link saved messages to unverified mail checks

Issue #581

## Scope

Keep the path to the redacted message when a missing code or a delivery
requirement leaves a check unverified. Follow the link from the nested
job's saved result in the mail self-check. Keep the approved criteria,
redaction rules and verdicts unchanged.

## Assumptions

- An unanswered mail check has no message file to link.
- A criterion can have more than one check. A file belongs to the check
  and attempt that saved it.

## Tasks

- [x] Cover missing codes, delivery failures and missing messages.
- [x] Keep the right message path when a different check runs first.
- [x] Verify the nested result and the saved message after output redaction.
