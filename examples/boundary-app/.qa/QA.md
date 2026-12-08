# QA for boundary-app

A page behind an HTTP server, and a suite that probes the VM boundary
(#314, phase 4) as pull request code would: root in the guest, through the
guest's docker. It reaches the one host `outbound.hosts` declares, and tries
an undeclared name, a stub's host, a literal address, the instance metadata
address, the platform agent address, the runner's own address, IPv6 and UDP,
each of which must fail. qare's own CI runs it inside the VM only, where the
run must be refused, naming each destination.

- Health: `/up` answers 200 once the server is listening.
- There is no sign-in and nothing to seed.
