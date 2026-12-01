# Sign in through an identity provider running in the stack

Issue #454

## Scope
In: a stub the profile marks `browser: true` is reached by the run's flow
browser by its own host name, through the contained stack's relay, on each
port it answers on. A flow can then sign in through an OIDC authorization
code flow against a stub provider in the stack. An example stack
(`examples/oidc-app`) with a stub provider and an app that signs in only
through it, booted contained through the pipeline's execute steps in CI. The
#424 section of docs/pipeline.md gains the identity provider route.

Out: https on a browser stub (the browser would need to trust the stub's
certificate; the stub answers http, as a stub in a contained stack does).
An uncontained stack: there is no relay, so the browser reaches no stub, and
the run already says why the stack is uncontained. Visual and accessibility
checks, which open the app's own pages only.

## Assumptions
- The browser and the app must use one issuer URL, so the browser dials the
  stub's host on the same port the app does (the port the stub answers on),
  and Chromium's `--host-resolver-rules` maps `host:port` to the relay's
  published address. Chromium keeps the `Host` header the page named, so the
  provider sees its own issuer host.
- The relay publishes each browser stub port on 127.0.0.1 only, on a free
  port the run allocates the way it allocates the app's. A port docker picks
  is not reachable from a container on the host network under Docker
  Desktop, which this change found when it booted the example there.
- A browser stub with no `ports` is reached on port 80.

## Tasks
- [x] 1. Profile: `stubs[].browser` is read as a boolean and refused otherwise: profile tests.
- [x] 2. Containment: a browser stub's ports are relay forwards published on 127.0.0.1 with no fixed host port, listed in the plan: stack-egress tests.
- [x] 3. Boot: the boot allocates a host port for each browser stub port, and returns the browser's host map once the relay is up; a port it cannot allocate blocks the boot: boot-egress tests.
- [x] 4. Flow session: the run hands the boot's host map to the flow session, which launches chromium with host resolver rules: flow-playwright and run tests.
- [x] 5. Example: examples/oidc-app with a stub provider, an app that signs in only through it, a flow plan, scripts/oidc-boot.sh and a CI step.
- [x] 6. Docs: docs/pipeline.md identity provider route and example profile, docs/SPEC.md stub field.
