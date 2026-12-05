# ADR-0011: the plan job boots the base app to explore it, and the steps that run it hold nothing

Date: 2026-11-21
Status: accepted

## Context

The exploration channel (#87) lets the planner look at the running app before
it names the elements a flow acts on: a browser and a small tool server run
beside the app, and only tool calls and their results reach the model
session. Until #377 nothing in the pipeline reached it, so flow selectors were
guessed from the diff and QA.md.

The pipeline splits jobs by credential (constitution rule 7). plan holds the
model key and checks out only the base revision; execute runs the pull
request's code and holds no secret. Exploring means a model session steering
a browser through a running app, and the session has to be in the job with the
key. So the question is which app may run in that job, and with what access.

#87 settled the first part: exploring the head needs the sandbox split,
because the head is pull request code, and exploring the merge base or a
deployed target does not, because no pull request code is beside the app.

## Options

| Option | Why not, or why |
| --- | --- |
| Explore the head in execute and plan from there | execute holds no key by design, and a model session needs one. This is the sandbox split #87 describes, and it is not what #377 asks for |
| A separate no-secrets job that serves the base app to plan over the network | Jobs on GitHub-hosted runners are separate machines with no network path between them. A tunnel would be a new external service on the path of every tool call |
| Boot the base app in the plan job, in the planner's own container | The process that holds the key would also hold the runner's docker, and with it every container on the machine |
| **Boot the base app in the plan job, in steps of their own that hold nothing** | Chosen |

## Decision

A profile opts in with `explore: base`. Absent or off, the plan job is what it
was. On, the plan job runs four extra steps around the plan step:

1. **Boot.** `qare explore boot` in the web image, handed the runner's docker
   as execute is (ADR-0005), builds the base app from the base checkout, seeds
   it and exits, leaving it up. It never uses the prebuilt base image (#381):
   that image is trusted by its revision label, and a label is whatever its
   pusher wrote. In execute, which holds nothing, the label check is enough;
   beside the key it is not, because a registry the pull request's own CI can
   push to would put pull request code on the machine that holds the key. The
   build cache is not read either.
2. **Serve.** `qare explore serve` in the web image, on the runner's network,
   with no docker access and nothing mounted but the directory its ready file
   lands in and, since #488, the base profile, read-only: the browser and the
   exploration server. Navigation is held to the booted app's origin, so a
   prompt injected through the diff cannot point the browser at the runner's
   metadata service or another port. With `app.login`, it signs a second
   browser in through the app's password form with the fixture's QA-only
   account, which is the repository's own committed test data and no secret
   of the pipeline's; the password never crosses the channel.
3. **Plan.** The plan step gains `--network host` and `--explore <endpoint>`,
   and nothing else. Inside it, a bridge on loopback speaks MCP to nare
   (`--mcp-config`, with `--tools` naming only the channel's tools) and makes
   each call across the channel with the channel's own client, fencing every
   result as untrusted data and recording each page it snapshotted.
4. **Teardown.** The serve container is removed and the boot's compose project
   reaped, whatever the plan did.

None of these steps names a secret, and the boot and serve steps run before the
plan step writes the key file. While the key exists, the only process qare
started that has the runner's docker has already exited.

The model plans and code decides: every element a planned flow names must
carry the page it was read from and its path in that page's snapshot, and both
must be ones the bridge recorded. Anything else is corrected once and then
refused, like any other plan gap.

A boot, seed or serve that fails stops the plan job by name (rule 6): the
profile asked for flows planned against the app, and a plan written blind is
not that.

## Consequences

- The base revision's own containers (its compose services, built from its own
  tree) run on the machine while the plan step holds the key. That is code the
  repository already merged, the same trust the plan job already places in the
  base checkout's profile and QA.md. A profile whose base compose file reaches
  for something a pull request can write, a mutable image tag its CI pushes for
  instance, should not turn exploration on. pipeline.md says so.
- The plan job needs docker compose on the runner when a profile explores, as
  execute does when a profile boots an app.
- `capture` is not served over the bridge: nare hands an MCP result to the
  model as text, so a screenshot would arrive as a base64 string the size of
  the page.
- The host MCP channel (#93) still reaches nare as environment no nare release
  reads. That is its own follow-up, not this decision. #399 closed it the same
  way; ADR-0012 records how.

## Amendment: the explored stack is contained, or not booted (#485)

Date: 2026-12-05

The decision above said the boot uses "the same recipe, stubs and seed the
base side of a run uses", and the step did not hand the boot the image its
stack's resolver and relay run from (`QARE_IMAGE_REF`). A boot with no such
image boots the stack as it is (#382 lets a run do that, and says so in its
evidence), so the base revision's services ran with the runner's network on
the machine that holds the model key, and a declared stub host never
resolved. The execute job's boots (head, base and shards, on a pull request
and on the main lane) all hand it the image and were contained throughout.

Now:

- The boot step hands `qare explore boot` the image it runs in as
  `QARE_IMAGE_REF`, with `QARE_IMAGE_DIGEST` and `QARE_IMAGE_TAG`, as
  execute's run step does. The stack runs on internal networks, the run's
  resolver answers the declared stub hosts and nothing else, and a relay
  carries its published ports.
- The boot is contained or it does not happen. Where a run would go on
  uncontained (no image, a stack no network can hold, a containment that
  fails part way and was undone), the explore boot refuses: nothing of the
  stack is left up, `skipped.json` names why, and it exits 3. No caller
  option turns that off.
- On that refusal the plan job does not stop. It plans without exploring, as
  it does with exploration off, and its summary says the base app was not
  explored and why. An uncontainable stack is the shape of the profile's
  compose file, not a boot that failed, and the plan written without
  exploring is the plan the job wrote before this decision. A boot, seed or
  serve that fails for any other reason still stops the job by name (rule 6).
- The summary says, for every explored base app, whether it was contained.

### Constitution rule 7

Rule 7 holds the step that executes pull request code to no model key, no
GitHub token and no egress beyond the declared stubs. The explore boot
executes none: it builds and runs the base revision, which the repository
already merged, and it holds no key or token itself (the steps that boot and
serve run before the plan step writes the key, and name no secret). So the
base boot in the plan job is not what rule 7 forbids, and it stays
acceptable on the terms of the decision above, including its caveat about a
base compose file that reaches for something a pull request can write.

What was not acceptable was the egress: services of any revision running
open beside the key is the exposure rule 7 exists to close, even where the
code is trusted. With this amendment the base revision's services reach only
the declared stubs, the same bound rule 7 sets for pull request code. The one
remaining network access is the image build in the boot step, which happens
before the key is written, as every job's builds have the network.
