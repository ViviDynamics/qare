# QA for internet-build-app

A page behind an HTTP server, built from a Dockerfile whose `RUN` step
fetches a page from a host the profile does not declare. It exists so qare's
own CI shows what a run inside the VM boundary does with such a build (#314):
with no network (phase 3) the build fails and the run is blocked naming it;
with the network boundary (phase 4) the lookup is refused at the runner, the
build fails, and the run is refused, naming the host.

- Health: `/up` answers 200 once the server is listening.
- There is no sign-in and nothing to seed.
