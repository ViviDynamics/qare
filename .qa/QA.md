Executable unit tests (#523): a criterion about what qare's code does (a
package's behaviour, what the plan step or the judge does with a model's
answer, what a workflow step does) is proven by the repository's own vitest
tests, run with the declared unit-test command:

    node -- .qa/checks/unit-test.mjs packages/<package>/test/<name>.test.ts <pattern>

Plan it before any grep of the source: a grep shows that a line exists, and
the verifier does not count it as proof of behaviour. The command runs one
test file of one package from a build of this pull request's own workspace,
which the workflow's build job made and handed over, held to the checkout's
files, so the tests run against the change. It is contained like every
command: no network and a read-only checkout.

- Which file: the tests live beside their package. Source in
  `packages/core/src/<module>.ts` is tested in `packages/core/test/`, by
  files named after the module or the behaviour (`plan-*.test.ts` for the
  plan step in `plan-step.ts`, `judge-*.test.ts` for the judge and its
  verifier in `judge.ts`, `<module>.test.ts` otherwise). The CLI
  (`packages/cli/src`) is tested in `packages/cli/test/`, the action's
  scripts (`packages/action/src`) in `packages/action/test/` and the MCP
  server in `packages/mcp/test/`. The workflows under `.github/workflows/`
  are held by the structural tests `packages/cli/test/pipeline-*.test.ts`
  and `workflow*.test.ts`, and this profile by
  `packages/core/test/self-profile.test.ts`, `repo-profile.test.ts` and
  `qa-*.test.ts`. A test the change adds or edits, shown in the diff, is the
  one to name first.
- Which tests: the pattern is one token, matched as a regular expression
  against each test's full name (its describe titles and its title, joined
  by spaces). Write a space as `.` and end the pattern with `.*`, as in
  `build.handed.over.*`: without it, a pattern that ends in a dot and a word
  reads as a file name, and the plan step refuses it as a path the run does
  not carry. No backslash: a command may not carry one. The whole file
  runs, and the run counts
  the tests the pattern selects from vitest's report: it must select at
  least one and fewer than all of them, so name the tests that exercise the
  criterion, not the file's common word.
