# Start the boundary resolver without guessing a free port

Issue #579

## Scope

Let the kernel assign the loopback listeners in the command test. Report
their bound ports for a port-zero request and release resources if startup
fails. Keep the VM runner's line protocol, policy and timeouts unchanged.

## Assumptions

- UDP and TCP can receive different ports when the caller asks for port zero.
- A bind error must reach the caller before it sees a readiness signal.

## Tasks

- [x] Exercise the resolver and the name proxy using the actual bound ports.
- [x] Hold a port open and check for an immediate command error and cleanup.
- [x] Verify the control messages, DNS answers and both failed binds in regression tests.
