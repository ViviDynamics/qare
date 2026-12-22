# Recover from a Docker writer lock during image export

Issue #563

## Scope

A build can fail while another exporter holds the same writer for a few
milliseconds. The nested mount paths can also push the actual cause past
the end of the failure summary.

## Approach

- Recognize Docker's terminal writer lock diagnostic on a failed build.
  Build progress, other errors and cancelled processes do not qualify.
- Retry once with the same Compose invocation and only the time left on
  the original clock. Start the stack only after the build succeeds.
- Preserve failed attempts in the log and show the cause within the
  existing summary limit. Test both recovery and refusal to start with
  synthetic Compose output and a controlled clock.
