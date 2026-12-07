# QA for internet-build-app

A page behind an HTTP server, built from a Dockerfile whose `RUN` step
fetches a page from the internet. It exists so qare's own CI shows what a
run inside the VM boundary does with such a build before the VM has a
network (#314, phase 3): the build fails, and the run is blocked naming it.

- Health: `/up` answers 200 once the server is listening.
- There is no sign-in and nothing to seed.