- Give the check `timeoutMs` 180000: unpacking the build takes seconds.
- A test that spawns git or jq runs: the build carries static, checksummed
  copies of both (#548), first on the tests' PATH, still with no network and
  a read-only checkout. So the workflow's own step scripts, run by their tests
  with docker stubbed (such as `pipeline-ran-nothing`), are shown with the
  unit-test command too. The unpacked build carries no `.git`, so a test that
  reads the repository's own history fails here.
- What cannot run here: a test that spawns docker, npm or pnpm, which neither
  the image nor the build carries. Such a file runs nothing: the command
  exits 77, the criterion comes back unverified, never failed, and the run
  warns of it. It decides nothing, so never name one: name another file that
  covers the behaviour, or mark the criterion unplannable naming the file and
  the program it needs.
  Files known to: in cli `pipeline-runner-safety` (it spawns docker); in
  action `requeue` (it reads the repository's own git history, so it fails
  here rather than running nothing). The node --test files under `plugin/`
  and `examples/test/` are not vitest files and do not run here either.
- When the run has no build (a pull request whose workspace does not
  build), the command says so, exits 77, and the criterion is unverified.

Executable mail self-checks (#290): these criteria describe qare's source,
not the Wikipedia application. Never substitute a Wikipedia password-reset
flow or a real mailbox for a check of the harness's parser or evidence writer.
The profile declares two checks that run the changed checkout in the published
Node image, without a build, test runner, network, model or credentials:

- Quoted Authentication-Results values: `node -- .qa/checks/mail-evidence.mjs quoted-auth`.
  It invokes the checkout's parser and asserts that spaces around equals signs
  in quoted reason and selector values survive. Its output contains the actual
  parsed values.
- A mail check whose message carries no code: `node -- .qa/checks/mail-evidence.mjs missing-code`.
  It invokes the checkout's runJob with a controlled message and boot adapters,
  opens that job's `result.json` and follows the single evidence link from
  the unverified mail criterion to its redacted `message.json`. It checks the
  message and the delivery proof against the same named check. In the output,
  `nestedRun` identifies the job, mail check, missing-code reason and linked
  evidence. `readBack` gives the path and byte count read from that link.
  `message` contains the saved delivery details and `proof` the mail proof.

Choose the declared mail-self-check command with the matching check name for
these behaviours. The source loader uses Node's TypeScript transformer and the
image's shipped production YAML dependency; it does not use the image's built
qare as the thing under test. Scratch is restricted to .qa/checks/scratch.
The profile has no mailbox for mail checks against its target.

Executable pipeline default checks (#380): the pipeline's flake retries and
quarantine, its default planner diff exclusion and its blocked-check opt-in are
proven by `node -- .qa/checks/pipeline-defaults.mjs <check>`, the declared
pipeline-defaults-check command, with check `flake`, `exclude` or `blocked`.
They run the workflow's own step scripts with docker and git stubbed and the
checkout's core source, without a build. Choose them for those criteria, or
the unit-test command on the pipeline's structural tests.

Executable http check checks (#378): the http check kind's plan shape and
bounds, its evidence, its code-decided verdict and its place in the planner's
prompt are proven by `node -- .qa/checks/http-check.mjs <check>`, the declared
http-check command, with check `plan`, `record`, `judge` or `planner` (`record` is the one that
prints the http.json evidence an http check writes). They
run the checkout's core source without a build, with the app under test
standing in for fetch in the same process, so they need no network, model or
credentials. Choose them for those criteria, never a grep of the source or a
Wikipedia page: the target has no API of its own to send an http check to.

Executable pinned stack checks (#408): a contained service keeping every
network it had (the implicit `default` included, `ipv4_address` kept), the
unit test that covers it, the relay and the resolver reaching services by
the addresses the run reads from the daemon and not by name, and a stack
the run cannot finish containing booting uncontained with the reason are
proven by `node -- .qa/checks/pinned-stack.mjs <check>`, the declared
pinned-stack-check command, with check `merge`, `unit`, `boot`, `sink`,
`uncontained` or `ci`. They run the checkout's core source without a build,
with compose and docker standing in and every service name lookup failing,
so they need no daemon, network, model or credentials. Choose them for
those criteria, never a grep of the source. The real docker boot of
examples/pinned-app is CI's compose-boot job (`ci` prints that step).

Executable boot failure checks (#407): a booted stack that did not come up
(compose up exited, health, watchdog, containment, seed) read before any
down, each service's last 200 log lines saved redacted at
`<side>/services/<service>.log`, result.json `boot` and `base.boot` naming
each service, its exit code and its last 20 lines, the names a contained
stack looked up before it failed recorded in `egress`, and the comment
naming the service, its exit code and its last lines are proven by
`node -- .qa/checks/boot-failure.mjs <check>`, the declared
boot-failure-check command, with check `boot`, `health` (health check and
watchdog paths), `run`, `base`, `seed`, `example` (the crash-app example's
own service command, run for real, and the comment showing its line) or
`ci`. They run the checkout's core source without a build, with compose
standing in, so they need no daemon, network, model or credentials. Choose
them for those criteria, never a grep of the source. The real docker boot of
examples/crash-app, whose service prints a known line and exits 1, is CI's
compose-boot job (`ci` prints that step).

Executable command boot checks (#379): booting an app by `app.boot: { command,
image, port }`, its run against health, seed, checks and suites, isolation of
concurrent runs with reap, and `qare init` offering the command form are proven
by `node -- .qa/checks/command-boot.mjs <check>`, the declared
command-boot-check command, with check `boot`, `run`, `isolation` or `init`.
They run the checkout's core source without a build, with compose standing in
for docker and reading the project file the run writes, so they need no daemon,
network, model or credentials. Choose them for those criteria, never a grep of
the source: a grep shows that a string exists, not that the boot works. The
real docker boot of examples/command-app is CI's compose-boot job.

Executable fleet report rate checks (#465): the fleet config's window and
target, the proven-or-failed rate counted from each pull request's latest run
in the window, the target's status, and what makes the rate unread are proven
by `node -- .qa/checks/fleet-rate.mjs <check>`, the declared fleet-rate-check
command, with check `config`, `rate`, `target` or `read`. They run the
checkout's core and action source without a build, with the repositories read
standing in for GitHub's API, so they need no network, token or model. Choose
them for those criteria, never a grep of the source: a grep shows that a
string exists, not that a rate is counted or refused.

Executable faster booted run checks (#381): each job's wall clock in the
metrics record and the standing report, collect running the published image,
a prebuilt base image, `base.criteria` defaulting to `ledger`, and the opt-in
build cache are proven by `node -- .qa/checks/faster-runs.mjs <check>`, the
declared faster-runs-check command, with check `jobs`, `collect`,
`base-image`, `ledger-default` or `build-cache`. They run the workflow's own
step scripts and the checkout's core source without a build, with curl,
docker and compose standing in, so they need no daemon, network, model or
credentials. Choose them for those criteria, never a grep of the source: a
grep shows that a string exists, not that the base side or the cache works.

qare repository QA profile (self-run target).

What this is: the profile qare's own self-run executes, so a pull request
that links flow criteria runs them for real instead of being refused for
want of a profile (#128). The repository has no app of its own to boot, so
the profile names a target (#122): the public site the examples use, checked
in place. qare boots nothing, stubs nothing, and compares nothing with a
base revision, because there is none.

What a check looks like: a flow's `open` takes a path on the target, which
resolves against the target URL, and the typed actions drive the browser.
Searching for an article and reading the results page, where the top entry's
snippet opens with the names that prove it is hers:

    - { action: open, url: /wiki/Main_Page }
    - { action: type, element: { role: searchbox, name: Search Wikipedia }, value: Ada Lovelace }
    - { action: click, element: { role: button, name: Search } }
    - { action: assert, text: Augusta Ada King }
    - { action: assert, text: Countess of Lovelace }

Search the way the example does: click the Search button rather than a
suggestion under the search box, because the suggestions are several links
with overlapping names and the run refuses an element it cannot resolve to
one.

The planner sees the target before it plans (#464): the profile says
`explore: target`, so the plan step can navigate the live site and snapshot
its pages. Every element a flow names is read from a snapshot of the page the
flow is on, and carries that page and its path in the snapshot. An element no
snapshot showed is refused, and its criterion ends unplannable, so a flow is
only ever one Wikipedia really has. Snapshot only the pages a flow visits: a
Wikipedia page's snapshot is long.

Boundary: the target is the live site, so the run needs the network, and a
page that cannot be reached is reported unverified or blocked, never failed.
The checks drive a browser, so the run executes in the published web image
(#88): the profile names `flavour: web`, and the pipeline's execute step pulls
the flavour the profile names.

What qare is: a harness a repository points at its own pull requests. The
pipeline collects criteria from linked issues or the PR, the planner turns each one
into checks, the runner executes the plan, and the judge reads the evidence
against the criterion. The planner is a model: it plans well only when the
profile tells it the truth about what a check can do here.

What qare's own criteria are usually about, and how each is shown in real
development:

- A package's behaviour: its vitest tests, run with the unit-test command and filtered to the behaviour, or its executable source self-check when one is declared for it.
- The CLI's behaviour: the CLI's own vitest tests, which drive its main with fixtures, run with the unit-test command.
- The pipeline contract: the workflow's structural tests, run with the unit-test command.
- For description and title edits, `packages/cli/test/pipeline-caller.test.ts`
  evaluates the generated caller's conditions against events. Use the pattern
  `generated.caller.runs.*`. For empty collection through the skip notice
  and its replacement, `packages/cli/test/pipeline-summaries.test.ts`
  runs the workflow steps against a local GitHub API with `empty.collect.reaches.*`.
  The generated file is also parsed in packages/core/test/init.test.ts.
- The action package exercises its GitHub API adapter with a local fake.
  Use packages/action/test/fleet-report.test.ts for current passes and stale
  entries and packages/action/test/identity-commands.test.ts for skip notices
  followed by a verdict on the same pull request.
- A flow against a running site: the kind this profile's target covers.

What a self-run can and cannot show. The executing job runs the published
image against a raw checkout of the pull request: it installs and builds
nothing itself, and the image carries no package manager, no git and no jq.
The build job supplies the workspace for the unit-test command (vitest,
static git and jq), and the checkout's pinned nare wheel for two scripts.

Use the profile commands below even on a pin-only change. A script under
`scripts/` is a direct run input only when it appears in the diff.

- For the core wheel installation and derived recipes, run
  `node -- .qa/checks/nare.mjs install`. It runs `scripts/nare-install.mjs`,
  which exercises the core Dockerfile's install step offline with a local
  wheel and a temporary pip target, checks the installed hash, import and
  CLI version, and checks how each flavour takes its base. For changes to
  the image recipes, install probe or build wiring, the QARE build job
  also runs the probe inside all four images. The offline command requires
  its `qare-artefacts/nare-images.json` and checks the image layers, installed
  wheel and CLI contract against the checkout. Use the compatibility check
  alone for runner changes that have no image measurements.
- To exercise nare's contract and retry behaviour, run
  `node -- .qa/checks/nare.mjs compat` with timeoutMs 180000. It runs
  `scripts/nare-compat.mjs`, which verifies the wheel against the checkout
  and runs the checkout's QARE verifier with that wheel and a local model
  fixture, independently of the older QARE build in the runner image.

- A criterion shown only by a test suite is shown by the unit-test command
  when a vitest file covers it. One shown only by a test that cannot run
  here (above), or by no test at all, is unplannable: name what is missing
  instead of guessing an invocation that cannot start, and never call
  vitest, pnpm or npm in any other form.
- The image's own qare binary is the base revision's, which says nothing
  about the change: show the CLI's behaviour with its vitest tests.
- Evidence only a model-driven session can produce is out of reach: the
  executing job runs no model.
- A flow in an app qare boots is out of reach: this run's browser reaches
  only the Wikipedia target. The example apps under `examples/` (a sign-in
  through an identity provider in the stack, a mail flow, a pinned or
  contained stack) are booted and driven only by CI's compose-boot and
  electron-driver jobs. Never run an example's flow, or a flow copied from
  an example's plan.json, against Wikipedia: its links and pages are not
  there, and the check times out as an environment fault. Mark such a
  criterion unplannable, naming the CI job and the script under `scripts/`
  that boots the example and holds its verdict.
- A behaviour that needs Docker the check drives itself, several concurrent
  runners, or a clock the check controls is out of reach: the image has no
  Docker CLI, the job runs one runner, with its own clock.
- Beyond the declared source checks, a check script that would need writing
  is out of reach: the image runs only files the checkout already carries. A criterion whose check would be a new script is unplannable
  naming the missing script, never a path that does not exist. The checkout
  carries no `checks/` directory and no `selection-verdict` or similar
  helper anywhere: a plan naming one is a fiction that turns red at
  execution, so do not write such a path into a plan.
- A criterion that describes what the harness itself does with evidence
  files is still checked against the checkout the change really touches:
  grep the files that changed with the declared `source` command, or mark
  the criterion unplannable naming the missing vocabulary, rather than
  planning a script the repository does not carry.

What a command check can genuinely show: structure on the paths the change
touches, read with the tools the image really has. The profile declares those
commands; prefer them over inventing invocations, fill every placeholder from
the criterion, and keep the check inside the declared run inputs.
