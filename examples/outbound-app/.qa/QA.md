# QA for outbound-app

A page behind an HTTP server, built from a Dockerfile whose base is pinned
by digest and whose `RUN` step fetches a page from a host the profile names
in `outbound.hosts`. qare's own CI runs it on the runner and inside the VM
boundary (#314, phase 4), and the two must give the same verdict: inside
the VM the fetch leaves through the runner's allow list, and the pinned base
is read from the images the runner handed in.

- Health: `/up` answers 200 once the server is listening.
- There is no sign-in and nothing to seed.
