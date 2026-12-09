# QA for names-app

A public site checked in place, and a suite that probes the VM boundary's
name checks (#314, phase 5) as pull request code would. Every connection the
VM opens on ports 80 and 443 goes to the runner's name proxy, which carries
it on only for a declared name that resolved to the address it was sent to.
The suite reaches the declared target by name over HTTP and HTTPS, and a
declared bare address over TLS with no server name; it asks the target's
own address for another name, over TLS and over HTTP, and opens a TLS
connection with no server name and an HTTP request with no Host header to
that address, each of which must fail. qare's own CI runs it inside the VM
only, where the run must be refused, naming each.

- Health: `/` answers 200.
- There is no sign-in and nothing to seed.
