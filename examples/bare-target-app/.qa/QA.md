# QA for bare-target-app

A public target given as a bare address, checked in place, and a suite that
probes how the VM boundary's name proxy treats it (#314). A connection to a
bare address sends no name, so the target's own address counts as a
declared address: the health check, the command check and the suite reach
it over TLS with no server name, and over HTTP with no Host header. The
suite also opens TLS with no server name to the address the declared
example.com resolved to, and to an address no profile names, each of which
must fail. qare's own CI runs it inside the VM, as a caller who leaves
execute-vm unset on a GitHub-hosted runner gets it, where the run must be
refused, naming those two.

- Health: `/cdn-cgi/trace` answers 200.
- There is no sign-in and nothing to seed.
