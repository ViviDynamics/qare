# QARE: spec draft

Status: draft, not yet a repo. Written 2026-09-18 from the research in
internal research on QA for agentic development.

## What it is

QARE is a QA agent harness. Given a pull request and the issue it closes, it
runs the app before and after the change, checks every acceptance criterion,
and posts evidence on the PR: a per-criterion table with screenshots, logs and
traces, and a verdict that code decided, not a model.

It sits beside NARE in the Coordinare project family. An orchestrator calls
NARE to develop and QARE to QA, and any other harness (Claude Code, Codex,
OpenCode) can call QARE the same way.

## Principles

0. **nare is the agent harness.** Every model call goes through
   [nare](https://github.com/ViviDynamics/nare); qare never calls a provider
   SDK. A gap in nare becomes an issue on nare, never a workaround here. See
   [CONSTITUTION.md](../CONSTITUTION.md).
1. **The model plans and witnesses; code decides.** A model writes the check
   plan and acts as an independent verifier. The harness runs every command,
   takes every screenshot, and computes every verdict.
2. **Evidence or it didn't happen.** A criterion is proven only by a check the
   harness executed. The PR comment links only files the harness uploaded.
3. **Checks are locked before the code.** The plan is fixed before execution
   and cannot be edited to match what passed.
4. **"Couldn't verify" is not "failed".** Environment problems block with their
   own outcome and never read as code defects.
5. **No stubs, no QA.** If the app reaches a service the project hasn't stubbed,
   QARE refuses and files the stub work. Stubs merge first, so the baseline can
   boot against them too.
6. **Humans approve.** QARE never merges. Its verdict feeds a human sign-off.

## Outcomes

Per criterion: `proven`, `failed`, `unverified`.

Per run:

| Verdict | Meaning | Check state |
| --- | --- | --- |
| `passed` | Every criterion proven, no regressions | success |
| `failed` | A criterion failed or a regression appeared | failure |
| `blocked` | Some criterion unverified for environment reasons | neutral |
| `refused` | Missing stub or missing QA profile | neutral |
| `waived` | A human applied `qa-waived`; recorded, never shown as a pass | neutral |

A regression is anything that worked at the merge base and fails at the head,
whether or not a criterion covers it.

Both sides (#147). To find one, a run of a profile that boots an app executes
the same locked plan twice: against the app booted from the base revision,
then against the app booted from the head, each under an isolation of its own
(#53), the base torn down before the head boots. The result says, per
criterion, what the base showed:

| At the base | At the head | Reported as |
| --- | --- | --- |
| proven | failed | `failed`, a regression (`regression: true`), with the base's evidence beside the head's |
| failed | failed | `failed`, not a regression (`regression: false`): behaviour that does not work yet |
| failed | proven | `proven`: new behaviour, or a fix |
| not compared | anything | the head's outcome, with why nothing was compared |

Not compared is never passed and never a regression. A base that has no
checkout, has no profile, or will not boot is not compared, for every
criterion, and the result names why once. A base with no usable profile (the
pull request that onboards a repository, #419) also decides one thing at the
head: an accessibility audit the planner inferred, or one the profile made
standing (#426), has nothing to hold its violations against, so unless the
criterion asks for accessibility they are advisory and decide nothing (see
[Accessibility checks](#accessibility-checks)). A check that cannot run at the base
(the behaviour is new, so what it needs is not there) is not compared for its
criterion alone. The verdict is the head's: the base side decides only which
of the head's failures are regressions, so nothing that happens at the base
can turn a criterion green. The comparison is computed in code from the
executed outcomes of both sides. A criterion the verifier fails after its
check passed is `failed` with the verifier's reason and is never named a
regression, because no model output creates one. A waiver does not cover a
regression: a waived criterion that regressed still fails the run, and the
comment says so on its row.

A base `proven` is held to the head's standard (#493). A check that cannot
tell the criterion apart from a passing test file passes at the base too, so
when a verifier is given each criterion the base's checks proved goes to it
as a base claim, with the base's evidence and the diff, and a base proof the
verifier does not uphold is `not compared`, with its finding as the reason.
When the verifier leaves the head's claim `unverified` for thin evidence, the
same checks do not stand as proof at the base either. Only a base proof that
survived is named a regression. Taking a base proof away can only remove a
regression's label, never raise the verdict: the verdict still reads every
regression the checks found at both sides, so a waived criterion whose checks
passed at the base and failed at the head is `failed`, saying the waiver does
not cover it, whether the base's proof was upheld or not.

The base side has a cost, two boots and two runs of the plan, and the profile
states it (`base` in `config.yml`). `criteria: ledger`, the default since
#381, runs at the base only the criteria the ledger at the base already
carries as active, which are the old behaviours a regression can be found
in; when it is only the default, a criterion with a visual or a11y check, or
a flow check under a standing audit, still runs there, because its outcome
is decided against the base. A criterion the default leaves out is not
compared, so it cannot be a regression, and a waiver on it is not overruled
by one. `criteria: all` runs the whole plan there (the
default before #381, and still a client profile's); `criteria: none` runs
nothing there; `budget: 10m` bounds the base side's wall clock from the
moment it starts. Whatever those leave out is reported as not compared, with
the limit named. `image: ghcr.io/acme/app:{base}` (#381) runs a prebuilt
image as the app's service at the base in place of building it, only when
its `org.opencontainers.image.revision` label is the base commit; otherwise
the base is built as before. `base.images` in the result says which image
the base side used, and why one was not. A pipeline caller can also opt in to a buildx
layer cache for the images a boot builds (`build-cache`, #381), which only
the main lane writes and a pull request's run only reads (docs/pipeline.md,
"The build cache").

A run against a target (#122) has one side by definition and says so, and so
does `qare check`, which checks the app as it runs.

What the comment says about a judged run (#373). Under its heading it counts
the criteria proven, failed and unverified, and states the plan and judge
models' input and output tokens, saying "not recorded" for a step whose spend
was not recorded. Each row shows the criterion's text, on one line and
redacted like every other piece of run text, beside its id. A criterion the
verifier left unverified because the evidence did not show it was met is
labelled thin evidence, a gap in the check, not an environment failure.

Where the report is shown (#472). The pull request comment, the "QARE
verdict" check run and the publish job's summary carry one criterion table,
rendered once in core: each criterion's text (then its id), its outcome, its
reason in plain words, and one link to its evidence, the run's uploaded
artifact, with a screenshot pushed to `qa-assets` beside it. A criterion the
planner could not plan, or whose planned check could not run, shows its reason
as it is, never as an environment failure. The check run's summary is the
verdict line, then the table, cut by whole rows below GitHub's 65535-character
limit with a note that links to the comment. The plan job's summary names
each criterion with the kind of check planned for it or why it is unplannable,
and the execute job's gives the outcome counts and the table before judging.
All of it is redacted like the comment, its text is code spans, and none of it
changes a job's or the check's conclusion (docs/pipeline.md, "Where the report
is"). A blocked run stays green, so the publish job gives it one
warning annotation on the run (#476): the verdict, the outcome counts and the
comment's URL, escaped as workflow command data, and no criterion text or
reason. No other verdict has one. The standing report's metrics section states how many of the recorded criterion
outcomes were proven or failed, as an all-time rate over every run ever recorded, and each job's median wall clock
over the latest ten runs beside the ten before (#381), read from the `jobs`
publish adds to the run's metrics record.

Beside the all-time rate the standing report gives three counts (#547), each counted as the fleet report counts its rate (#465), the latest run of each pull request once:
the proven-or-failed rate over its last 30 days, naming the window; the rate on the latest released version that has at least five runs recorded, naming the version;
and the window's unverified criteria by reason class (planning gap, outside a pull request's reach with its classes, check ran nothing, environment, model call failed, verifier finding, refused), counted in code from each criterion's recorded reason.
Both rates are also given over the criteria a pull request can reach (#546): the same share with the criteria outside its reach left out of the sample, and said to be. The fleet report gives its rate both ways too, in a column of its own and a line in each repository's detail, counted by the same shared function (`outOfReachOf`), which reads the class from each criterion's recorded reason. The target is held to the rate as today.
A run's metrics record carries the reason of each unverified criterion and the qare version that ran it, so these are counts of what was recorded, never a model's reading.
A record written before reasons were recorded counts as `reason not recorded`, and one with no version counts for no version.

Not evaluated (#203). A pipeline that fails before it records a verdict
(a tool that will not install, an image that will not pull, or a planner
that will not answer) evaluated no criterion, so it has
no verdict above. The report job posts the sticky comment headed `QARE run:
not evaluated (qare or its environment failed)` and a failing check run
titled `QARE: not evaluated (qare or environment failure)`. Both name the job
and step that failed and say the failure is on qare's side or the runner's,
not the project's. The check fails closed: not reaching a verdict never
passes. A failed or blocked verdict is never reported this way. It is in
`result.json`, and publish posts the judged result even though it left execute
red. When execute recorded a verdict and judging or publishing then failed
before posting it, the report
says so instead: the comment is headed `QARE run: verdict not published (qare
failed after checking)`, names the recorded verdict and the step that kept it
from the pull request, and points to the evidence artifact that holds it. A
verdict already in the sticky comment for the same head (publish posted it, then
failed creating its check run) is never replaced by a report. A run
whose execute step recorded no readable verdict fails execute, so it can never
leave the pipeline green with nothing posted.

## Pipeline

Five jobs separate planning, execution, judging and publishing, plus a report
job for a run whose verdict was not published. The model key and App private
key never share a job, and neither shares a machine with PR code. Secret-holding
jobs use the pinned qare source or images. In qare's own PR checks that
source is the trusted base commit, which the pull request cannot change.
The pull request contributes data
only: its body, the linked issues, the diff, its `.qa/` profile read as YAML,
and the artifacts execute uploaded.

| Job | Secrets | Network | Does |
| --- | --- | --- | --- |
| **collect** | App key in minting step, read-scoped App token or caller GitHub token | yes | Reads the pull request body, linked issues and diff from the base commit's checkout; writes `criteria.json` and reads prior completed advisory records. Never executes PR code. |
| **plan** | model key | yes | Reads the criteria, the diff and `.qa/`; writes `plan.json` mapping each criterion to checks tagged `command`, `flow` or `visual`. The planner is also told any flow action kinds the change itself introduces, read from the diff as data. The planner is told the run's declared inputs — the profile directory and every path the diff touches — and a command check reading anything else, the plan file itself included, is corrected against them (#162, #156). The planner is also told that the executing job runs no model, so a criterion whose evidence can only come from a model-driven session is marked unplannable instead of planned as a check for an artifact the pipeline never produces (#168). It is also told the profile's QA.md instructions, redacted and size capped, and the commands the profile declares as known to work; a plan whose command check runs a program that is neither the program of a declared command nor one of the standard tools the runner carries is corrected, naming the program, then refused (#156). A plan the loader still rejects after its correction round comes out with every criterion marked `unplannable` naming why (#64), so the pipeline reports the planning gap instead of failing red. Never executes PR code. |
| **execute** | none | stub containers only | Boots the app at the merge base and at the head with stubs, runs the plan on both sides, saves artifacts and raw results. The run image carries no git, so the step checks the base commit out on the runner, outside the head's checkout, and hands it to `qare run --base-repo`; both sides run in this one job, which holds nothing (#147). |
| **judge** | model key | yes | Computes verdicts in code from raw results, runs the verifier model on the evidence and uploads a fresh judged result. The plan is loaded with the same flow action kinds the plan step was given. Runs whenever execute recorded a verdict, including a failed or blocked one that left execute red (#203). |
| **publish** | App key in minting step, GitHub token | yes | Mints a fresh repository-scoped token before downloading artifacts or running containers, acts on advisory replies after judging, then posts the judged comment and check using the exact judge image digest. |
| **report** | App key in minting step, GitHub token | yes | Runs only when the pipeline failed and no verdict reached the pull request. Reads the run's jobs from the Actions API and posts the not-evaluated comment and check naming the job and step that failed (#203). Builds qare from the base commit. Never executes PR code. |

Before either side starts, the run settles whether it may execute where it landed (#76): a host that lacks what the profile requires, or a self-hosted runner a public repository did not opt in to, ends the run `refused`, by name, with nothing provisioned. See [Requirements and placement](#requirements-and-placement).

Execute stages, per side (base, head):

1. Provision the application under test from the `.qa/` profile (#75): boot a server from its compose recipe (every service compose starts by default, not only `app.boot.service` and what it depends on, so a worker the app relies on runs too; the boot waits on `app.boot.service`, #510), install a client build from the artefact the profile names for this side, or reach a preview URL. Then prove it is up with a health check the harness runs: an HTTP probe for a server, a launch that opens its first window for a desktop build. A provisioning that fails is `blocked`, with its log attached as `provision.log`, and no criterion is `failed`. See [Provisioning](#provisioning).
2. Seed the application (#240): once it is healthy and before any check, the harness runs the profile's `app.seed.command`, once for each app it booted on the side. A seed that exits non-zero, outlives `app.seed.timeout` or cannot start ends the side `blocked`: every criterion is `unverified`, naming the seed command and how it ended, with `seed.log` as its evidence, and no check runs against an app that was not seeded. See [Seeding](#seeding).
3. Run `command` checks (exit code and output), `flow` checks (a fixed action set driven by a client driver, or existing suites), `visual` checks (a page captured at named widths and themes; the head's captures are compared with the base side's, see [Visual checks](#visual-checks)), and `mail` and `sms` checks (a message waited for and read). Each `command` check also writes `command.json` beside its streams: the command as run, its outcome, and the exit code it closed with. A check that passes silently (`test -f`, `grep -q`) saves no output, so the streams alone read as a check that never ran; the record is the evidence that the harness ran it and captured its result. A captured stream that is not text (a NUL byte, or bytes that are not valid UTF-8, by the same test the evidence sweep uses, held to the bytes the command wrote) is not saved as it came (#470), since the sweep before the upload fails closed on a file it cannot read, and one noisy check must not cost the run every other criterion's evidence and its verdict. Its readable text is kept and only its binary spans are replaced (#524): each span becomes the note `[binary output: <n> bytes that are not text stood here]`, giving the number of bytes the command wrote there, followed by a line end unless the text after it starts with one, so a test runner's result line written after the bytes is still a line of its own. A binary span is a run of bytes that are a NUL or another control character text does not use (everything below 0x20 except backspace, tab, the line ends, vertical tab, form feed and escape, and DEL), bytes that are not valid UTF-8, a C1 control, or U+FFFD, which a decoder upstream wrote for bytes it could not read. A run of text shorter than 16 bytes between two binary bytes counts as part of the span, because random bytes are full of short runs that only look like text; text at the start or end of the stream is kept whatever its length. A stream that is all or mostly binary is replaced whole, as before, by a one-line note naming the check, the number of bytes and that the output was binary: mostly binary means its binary spans are more than half of its bytes, or the text it would keep is only white space, since the text left in such a stream is little more than the strings inside a binary file. The kept text is redacted exactly as any other output is. The notes change only the saved file: the check's outcome and exit code are what the command did. A suite's streams are held to the same rule, after its bound: when the start was dropped, a partial first line of text goes with it. A `flow` check that names a suite saves three files in its check directory (#272): `suite.txt`, the record (the suite's name, the command as run, that it ran uncontained, its outcome, the exit code it closed with, and its reason); `stdout.txt` and `stderr.txt`, what the suite wrote, whatever its outcome. The two streams are swept for secrets like every other evidence file, and each is bounded at 1 MiB with the end kept, because a test run says what failed last: a longer stream loses its start, and the file's first line says so. All three are listed as the criterion's evidence. For a saved stream over 16 KiB the verifier receives up to three excerpts (#587). For example, `stdout.head.txt` and `stdout.tail.txt` preserve both ends of stdout. If the intervening text fits in one more excerpt, `stdout.middle.txt` carries it. Each holds up to 16 KiB of swept text plus labels. Cuts favor complete lines. Labels identify partial lines and say how many bytes are missing between excerpts. The saved stream remains in the evidence for inspection. Short streams reach the verifier whole. A failed suite's reason is `suite <name> exited <code>` followed by how its output ended: the last six lines of stdout and the last three of stderr, without terminal colour codes, each line cut at 200 characters, joined on one line.
4. Record every outbound connection attempt. Anything outside the stub map is a `refused: missing stub` finding. A booted stack runs contained (#382): every network of it is internal, every service resolves through the run's resolver, which answers a declared stub host with the address of the service that provides it and records any other name, and a relay publishes the stack's ports. Each recorded name no stub declares is `refused: missing stub: <host>:unknown (dns)`, at the head or at the base, and the run is refused; a record the run cannot read leaves it blocked. A connection to a literal address is refused by the network and not recorded, since it names no host. A stack the run cannot contain (no run image to start the resolver from, host networking, an external network, a published udp port) runs uncontained, and its evidence says so and why. See [pipeline.md](pipeline.md#the-stacks-egress-is-contained).
5. Tear down what was provisioned. A client build the run installed is removed when its side's checks are done; a booted stack is left up for its logs and taken down by the pipeline when the run ends.

Exploration (#87). When the planner explores a running application, an exploration tool server runs inside the execute sandbox beside the booted app, and the plan step's model session connects to it over the network: the only thing that crosses is tool calls and their results. The server holds no secret — the sandbox environment is built from an allowlist that carries only what an app needs to run, so the model key and every token stay out — and it serves exactly four read-only tools, `observe`, `snapshot`, `navigate` and `capture`; nothing that writes files or runs commands is reachable over the channel, whatever the plan, the profile or a tool result asks for. Every tool result is treated as untrusted input: it is handed to the model fenced as data, and nothing in it can change the plan's schema or the run's policy. Exploring the merge base or a deployed target needs no sandbox split, because there is no PR code beside the app there; the channel is on by default wherever it is available, and off wherever it is not.

Exploring the base in the pipeline (#377, [ADR-0011](decisions/adr-0011-explore-the-base-in-the-plan-job.md)). In the pipeline the channel is the profile's to turn on, whatever is available: a profile that says `explore: base` has the plan job boot the base revision's app and serve it to the planner. The app is built from the base checkout the job already holds, never from the prebuilt base image, whose revision label is only what its pusher wrote. The boot (`qare explore boot`) is handed the runner's docker and exits once the app is up and seeded; the stack is contained as a run's is (#382, #408): the step hands it the image it runs in as `QARE_IMAGE_REF`, with its digest and tag, so the stack's resolver answers the declared stub hosts and nothing else and a relay carries its published ports. It is contained or not booted at all (#485): a stack a run would boot uncontained is not booted beside the model key, `qare explore boot` exits 3 with the reason in `skipped.json`, and the plan is written without exploring, the plan job's summary saying why; a contained boot says it was contained there too; the browser and the exploration server (`qare explore serve`) run in a container with no docker access; neither step names a secret, and both run before the plan step writes the key. The plan step gains the runner's loopback and `--explore <endpoint>`, and nothing else. In it, a bridge serves the channel to nare's own MCP client (`--mcp-config`, `--tools` naming only `explore__observe`, `explore__snapshot` and `explore__navigate`; a screenshot would reach the model as text, so `capture` is not served), makes each call across the channel with the channel's own client, fences every result, and records each page it snapshotted with the node paths it held. Every element a planned flow names then carries `page`, the path of the explored page it was read from, beside `at`, its path in that page's snapshot, and code holds both to what the bridge recorded: an element the session was never shown, or a test id, which a snapshot does not show, is corrected once and then refused, like any other plan gap. The app explored is the base, from before the change, and the plan runs against the change too, so a control the change renames is named as the head shows it (#504): `name` and the last step of `at` are its new label, and `renamedFrom` is the label the snapshot showed. Code holds `renamedFrom` to the snapshot, at the same path with only the control's own name set back, and both labels to the diff: a removed line holds the old label and an added line the new one, as written, escaped for markup or escaped in a string. Anything else is corrected once and then refused, like an element nobody was shown. The base side, where the old label stands, reaches the control by it for every action that reaches a control (a click, typing, a choice, a wait), so a flow that passes through the renamed control still compares there; an assertion is never relabelled, since it asserts what the head must show, and the base failing it is the comparison. A flow that names a control by a label the diff removes and adds nowhere is sent back once, naming `renamedFrom`, and the second answer stands, since a removed line can be a document and not the page. A false failed is kept out of the plan and the run in code: the verifier only lowers an outcome (Principle 1), so it cannot turn a failed criterion back. A control the change adds is in no snapshot of the base (#503): a flow names it by its role and the label the change gives it, on the page it names it on, with `"added": true` and no `at`. Code holds it to the diff, where an added line holds its label, and to the snapshot of its page, which must not already show a control of that role and name; a page nobody snapshotted may be one the change adds, and then only the diff holds it. Anything else is corrected once and then refused. At the base such a control is not there, so a flow that reaches it fails there and its criterion is not a regression. A boot, seed or channel that fails stops the plan job by name. Behind a password sign-in (#488), the serve step is also handed the base profile, read-only, and signs a second browser in through the app's own password form with `app.login`'s role, reading the email and password from the profile's fixture; the planner explores that browser and opens a page in the signed-out one with `navigate` and `"signedOut": true` (the sign-in form a flow types into), and `observe` says which browser a page is in. The password never crosses the channel: every answer is swept of it, it is swept from QA.md and the diff before the planner reads them, and a planned flow types it with a `password` action that execute fills from the same fixture. A sign-in the serve step cannot make leaves the planner exploring signed out, and the plan job's summary says why. Absent or off, none of these steps runs, and the plan step's container is the one it was. A target profile that says `explore: target` (#464) is served the same way with nothing booted: `qare explore boot` names the target and its hosts with no docker access and no network, `qare explore serve --hosts` snapshots a page only while it stands on the target's own host or one `target.hosts` declares, and navigation stays on the target's origin. After the one correction, a criterion whose flow still names an element nobody was shown is marked unplannable on its own, and the rest of its batch keeps its plan.

Judge:

- Criterion verdicts come from executed results only.
- Regressions are computed from both sides (#147). `result.json` carries what the base showed for each criterion, so the judge is handed a base wherever a result is judged (`qare run`, `qare judge`, replay, this job), and it alone decides what regressed.
- A visual check's outcome is computed from its captures and diffs (#143): a difference between base and head fails it, and a capture or a comparison that could not be made leaves it unverified. No model reads a screenshot to decide it.
- The verifier model gets the criteria, diff and evidence in a fresh context and reports only criteria the evidence does not actually show. Its findings can downgrade a verdict, never upgrade one. A finding fails a criterion only when it names the evidence file, or the diff, that contradicts it; a finding that the evidence is too thin to show the criterion leaves it unverified (#244), because a model's doubt about a check is not an observation that the application is wrong. The verifier is told that evidence of each item being present shows nothing about where it sits, so a criterion about order or position proven without an `assertOrder` is thin evidence (#498). A verifier that gives no readable answer leaves the criteria it was asked about unverified, so the run blocks rather than passing unchecked.
- A blocked run whose every unverified criterion is one the planner could not plan, whose planned command cannot run without a shell, whose check could not start at all (the planner named an executable the runner does not have), or whose check ran nothing and said so (#529, below), reports the criteria by name and the check run comes out neutral: nothing was disproven, and the gap is in what the run could check. execute stays green, and each criterion whose check ran nothing gets a warning annotation on the run naming it and its reason. Any other blocked run (a check that could not reach the app, an environment that would not boot) is a fault and stays red.
- A planner whose plan the loader rejects through its correction round ends in the same neutral path: the plan command writes every criterion as `unplannable` naming the rejection, and the run reports rather than fails red.
- The planner plans in batches (#259): `QARE_PLAN_BATCH_SIZE` criteria a model turn, one by default, each turn with its own output budget and its own correction round, merged into one plan that holds every criterion exactly once. A batch that is cut off, errors or is refused marks only its own criteria `unplannable` with the reason, and the other batches' plans are kept; only when no batch could be planned does the whole plan take the neutral path above. Even then each criterion keeps its own batch's reason (#271): the plan step still fails, naming the first batch's reason, for callers that treat that as a failure (ledger ingest, `qare check`), and the error carries every criterion with the reason of the batch it was in, which is what `qare plan` writes; a plan of one batch raises that batch's own error, unchanged. The plan's recorded usage is the sum over every batch, the lost ones included.
- Plan batches can run at the same time (#265): up to `QARE_PLAN_CONCURRENCY` batches are with the model at once, one by default, because whether an endpoint can take several turns at once is the caller's to know. The merge is by each batch's place and not by when it ended, so the plan, its usage and the failure named when every batch is lost are the same at any concurrency, and a batch that fails while others are in flight still costs only its own criteria. A plan that is given a tool channel runs one batch at a time whatever the setting: the exploration channel serves one page, and two turns exploring at once would navigate it under each other, and the host's registered MCP servers are started once for the plan and may hold state of the same kind, which qare cannot tell from here.
- Every proven criterion is put to the verifier, whatever the verdict (#496). A run refused after its checks ran (an undeclared host, read from the egress record once they are done) is judged like any other: its verdict stays `refused`, its proven criteria go to the verifier, and the verifier is told the hosts the run refused. A run refused before it executed has nothing proven, so the verifier is asked nothing and no model call is made. A proven criterion whose words name a host the run refused is `unverified` before the verifier is asked, with the refusal as its reason: that traffic never left the run, so no check could have shown it. A criterion still proven that the verifier was not asked about is held `unverified`, saying so. `--runner none` and `qare replay` judge from the evidence alone, as they always did, and there too the refused traffic withholds the proof of a criterion whose words the plan gives.
- A base proof goes to the verifier too (#493). Each criterion the base's checks proved is a base claim, marked `"side": "base"`, with the base's evidence, in the same turn as the criterion's head claim, so a criterion proven at both sides costs no turn more, only the reading of the base's evidence; a criterion whose head was not proven (a regression's head failed) is asked about at the base alone. The verifier is told that a base claim is the code before the diff and that behaviour the diff adds is not at the base unless the base's evidence shows it, and it marks a finding about a base claim `"side": "base"` (one with no side is the head's when the turn asked about the head's claim). Any finding about a base claim, a turn that did not answer, a criterion the plan has no text for, a base claim the verifier was not asked about, and a criterion whose words name a host the run refused all make the base `not-compared` with the reason; a head claim left `unverified` for thin evidence does the same to its base. A finding about a base claim never changes the head's outcome. `--runner none` and `qare replay` judge from the evidence alone, so there a base proof stands as its checks decided, except for the refused traffic; replay names a base the stored verdict took away as the verifier's doing.
- The verifier asks in batches (#275): `QARE_VERIFY_BATCH_SIZE` proven criteria a model turn (a criterion's base claim rides with its head claim, so the size counts criteria), one by default, each turn with its own output budget, and the findings are merged. A batch's findings apply to that batch's criteria only: a finding naming a criterion the turn was not asked about is dropped, like one naming a criterion that does not exist, so no finding can upgrade a verdict or create a criterion. A batch that is cut off, errors, or answers with something that is not a findings list leaves its own proven criteria `unverified` with the reason, and the other batches' findings stand. The verifier's recorded usage is the sum over every batch. The setting is the verifier's own and not the planner's, because writing checks and reading evidence cost different turns.
- A model call that fails for a passing reason is tried again (#545). nare owns the transport retry and the schema correction (§1 of the constitution): it resends a request after HTTP 429, 502, 503, 504, 524 or 529, a closed or reset connection, a read timeout or a dropped stream, after a backoff (up to 3 retries a request by default, waits of 2, 4 and 8 seconds, at most 60 seconds of waiting, `NARE_REQUEST_RETRIES` and `NARE_REQUEST_RETRY_SECONDS` to change), and never after a 401, a 403 or another permanent refusal. The hosted planner and both verifiers allow six resends and at most 120 seconds of backoff per request (#569). QARE's runner pins one schema correction (`--max-corrections 1`), so an answer that does not satisfy the schema (two JSON documents, a missing field) is asked for again once, naming the error, and then ends the run as `schema_violation`. On repetition or `max_tokens`, nare gets one cutoff correction for a verifier batch of one criterion (#565). A larger batch gets one retry as two smaller batches, larger half first, each criterion with its base claim. Neither half gets another cutoff correction or split. The planner keeps its one compact re-ask. A call that still failed is never asked again by qare, so qare asks about a criterion at most twice. Every retry is written to the run's log by class alone (`nare resent the model request after a passing failure (HTTP 429), retry 1 of 3 after 2s`, `nare asked again for an answer that did not satisfy the schema (correction 1: invalid_json)`, `the turn was cut off at max_tokens, so it is asked again once as two batches (c1, c2) and (c3, c4)`), never with the provider's words. A failed attempt reports no usage, and every turn that answered counts in the run's model cost (#51), the cut-off turn before a split and nare's correction turn included. A call that failed for good names its class from nare's failure record: `the run stopped (error): the model call failed (HTTP 503, after 4 attempts)`, or `(HTTP 401, not retried)`. No retry decides anything: a criterion's outcome changes only on an answer that arrived.
- A model call that fails is published by a fixed failure class, never in the harness's or the provider's own words (#469). A model proxy's error names the model and can name the proxy, and a reason is published in the pull request comment and the evidence, so on a public repository it would publish deployment details the profile never chose to share. The classes are: the model call failed (named with its error class when that is a plain name other than `Error`), was stopped before it answered, returned no answer, the harness could not be started, its output could not be read, it speaks another contract, or the call could not be set up; a run that stopped says how (`the run stopped (error): the model call failed`, or the output budget or context window it reached, in qare's own words). A verifier setting that cannot be read is named by the setting, without its value. This holds for the verifier, the planner (a lost batch's `unplannable` reason, and the message of a plan step that lost every batch), `qare check`, and the advisory UX review. The full text goes only where the run's log already keeps model output: the judge step's stderr, beside the verifier's findings; the plan step's stdout, beside each batch's report; `qare check`'s notes. It is never written to `plan.json`, `judged-result.json`, `comment.md`, the check run or any other uploaded evidence. The built-in redaction rules are no backstop for this: they match secrets by shape, and a model name or a host has none, so the fix is that the text is never put there, not that it is swept out. A profile that wants a deployment detail swept from everything else it publishes names it in its own `redact` section.
- A command check may read only the declared run inputs: the profile directory and the paths the diff touches. The plan file itself is off limits — it is what this planning step writes, so a check that reads it shows what the planner wrote, never that the change under test holds (#156). The run's own outputs — `result.json`, `judged-result.json`, `comment.md`, the evidence directory — do not exist while a check runs, because the run writes them when it ends. A check may run only the standard tools the runner carries, plus the program of a command the profile declares; the harness's own CLI sits on the image's PATH and still runs no check, because the harness is the thing under test, not its witness. The planner is told this up front; a plan that still reads an undeclared path after its correction round marks the criterion unplannable and the run stays neutral (#162).
- A check that could not look has disproven nothing (#262). `failed` means the check ran and answered no; a program that could not do its job at all leaves its criterion `unverified`, with the program's own words as the reason. The rule is applied only where the program's contract draws that line: `grep` exits 1 for no match, which fails the criterion, and 2 or more when it could not read its pattern or its files, which leaves it unverified. It is deliberately no wider: an interpreter that fails to load a script exits the way a script does that failed for the reason it exists, so the two cannot be told apart from outside, and that case is the planner's to avoid. The plan step refuses the commonest cause before it runs: a `grep` whose pattern is several words is split on whitespace into a one-word pattern and files that do not exist, so it is corrected, naming the word grep would read as a file, and refused if the correction still holds it. It refuses a second cause of a false `failed` the same way (#393): a `grep` without `-E`, `-P` or `-F` reads its pattern as basic syntax, where an unescaped `+`, `?` or `|`, an interval such as `{0,8}` or a `(...)` group is the character itself, so a pattern written in extended syntax cannot match what it was written to find and exits 1. It is corrected with a message naming `-E` (and `-F` for text to find as written, or brackets such as `[+]` for a character meant as itself; where the declared form passes no `-E`, the pattern is to be written without extended syntax), and refused if the correction still holds it. This changes what is planned, not how an exit is read: a grep that runs and exits 1 still fails its criterion. Where the profile declares a grep command, a planned grep is held to that command's form, whose placeholders take one token each. That is grep's rule and no other program's (#270, [ADR-0007](decisions/adr-0007-declared-commands-are-preferred-forms.md), confirmed by the owner on 2026-10-09): a declared command is a form the planner should prefer, not the only form its program may be planned in, so a standard tool the profile also declares (`node -- {{path}}`, say) may still be planned in any other form the plan step accepts (`node --version`). Declaring a command never takes another use of its program away. This is a rule about which forms are planned, not about containment: the run contains a command check by the program it runs, whatever its form (#286), so another form of a declared program lands in the same cell as the declared one. A file the change adds counts as there, though the plan step reads the base revision: the declared run inputs name it.
- Standard command-check tools are `node`, `python3`, `grep` and `test` (#309). Node and Python execute repository-relative script paths within the declared run inputs when supplied; inline code, module/preload/import/loader flags and stdin are refused, including when the interpreter is profile-declared. A bare version probe remains allowed. Arguments after the script are script data. `nare` requires an explicit profile command and is not a standard tool. These program-specific rules constrain which forms ADR-0007 permits; they do not change containment or directly authored jobs and suites.
- A plan whose command check fills a path placeholder with a file the checkout does not carry is corrected, then refused, like any other contract violation (#201): an invented script is a model-step guess, and the correction round catches it before the runner turns it into a red verdict.
- A planned path is held to its canonical form before anything is matched against it (#532): from the repository root, the way git names it, with no `.` or `..` segment, no doubled or trailing `/`, not absolute, and, where the plan step has the checkout to read, not reached through a symbolic link. The run matches a check to a declared command by its tokens as written (#224), so a script spelled another way (`.github/workflows/../../.qa/checks/unit-test.mjs` for `.qa/checks/unit-test.mjs`) fills no declared command, and the declaration (its filter count, its `notRunExit`) would not hold it: what a check is is decided in code, not by how the planner spelled a path. A command check that writes a path any other way is corrected once and refused after that, like the other plan gaps. The correction names the canonical form and, when the command written that way fills a declared command, that command; a path that climbs out of the repository, an absolute path outside it and a symbolic link out of it have no canonical form, and the correction says so. Before #532 a `..` that normalized back inside the repository was accepted (#162). The paths held are grep's files, a declared command's placeholders other than its filter, and otherwise every argument of a command check that carries a `/`, an option's value after `=` among them. A token that is the profile's own text, a constant of a declared command or suite such as `./gradlew`, stands as declared. The program is held to a declared program or a standard tool by name (#156). A suite's filter keeps its own rule, and URLs (an http check's path, a page to open) are not paths.
- A command check whose profile command declares a filter and a report format is proven only if its report shows the filter selecting tests: none or all selected leaves the check unverified naming the filter and the counts, and the selected names are saved to evidence, because a whole-suite run does not prove a filtered criterion (#157). A command with no declared filter is proven by exit 0 as before.
- A declared command may name the exit code by which it says it ran nothing (#529): `notRunExit`, a whole number from 3 to 125 (77 is the automake, meson and CTest code for a skipped test; pytest exits 5 when it collects no test). 0 is a pass, 1 and 2 are what any program exits with when it fails or is misused, and 126 and above mean the command could not run or was killed, so none of them can be named. A check that fills that command in its declared form and exits with that code is `unverified`, never `proven` or `failed`, with a reason that starts `the check ran nothing` and quotes the first line the command printed (stdout, else stderr, up to 300 characters); `command.json` records the outcome and the exit, and the outcome is never cached, because what was missing (a build, a program) is the run's and not the change's. Every other non-zero exit still fails, and the code means nothing to a check in another form of the program or to a command that declares none. The pull request comment shows the reason as it is, not as an environment fault.
- An unfiltered command suite may declare `stdoutJson` (#599). The runner takes one complete UTF-8 JSON object from the captured bytes, redacts its fields and adds the saved file to that check's evidence. The input and saved record each fit in 16 KiB. The filename comes from the profile. The runner never reads a path from the output. For this suite `stdout.txt` contains a pointer or a missing-record notice. A successful exit without a usable record leaves the check unverified. A failed exit remains a failure under the existing suite rules.
- A suite may take a filter (#376): `filter` names the placeholder of its command that takes a test name or path, and `report` the machine-readable format it prints (the formats a declared command takes), both or neither. This is how a profile declares the project's own test command, run inside its stack (`docker compose -p qare-{{run.id}} ... exec -T <service> <runner> {{test}}`). A plan's suite check then carries `filter`, the test to run, and the planner is told which suites take one and to plan a suite check naming the test that covers a criterion about behaviour before any grep of the source. The plan names only a declared suite and fills only its one placeholder, so the command that runs is the profile's. The value is held in code to one token of letters, digits and `. _ / : * + ? ^ [ ] = , @ -`, never starting with `-`, never absolute and never climbing out with `..`; the plan step corrects and then refuses anything else, the job loader refuses it, and the run refuses it again. A filter on a suite that takes none, or a filtered suite named without one (a ledger `suite:<name>` reference among them), is corrected at the plan step and unverified at run time, and runs nothing. The runner does the selecting, so its report lists only the tests that ran: a passing run whose report cannot be read, or that ran no test, is `unverified` however it exited, and the tests that ran are recorded in `suite.txt` beside the filter. A run that exited non-zero with a report that shows no test ran (#504), as node's test runner does when its filter names no file, never reached the test its filter names: it is `unverified`, naming the filter and the exit, and the end of its output stays in the reason. Only a report that shows a test ran makes a non-zero exit a failure. Where the filter fills a token the suite's command passes as the runner's own argument (the placeholder is the whole token and the token before it is no option that takes a value), test runners read it as a test file or a pattern over test file paths, so a filter that matches no file the checkout or the change carries is sent back to the planner once; the second answer stands, since some runners read a test name there.
- A suite that fails before exercising any step leaves the criterion unverified for an environment reason (#463). A step summary on either stream can show that every step was skipped. Even a failed Cucumber scenario in JUnit can mean a setup hook failed before the first step. A verbose formatter can show a failing step without a count. Explicit step counts take precedence over printed step text. If any summary shows a passed or failed step, the usual suite and filter rules apply.
- An unfiltered flow that exits non-zero without reporting a step or test result also leaves the criterion unverified, even when the command is a wrapper. The run looks for a printed step, assertion failure, test counts or a test in TAP, JUnit or Vitest output. It does not infer silence from truncated output. Command and visual suites can signal failure by exit code alone. The reason includes the output tail and, when available, the first line of redacted stderr so a backtrace keeps its diagnosis.
- The plan prompt shows every declared suite, whatever its kind, as the flow check that runs it and the command qare then runs, and tells the planner never to copy a suite's command into a command check (#421). The plan step corrects, then refuses, an unplannable reason that says no suite is declared while the profile declares some. While a suite takes a filter, an unplannable reason that does not name that suite is corrected once, after every refusing check has passed: the second answer stands, and if that answer is refused or the turn fails, the first plan is kept (#414).
- A criterion about order or position (first, second, at the top, sorted, newest first, in title order, read from the criterion as asked and outside its quotes) whose flow asserts only that its items are there is sent back once, after every refusing check has passed, asking for an `assertOrder`, with a position when the criterion names a place, or a `proofNote` saying why none fits (#498). It is a nudge, as for an unnamed filtered suite: whether a criterion is about order is read with a pattern, so the second answer stands, and if that answer is refused or the turn fails, the first plan is kept.
- The planner plans only the checks a criterion's words ask for (#541), and is told why: every check counts, so one that fails fails the criterion, and one that cannot decide leaves it unverified. An `assertOrder` on a criterion whose words name no order, position or sequence is corrected once and then refused, like any other plan gap: two texts a criterion asks to see in one row are asserted with an `assertText` each, and an order on them, which two rows holding one of the texts leaves undecided, can only take a true criterion's proof away. The words are read from the criterion as asked, its quotes included, and loosely (any word of order, place or sequence, `first`, `above`, `between`, `sorted`, `sequence`, a quoted `Sort` among them, lets the check stand), so only a criterion with no such word at all is held to it. This changes what is planned, not how a check is read: a check that runs and fails still fails its criterion, whether the criterion asked for it or not.
- A flow does what its criterion names, at the scope it names (#503). Three shapes that fall short are sent back once each, as nudges, read from the criterion as asked, and a `proofNote` saying what the flow leaves out ends each: a criterion that says to click (press, tap) a quoted control whose flows never click an element of that name, since opening the page the control leads to shows where it goes and not that clicking it works; a criterion about every page of a kind ("every signed-in page", "each page", "all pages") whose flows reach fewer of the pages QA.md lists, naming the ones left out (QA.md's pages are the bullet lines that start with a backticked path under a heading that names pages, a placeholder segment such as `<id>` matching any one, though a path QA.md lists by itself, such as `/tasks/new`, never stands in for a placeholder page such as `/tasks/<id>` (#512), and a flow reaches a page by an `open` of it or an `assertUrl` of it); and a criterion that says one text replaces another ("X where it showed Y", "instead of Y", "rather than Y", "in place of Y") whose flows never hold Y gone with an `assertAbsent`. A `proofNote` does not end the every-page nudge when a page the planner was shown links to a page the flows leave out (#512): exploration records, for each page snapshotted, the paths on the app it links to (a snapshot keeps each link's target), and the nudge is asked once more, naming the page left out, the explored page and the linked path; the second answer stands. The verifier is told the same three shapes are evidence too thin to show the criterion, and, when a criterion about every page is among those it is asked about, what such a criterion is held to (#516): the pages QA.md lists, named from the profile `qare judge --profile` reads, a placeholder page shown by any one page of it, and a page with a query string being the same page. A flow whose action log reaches each of them and holds the criterion there is not too thin for the pages it covers; the verifier may still report it for anything else the evidence does not show, and its finding still only lowers the criterion, decided in code. QA.md reaches the planner up to 16000 characters (#503), since a real app's page list sat past the 4000 it was cut at before.
- A criterion outside a pull request's reach is named and counted apart (#546). Some criteria no check a pull request run makes can show, and an unplannable answer carries an `unplannableClass` from a fixed list that code holds it to: `ci` (only real CI, a hosted runner or hardware shows it), `release` (only a published release), `deployment` (only a deployed environment), `after-merge` (only something after the merge: a later pull request, a later run, a score over runs), `process` (the pull request process: its own text, a review, an approval), or `gap` (a pull request run could check it, but nothing this plan can declare does). A class outside the list is corrected once, then refused, like any other plan gap; an answer with none, a plan written before classes were, and a criterion code marks unplannable are all `gap`. The planner is told to mark a criterion of the first five classes unplannable with its class rather than plan a static check of the text that configures it (a grep or a test of the workflow, the release script or the deploy config), which shows the text, not the behaviour, and which the verifier rejects. The class must match the criterion's own words, read from the criterion as asked, never the model's copy, the way #541 reads order words: each class has the words that name what it is about (`CI`, a hosted runner, `/dev/kvm`, every pull request; a release that publishes or boots, `is published`, a registry; a deployment, production, staging; a later pull request, `after this merges`, `3 of 3 runs`, the proving ground; the pull request description, a commit message, an owner who approves), and words that only sit near one (`boots`, `workflow`, a published file, the latest released version) do not count. An out-of-reach class the words do not name is corrected once; an answer that still holds it stands with that criterion unplannable as a `gap`, its reason saying so, so a criterion a pull request run could check never escapes the gap count, and no other criterion loses its plan. The class changes how a criterion is named and counted, never its outcome: an out-of-reach criterion is `unverified`, never proven or waived, and nothing in it is taken from another job's result (CONSTITUTION §4). The run records it with the reason `the planner could not plan it (outside a pull request's reach: <class>): <the planner's reason>`, which opens as every planning gap does, so the execute step keeps such a run green as it keeps a planning gap; the class is read from that opening, which code writes before the planner's words. The comment, the run summary and the "QARE verdict" check run list these criteria together, after the rest, each with `unverified, outside a pull request's reach (<class>)` as its outcome and the planner's reason, say how many there are beside the counts, and say they are never proven here and belong in the issue's done-when list.
- An inferred check shows its own criterion's subject (#497). The planner is told that a check showing another criterion's behaviour shows nothing about this one, and that a criterion about a device, a client or a service the profile does not declare (a phone, a lock screen, a push notification) is unplannable, naming what is missing. Once every batch is merged, so across batches and the same at any concurrency, a criterion whose every check is inferred and is a check another criterion of the plan uses (the same suite and filter, the same command, the same request; action flows and the other kinds are not compared) is planned again once, alone, told whose check it is. An answer that still leans on it is refused, and the criterion is unplannable naming why, as is one whose second turn fails. Of several criteria that lean only on each other, the first keeps the check. The turn is paid for and timed like a batch. This keeps a check that ran for another subject from giving a criterion it never reached a `proven` at the base, which the regression rule would read.
- A criterion whose evidence can only come into existence through a model-driven session is unplannable: the executing job runs no model, so no check can produce that evidence, and the run publishes evidence only when it ends. Evidence under a declared profile directory is not an exception — a command check reading it is corrected, then refused like any other undeclared input (#168).

## The `.qa/` profile (per repo)

```
.qa/
  config.yml      # boot recipe, health check, widths/themes, suites, stub map
  QA.md           # instructions: what the app is, what matters, how to log in
  fixtures/       # seed data, test accounts: required only when config.yml has app.login (#422); app.login's fixture maps each role to its email (or username) and password (#488), and may give it an api_token an http check carries (#492)
  stubs/          # optional: notes on the stubs; every stub is a compose service config.yml names (#416)
  learned.yml     # written back by QARE: the boot recipe that last worked
```

Sketch of `config.yml`:

```yaml
app:
  boot: { compose: compose.qa.yaml, service: admin }  # service: the one the boot waits on; every service of the file starts (#510). Add build: { timeout: 25m } to give the image build longer than the default 15m
  health: { http: "http://localhost:3000/up", timeout: 120s }  # times the boot alone: images are built before it starts
  seed: { command: "docker compose -p qare-{{run.id}} -f compose.qa.yaml exec -T admin bin/rails db:seed:qa" }  # run once the app is healthy, before any check; add timeout: 10m to give it longer than the default 5m
  login:                           # optional (#422): only for a password sign-in; an OIDC-only app leaves it out and keeps no fixtures/
    fixture: fixtures/users.yml
    role: admin
    totp: { secret: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ }  # a test-only secret the seed step plants; defaults: 6 digits, 30s, SHA-1
    # backupCode: { value: 4321-9876 }                  # an alternative factor, for apps that accept one
stubs:
  - service: billing
    hosts: ["api.billing-vendor.example"]
    ports: [8080]                  # optional: ports the stub answers on, when a contained command or the browser dials them (#224)
    provided_by: { compose_service: billing-stub }
  - service: identity
    hosts: ["idp.qa.test"]
    ports: [9400]
    browser: true                  # optional: the run's browser reaches it too, through the stack's relay (#454)
    provided_by: { compose_service: idp }
  - service: mail
    hosts: ["api.mailgun.net"]
    provided_by: { compose_service: mailpit }
visual:
  widths: [1440, 390]
  themes: [light, dark]
suites:
  - { name: browser-e2e, command: "npm --prefix e2e test", kind: flow }
  - name: unit                   # the project's own tests, inside the booted service (#376)
    command: "docker compose -p qare-{{run.id}} -f compose.qa.yaml exec -T admin node --test --test-reporter=tap {{test}}"
    kind: command
    filter: test                 # optional: the placeholder a plan fills with the test name or path to run
    report: junit-xml            # required with filter: vitest-json, junit-xml or node-tap, printed on stdout
commands:                        # optional: invocations the planner may rely on (#156); forms to prefer, not the only forms (#270)
  test:
    run: "pnpm --filter {{package}} exec vitest run -t {{pattern}}"  # the planner fills {{placeholders}} itself
    about: runs the tests of one package whose name matches the pattern
    filter: pattern              # which placeholder is the test filter (#157)
    report: vitest-json          # the machine-readable report the command prints: vitest-json, junit-xml or node-tap
    scratch: [tmp/scratch]       # optional: paths the command may write, each inside the repository (#224)
    notRunExit: 77               # optional: the exit by which the command says it ran nothing, 3 to 125 (#529)
  smoke:                         # a command opts out of its cell in as many words (#224)
    run: "pnpm exec vitest run"
    about: runs the whole suite with the network its step has
    egress: uncontained          # optional; scratch beside egress: uncontained is refused at load
base:                            # optional: what the base side of a run costs (#147)
  criteria: ledger               # ledger (default: only criteria the base's ledger carries, #381), all, or none
  budget: 10m                    # the base side's wall clock; what did not run is "not compared"
  image: ghcr.io/acme/app:{base} # optional: a prebuilt base image, used when its revision label is the base commit (#381)
explore: base                    # optional: plan flows against the running base app (#377); needs app and flavour: web. A target profile says explore: target instead (#464). Absent or off, no exploration
a11y:                            # optional: what an accessibility audit holds a page to (#149)
  standard: wcag22aa             # the rule set: wcag2a, wcag2aa, wcag21a, wcag21aa or wcag22aa (default)
  fail: [serious, critical]      # the impacts that fail a check (default); minor and moderate are reported
  standing: true                 # audit every action flow, without a planned a11y check
  accept:                        # known violations, each carried with its reason
    - { rule: color-contrast, page: /legacy, reason: "brand grey, replaced in the redesign" }
mail:                            # optional: where mail checks read from (#65)
  source: { kind: mailpit, url: "http://localhost:8025" }  # the catcher in the stack
  # source: { kind: inbox, url: "https://mail.example.com/qa-inbox", authserv: mx.example.com }  # a receiving provider, whose authentication results a mail check may trust (#218)
  # domain: qa-mail.example.com  # what follows the @ of the address a run mints
ux:                              # optional: the advisory UX review (#150), which never decides a verdict
  review: true                   # false turns it off (default: on, for runs whose flows drove pages)
  rules:                         # house rules the reviewer holds screens to
    - An error message says what went wrong and what to do next.
findings:                        # optional: who a finding on main reaches (#154)
  fallback:                      # people and teams, mentioned when no change can be blamed (#298)
    - acme/qa-leads              # a team
    - octocat                    # a person; one name alone (fallback: acme/qa-leads) is a list of one
  bots: [release-robot]          # logins whose pull requests are a bot's, beyond the ones GitHub marks
requires:                        # optional: what the profile requires of the host a run lands on (#76)
  os: linux                      # linux, macos or windows
  virtualisation: true           # hardware virtualisation, which an emulator needs
  devices: [android]             # an attached device of each kind
outbound:                        # optional: hosts a build's RUN steps or a suite fetch from (#314)
  hosts: [registry.npmjs.org, "*.fonts.example"]  # a name, or *. and a name for one label under it,
                                 # or an IPv4 address, which a TLS connection reaches with no server
                                 # name; read only by the VM boundary (execute-vm: block, the default
                                 # on GitHub-hosted runners), whose allow list they join; every package
                                 # index a build or a test installs from belongs here; a stub's own
                                 # host is never one
redact:                          # optional: fixture data that must not be published
  values: ["jane@pilot.example"] # literal strings
  patterns: ['CUST-\d{6}']       # regular expressions
  masks:                         # page regions blacked out in every screenshot
    - css=.fixture-banner        # at capture (#119); a selector that does not
    - '[data-testid="fixture-email"]' # parse fails the profile when it loads
```

A profile that checks an app already running (staging, a preview deployment,
a public site) names a `target` instead of `app`; see [Running against a
deployed environment](#running-against-a-deployed-environment).

Agent-written stubs are allowed only when flagged: any check that depends on a
stub QARE wrote itself is shown as such and cannot count as `proven` without a
human note.

### Companion services (#610)

A Compose profile can replace a service with a build from another repository.
The service must already exist in Compose, be distinct from the primary
service, and appear at most once in `companions`.

```yaml
companions:
  - service: api
    repository: acme/api
    revision: main
    image: "ghcr.io/acme/api:{revision}"
```

`revision` is a branch, tag or full lowercase commit. QARE looks up each
moving ref once before starting either side. The image tag must contain
`{revision}` exactly once. The publisher must build the named commit and
publish that tag. QARE checks the OCI revision label when present, rejects a
contradiction, and runs the digest from the pull. A tag alone cannot attest
to the source of a build.

The head profile supplies both sides' defaults. Set `pairs: { api: 123 }`
in a job or `--pairs api=123` on `qare run` to replace the head side's
API with the build of the exact head of PR 123 in `acme/api`. Separate
multiple assignments with commas. In a multi-profile job, use the key
`profile/service`. A flag and a job field must agree. The reusable workflow
takes the same assignments in `companion-prs`. Leave it empty for the
default. The model cannot select a repository, revision or image.

Branch, tag and PR lookups use the public GitHub API without credentials.
For a private repository, supply a full commit and an image readable by
the runner. An unavailable ref, failed pull or missing digest blocks the
run. No stale local tag or Compose build substitutes for a missing build.
With `execute-vm: block`, the runner resolves and pulls the images and
hands them to the guest by digest. The guest checks the record against
the job and inspects the local images without making a registry request.

`result.json` carries the selected `companions` for each side, including
the service, repository, resolved `revision`, image tag, digest and, when
selected, the PR number. The comment repeats those details. The base
status says whether the comparison ran. See the
[working example](../examples/companion-app/README.md).

### Booting by command (#379)

A project with no compose file boots by its start command instead:

```yaml
app:
  boot: { command: "npm ci && npm start", image: "node:22", port: 3000 }  # build: { timeout: 25m } as for compose
  health: { http: "http://localhost:{{run.app_port}}/up", timeout: 120s }
  seed: { command: "docker compose -p qare-{{run.id}} exec -T app npm run seed:qa" }
  login: { fixture: fixtures/users.yml, role: admin }
stubs: []
```

`command` is a shell line, `image` is any image that carries `sh` and the
app's runtime, and `port` is the port the app listens on inside it. The two
forms do not mix: `app.boot` takes compose and service, or command, image
and port.

The run does not manage a process of its own for this. At boot it writes a
compose project with one service, `app`, into the temp directory as
`qare-<run id>.compose.json`, and boots that exactly as it boots a profile's
compose file:

- the image is built first, under `app.boot.build.timeout`, from the side's
  checkout (the head's, or the base tree on the base side) on the named
  image: `FROM <image>`, `COPY . /app`, `WORKDIR /app`. The checkout is
  copied, never mounted, so the app runs the pull request's code and cannot
  write to the runner's workspace, and the repository's `.dockerignore`
  applies;
- the service runs `sh -c <command>` with `PORT` set to `port`, and
  publishes `port` on `127.0.0.1:${QARE_APP_PORT}`, the run's own port, so
  `{{run.app_port}}` and the pinned health URL work as they do for compose;
- the project is `qare-<run id>`, so concurrent runs never collide, a seed
  or suite reaches the service as `docker compose -p qare-{{run.id}} exec -T
  app ...` with no file named, a contained command check finds the app by
  the project's labels, and the stop, a canceled run and `qare reap` down it
  by name, with the file the run wrote removed.

Every `$` in the command, image and path is escaped for compose, so nothing
of the profile is interpolated; the run's `QARE_APP_PORT` is. The command,
image and port come from the profile, which is reviewed like code, and no
plan can change them. A command boot runs the app alone, so it takes no
stubs: a profile that needs one boots from a compose file. No profile needs a
`.qa/stubs/` directory (#416): every stub is a compose service that
`stubs[].provided_by.compose_service` names, so nothing is read from one, and
a stub that names no compose service is refused by its name.
`examples/command-app` is booted this way in qare's own CI.

### Several profiles (monorepo)

A repository that holds several apps keeps one profile per app, in its own
subdirectory of `.qa/` (#55):

```
.qa/
  admin/config.yml   # boots the admin app
  admin/QA.md
  storefront/config.yml
  storefront/QA.md
  fixtures/          # shared across profiles: no config.yml here
```

Discovery finds the single root profile at `.qa/config.yml`, or named profiles
in the subdirectories that carry a `config.yml`. The two forms do not mix: a
`.qa/` that holds both is a layout nobody can select from, and loading it fails
closed. The root form is present exactly when `.qa/config.yml` is, so a root
profile whose `QA.md` is missing is malformed, not absent, and fails closed
rather than reading as a named-profile layout. The name `default` is reserved
for the root form: a `.qa/default/config.yml` is a layout nobody can select
from, so it fails closed too. A subdirectory without a `config.yml` is not a
profile; it is fixtures, stubs or learned notes the profiles share. A boot
profile keeps its `fixtures/` and `stubs/` beside its own `config.yml`, or
shares the ones the `.qa/` root keeps when it has none of its own.

Selection follows what a change touches: the root profile is always selected,
and a named profile is selected when a touched path falls under an area its
`paths` (added to `config.yml` as a list of `apps/admin` style prefixes,
matched at a segment boundary; the area `.` covers the whole repository), or
under the profile's own `.qa/<name>/` directory, so editing a boot recipe
selects the app it boots. A profile that declares no `paths` is selected only
by its own directory. A change that matches no profile selects none, and the
caller refuses: nothing was checked, and a verdict would have to say so.

`qare profiles [path] [--diff <path> | --paths a,b]` reports the selection
before anything runs.

A run may also check several apps in one run: its job carries named profiles,
one group per app, each with its own criteria. Every app of the group boots
under an isolation of its own (its own compose project, network and host
port); a run over several apps always mints each isolation itself, so a
caller-carried isolation is refused instead of shared, and the run hands
every app's isolation back, so a caller can stop each stack it booted. The run
writes one result carrying a verdict per app, and the comment reports them in
one comment, one section per app. Every app's redaction rules are known before
any app runs, so a secret any app declares is swept from the whole run's
evidence, not just its own. Criterion ids must be unique across every group of
the job, because a criterion's id names its evidence directory. A group that
cannot run (a profile that is not there, an isolation that will not mint, a
boot that never came up) reports its criteria unverified with the reason named,
and the other apps still run.

A plan may name the apps it is planned against: `profiles`, one
`{ name, path }` per app, whose path is exactly `.qa/<name>` — judge and
redact re-read every named profile from the .qa root the run publishes, so a
plan selects its apps from the named directories of that root — and every
criterion names the app it is checked against. `qare run --plan` builds the
several-app run from such a plan and takes no `--profile` for it. An app that
declares a hosted target is checked in its own single run instead: a
several-app result names no target.

The result of a several-app run carries where each app's profile lives, so
judge and redact apply the same rules the run did: an inline profile travels
in the result itself, and a named profile is re-read from the .qa root with
the fixtures and stubs the root shares, exactly as the run loaded it. A
profile reference the artifact cannot carry is refused, never silently read
from the app's name alone.

### Seeding

A profile that boots an app names the command that plants its QA data,
`app.seed.command`, and the harness runs it (#240): once for every app it
boots, after that app's health check passes and before its first check. The
head is seeded, the base is seeded when it boots, each app of a several-app
run is seeded by its own profile's command, and a criterion that boots an app
of its own has that app seeded before its checks.

The seed runs where a command check and a suite run: on the runner (inside
the run image, in the pipeline), from the checkout of the side it seeds, split
on whitespace and spawned without a shell, with run values substituted. The
application itself is in the compose project, so a seed that belongs inside
the booted service says so, the way a suite does:

```yaml
app:
  seed:
    command: "docker compose -p qare-{{run.id}} -f compose.qa.yaml exec -T web bin/rails db:seed:qa"
    timeout: 10m   # optional; 5m when the profile names none
```

The seed is handed what the run's own compose calls are, `QARE_RUN_ID` and
`QARE_APP_PORT`, so a compose file that binds the run's port resolves for the
seed as it did for the boot. Its environment is otherwise a command step's:
the minimal one on a host, the image's own in a container. A seed command
that needs a shell (a pipe, `&&`, a quote) is refused at plan time, before
its app boots, naming `app.seed.command`; the answer is a script the command
names. Like every other plan-time refusal, it is made when that app's turn
comes: in a several-app run the apps before it have run, and in a two-sided
run the base has.

What the seed did is evidence the harness wrote: `seed.log` in the side's
evidence directory (`seed-<app>.log` in a several-app run,
`checks/<criterion id>/seed.log` for a criterion's own app) carries the command as
run, its output and how it ended, on a run that passed as much as on one that
did not. A seed that exits non-zero, outlives its bound or cannot start
leaves every criterion it was for `unverified`, naming the command and its
exit code, with that log as the evidence, and the run is `blocked`: an app
that was not seeded proves nothing about the change, and nothing is `failed`
on its account. At the base, a seed that fails means the base did not
execute, with `base/seed.log` kept as the reason's evidence, and the head is
checked regardless.

### Run-scoped values

Strings in the profile, the seed step, commands, flows and checks may carry
`{{run.<name>}}` references, which the harness substitutes with values minted
fresh for each run. The first minted value is a per-run mail address
(`{{run.mail_address}}`, the run's id on the profile's `mail.domain`, or on
`localhost` when it names none), and a run id and started-at timestamp come
free with it (`{{run.id}}`, `{{run.started_at}}`). A run against a target also mints
`{{run.target_url}}`, the URL its checks point at, and a run that boots its own
app mints `{{run.app_port}}`, the host port its compose project publishes the
app on (#53). With a [local SMS catcher](#sms-checks), the checks can use
`{{run.sms_number}}` after boot and seeding. Checks may also carry
`{{mail.<name>.link}}` or `{{sms.<name>.link}}` references, which the harness substitutes at run time
with artefacts the run has observed (single-use artefacts, below). This is
substitution, not a language: no expressions, no conditionals, no nesting. A
reference to a name the harness does not mint, to an artefact from a mail check
that has not run yet, or an unterminated `{{`, fails the run closed at plan time
and nothing boots. The minted values are written to the run's evidence, so a
reader can see which address a run used, and two concurrent runs never collide.
Flow definitions substitute with the flow runner.

### Run isolation (#53)

Two runs of the same repository at the same time never share a compose stack.
Every run boots its app under its own compose project, `qare-<run id>`, so the
project's name, network and volumes belong to that run alone. The app's host
port is allocated per run too: the harness picks a free port and hands compose
both it and the run id as `QARE_APP_PORT` and `QARE_RUN_ID`, so a profile's
compose file binds it with `ports: ["${QARE_APP_PORT:-3000}:3000"]` and two
concurrent runs never collide on the host.

The health URL names where the app answers. A profile may write the port as
`{{run.app_port}}` — `http://localhost:{{run.app_port}}/up` — and a plain local
port in the health URL is pinned to the run's port either way, so the run
proves the app it booted and not another run's. A URL the harness cannot name
(a remote target, or one with no explicit port) is left unchanged.

A flow addresses the booted app in one of two ways, and both open the same
page (#264). A path, `{"action":"open","url":"/auth/sign_in"}`, opens that
page on the app the run booted: it resolves on the origin of the health URL,
with the run's values substituted and the port pinned as above, which is the
origin the run proved healthy, so each side of a two-sided run opens its own
app. A path cannot leave that origin: leading slashes are a path on the app,
never a protocol-relative URL. The full address,
`http://localhost:{{run.app_port}}/auth/sign_in`, names the same origin by
its run value. A visual check and an a11y check name their page by path the
same way. The plan step tells the planner this address, with the run's port
by name even when the profile's health URL writes a number, so neither form
is a guess and no port number reaches a plan. Every caller that plans (the
pipeline's `qare plan`, a one-off `qare check`, and ledger ingest) reads how
the app is addressed from the profile through one helper, `plannerAddress`
(#267): the target's origin, the client build's driver, or this address of
the app the run boots, whichever the profile names. An address written into
a prompt is built from the parts of a URL that cannot carry a secret, the
scheme, the host and the port, and from nothing else: never the userinfo,
the path, the query or the fragment, however the URL is spelt. The planner
needs no more, since a path resolves against the whole target URL at run
time and a command reaches the target through `{{run.target_url}}`, which
the harness fills. A path on a target resolves
below the target URL, and a path in a client build resolves inside the
application, as they did. A path with no app to be a page of (the run booted
none and the profile names no target, or the health URL names no http origin)
is not something a browser can open and says nothing about the change: the
flow is `unverified`, naming the path and why, and never `failed`.

A run writes `isolation.json` into its evidence before booting — the project,
the run id, the port, the started-at timestamp — so whatever happened to the
run, what it booted is findable. Cleanup has three paths: a boot that outlives
its health deadline is torn down by the boot watchdog; a canceled `qare run`
(SIGINT/SIGTERM) stops its own project before the process exits; and a run
that died without stopping its stack is reaped by hand with `qare reap`, which
takes down a named run's project, or — with no names, the quiescent sweep —
every running compose project named `qare-*` and nothing else. A stuck run is
reaped rather than holding the queue, and a sweep is for when no qare run is
left working, because it downs active runs too.

### Visual checks

A `visual` check (#143) captures one page at each width and theme and, when
the run has two sides, compares each capture with the same page at the base.
The plan names the screenshot, the page, and the widths and themes the
criterion is about; a check that names no width or theme takes the profile's
`visual` section, and one with no theme anywhere is captured in `light`, the
browser's default colour scheme.

```json
{ "kind": "visual", "name": "dashboard on a phone", "screenshot": "dashboard", "url": "/dashboard", "widths": [390], "themes": ["light"] }
```

`url` is a path on the app: below the target URL on a target run, and on the
origin the run proved healthy on a run that booted the app, so the base and
the head each capture their own app. It may be a full URL and may carry run
values. Without it the check captures the app's root. The page is opened at
the URL as written, at a viewport of the width named.

The base screenshots are the ones the base side of the run saved (#147).
There is no other way to get one: the base side captures into `base/`, is
torn down, and the head side reads those captures and diffs its own against
them, pixel for pixel. Baselines are never kept between runs.

| What happened | Outcome |
| --- | --- |
| Every capture taken, every pair identical | `proven` |
| A pair differs at any width and theme | `failed`, with the diff image as evidence |
| A screenshot could not be taken, or the backend did not start | `unverified`, naming why |
| The base side saved no screenshots (it did not boot, the profile's `base` limits left the criterion out, the page could not be captured there) | `unverified`, naming why, never `failed` |
| The two sides were masked differently | `unverified`: a region masked on one side only would show as a difference |
| The run has one side (a target, #122, or a run nobody asked a base of) | `proven` from the head's captures alone; the record says there was nothing to compare with |

The outcome is computed in code from the captures and the diffs. Which
differences a change intended is not decided yet (#40), so any difference
fails the criterion, and a difference against the base is a regression by the
rule above: proven at the base, failed at the head. An outcome that only says
the base had no screenshots this time is not cached (#47).

Masks (#119) are the same at both sides: the head profile's `redact.masks`
are in force at the base too, beside the base profile's own, so a mask the
change adds never shows as a difference.

Evidence, under the check's directory: `visual.json` (the page, the side,
each capture with the masks in force for it, each diff, the outcome and its
reason), `head/<width>x<theme>.png`, and on a compared run
`base/<width>x<theme>.png` and `diff/<width>x<theme>.png` for each pair that
differs. The diff image is the head, dimmed to grey, with every differing
pixel in red. On a target run `outbound.json` records what the screenshot
browser reached, and a host the profile does not declare refuses the run, as
it does for a flow (#122). The text of the record is redacted like any other
evidence; the images are masked at capture, and the pipeline's sweep (#52)
accepts them as images.

### Accessibility checks

A screen can meet every stated criterion and still be unusable with a keyboard
or a screen reader. Accessibility rules are objective, so they are checked in
code and decide the outcome (rule 3). An `a11y` check (#149) runs a rule
engine, axe-core, in the pages it visits. It names its page, or reaches it
with the actions a flow takes, never both; with neither it audits the app's
root.

```json
{ "kind": "a11y", "name": "settings are accessible", "url": "/settings", "inferred": true }
{ "kind": "a11y", "name": "the dashboard after sign-in", "actions": [{ "action": "open", "url": "/login" }, { "action": "click", "element": { "role": "button", "name": "Sign in" } }, { "action": "assertText", "text": "Dashboard" }] }
```

The planner may add one to any criterion about a user interface, marked
`inferred` unless the criterion asked for it. A profile whose `a11y` section
says `standing: true` audits every action flow of the run without a planned
check, and what the audit finds decides the flow's criterion. A flow that
names a `suite` runs a browser of its own, which nothing here can audit.

The audit rides the flow's own session, so nothing is driven twice. The page
is audited where the plan itself declared it settled: after each `open`,
after each `waitFor`, `assertText`, `assertElement`, `assertUrl` and `assertOrder` that held, and at the
end of a flow that passed, skipping a point nothing acted on the page since
the last one. Each point is audited at every width and theme: the check's own,
else the profile's `visual` section, by resizing the viewport and emulating
the colour scheme in place and putting both back. With no width anywhere the
page is audited once at the viewport the flow ran in, and with no theme in
`light`. The engine's source is evaluated into the page, never fetched by it.
Only the page's own document is audited; content inside a frame is not.

The profile's `a11y` section says what a page is held to: `standard` is the
rule set, `fail` the impacts that fail a check, and `accept` the violations
the project knowingly carries, each with a `reason` and optionally narrowed to
a `page` (the URL path) and an `element` (its snapshot path or selector). The
configuration in force is written into the record, so a change that accepts a
violation shows that it did.

New and existing violations are told apart on the two sides the run already
executes (#147), the way a visual check gets its base screenshots: the base
side audits and saves its record under `base/`, and the head side reads it.
A head violation is matched against the base audit of the same point of the
flow, width and theme, first on its exact identity (rule, snapshot path,
selector) and then on its path with occurrence indexes dropped, each base
violation matching once, so an unnamed button added beside an old one is one
new violation and not two. The head profile's rule set, impacts, accepted
list, widths and themes are in force at the base too, so a pull request that
turns the audit on is compared under one set of rules and old debt does not
fail it.

| What happened | Outcome |
| --- | --- |
| No violation at a failing impact, or only accepted ones | `proven`; milder findings are listed as `reported` |
| Two sides, and every failing violation was already there at the base | `proven`; each is listed as `existing` |
| Two sides, and a failing violation the base audit did not have | `failed`, naming the rule and the element; a regression by the rule above |
| Two sides, failing violations at the head, and no base audit to hold them against (the base did not boot, the profile's `base` limits left the criterion out, its flow stopped earlier) | `unverified`, naming why, never `failed`; not cached (#47) |
| Two sides, failing violations at the head, the base revision has no usable profile, and the audit is one the planner inferred, or a standing one, on a criterion that does not ask for accessibility | `proven` as far as the audit goes: each violation is listed as `advisory`, naming the missing base, and the criterion decides on its other checks; not cached (#419, #426) |
| One side (a target, #122, or a run nobody asked a base of) and a failing violation | `failed`: nothing excuses it |
| The audit could not be made (a driver with no audit, axe-core missing, the page threw) | `unverified`, naming why |
| The flow part failed an assertion, or could not run an action | the flow's own outcome; what was audited on the way is still recorded |

A head with nothing wrong is proven without reading the base: nothing can be
new on a clean page.

An audit is inferred when the plan marks it `inferred` and the criterion's
own words do not ask for accessibility (#419). Code reads the words: a
criterion that says accessible, WCAG, contrast, screen reader, keyboard,
focus, tap targets, alt text or ARIA asked for the audit whatever the plan
says, so a plan cannot turn an asked-for audit advisory. Only a base with no
usable profile makes an inferred audit advisory. A base that has a profile
and did not boot, or a limit that left the criterion out at the base, is the
row above, and a run with one side holds an inferred audit as it holds any
other. A standing audit is the profile's own ask, and on the pull request
that onboards a repository the profile is the change itself: with no usable
profile at the base, a standing audit is advisory on the same terms, unless
the criterion's own words ask for accessibility, when it decides as any
audit with no base to compare with does (#426).

Evidence, under the check's directory beside the flow's own: `a11y.json` and
`a11y/<point>-<width>x<theme>.png`, a full-page screenshot of each audited
page that had a violation, masked like every other screenshot (#119) and
withheld while a one-time code is on the page (#64). The record names the rule
set, impacts and accepted list in force, each audit, and each violation on
each element: its rule, impact and help text, its status (`new`, `existing`,
`accepted` with the reason, `reported`, `uncompared`), the page, the
element's role, accessible name and path from the normalised snapshot (#82),
its selector, and the screenshot it appears in. An advisory violation carries
the reason, and so does the record's `advisory`. An element the snapshot does
not hold (the document itself, text with no role of its own) is named by its
selector alone. Markup is not recorded: it is where fixture data leaks. The
record is redacted like any other evidence, and the audits are swept before
they are compared, so a redacted name reads the same at both sides.

The criterion's result carries the counts (`a11y`, with `advisory` only when
there are advisory violations) and, for advisory ones, why (`a11yAdvisory`).
The comment lists them by criterion under "Accessibility", with the reason
for each criterion whose violations were advisory, so violations that fail
nothing are still reported where the verdict is read.

### Advisory UX review

Some problems a change introduces are judgement calls no criterion states: a
confusing flow, a label that does not match the ones around it, an error
message that helps nobody, a screen that breaks the patterns of the product.
A model can spot these, and a model decides nothing (rule 3). So the review
(#150) is advisory: its findings are shown to a person, and are never in the
verdict.

It runs in `qare judge`, after the verdict is computed, as the second thing
judge asks the model: through nare, with the read-only tool set and the
evidence directory as its file root, exactly as the verifier is run, in the
step that already holds the model key (rule 7). It is on by default. A run
with no screen makes no call, and neither does `--runner none`, a refused
run, or a profile whose `ux` section says `review: false`.

A screen is the evidence directory of one check that drove a page: one that
holds a flow's action log, an accessibility snapshot (#82) or an audit record
(#149). The run checks the criteria of the change, so the screens its flows
visited are the screens the change touched; the base side's evidence is not
reviewed. For each screen the reviewer is handed the text evidence the
harness saved, with the text of the criterion the check belongs to, `QA.md`,
and the profile's house rules (`ux.rules`: a design system, voice and tone,
patterns to hold to). All of it is swept with the run's redaction rules before
the model sees it, as the planner's copy of `QA.md` is. In a run of several
apps each screen names its app, and a rule is held to the screens of the app
whose profile wrote it. It reads no screenshot: nare's `read` tool returns
text, so the reviewer works from the snapshots and logs and is told so
(ViviDynamics/nare#48 asks for images).

Each finding names its screen, a category (`label`, `error-message`,
`consistency`, `flow`, `copy`, `layout`, `feedback`, `other`), a severity
(`high`, `medium`, `low`), what was seen, why it matters, and the element it
is about. Code rebuilds the answer field by field:

- a finding about a screen the reviewer was not given is dropped;
- the criterion and the screenshot are attached from the screen, so a finding
  names only a screenshot the harness saved (rule 4), and none when it saved
  none;
- text is cut to one bounded line and redacted with the run's rules, and at
  most 12 findings are kept, the most severe first;
- nothing else the model wrote is carried. The answer schema has no field
  for a criterion, an outcome or a file.

The boundary with the verdict is structural, and a test holds it:

- The findings live under `advisory` in `judged-result.json`. The judge
  builds its result from named fields that do not include that key, so a
  result judges the same with and without it, whatever the findings say.
- The check run and judge's verdict line are written from the judged result
  before the review is added. The comment shows the findings in a section of
  its own, "Advisory UX review", below everything the verdict rests on, saying
  that they are a model's opinion, not evidence, and that the verdict was
  decided without them.
- A reviewer that throws, stops, answers something that is not a findings
  list, or has not answered within five minutes (its process is then killed)
  is `unavailable`, with the reason and no findings. The reason names a fixed
  failure class, never the call's own words (#469), which go to the judge
  step's stderr. The verdict, the
  exit code and the check run are what they were. This is the one place a
  model failure does not stop anything, because nothing rests on it.
- `qare replay` compares a stored verdict without its `advisory` key: the
  recompute calls no model, and the review is no part of the verdict.

A person acts on a finding with a reply on the pull request, written as the
first line of a comment and naming the finding by its id:

- `/qa-dismiss <id>`: the finding is not raised again on that pull request.
  A finding's identity is its screen, its category and the element it names
  (what it saw, when it names none), hashed to eight characters. The next
  run's reviewer is handed what was dismissed and told not to report it
  again, and a finding with a dismissed identity is dropped in code and
  counted. A model that rewords a dismissed finding and names its element
  differently is caught by the first half or not at all; that half is
  advisory too.
- `/qa-promote <id>`: the finding becomes an issue, carrying what was seen,
  why it matters, the screen, the screenshot (the link it was pushed to on
  `qa-assets`, or its name when it was not pushed), and a link back to the
  pull request. qare files no issue unless asked: a model's opinion does not
  interrupt anyone.

`qare-action advisory-replies` carries the replies out, as a sweep of the
pull request's comments that is safe to repeat: each reply is answered once,
in a comment that is also the record, so nothing is dismissed, filed or said
twice, and a finding promoted a second time is pointed at its issue. The
issue carries a marker naming the pull request and the finding, so a sweep
that died after filing it and before recording it finds the issue again
instead of filing another. The
findings ride qare's evidence comment as data, and both they and the records
are read only from comments the posting identity wrote; a reply counts only
from an owner, a member or a collaborator of the repository. The pipeline
runs the sweep in judge before the model is asked, and again the moment a
reply is made when the caller listens for `issue_comment`
([pipeline.md](./pipeline.md)).

### Pull request template checks

A plan may request `{"kind":"pr-template","name":"Blank and filled template"}`.
The job accepts just `{"kind":"pr-template"}`. It reads a fixed regular file
in the checkout without a shell or browser. The PR criteria reader must
return no criteria on the original and exactly the injected criterion on
the filled example. A parser error or an ambiguous placeholder fails the
check. See [Testing a pull request template](pipeline.md#testing-a-pull-request-template).

### HTTP checks

An API criterion ("POST /orders with no items returns 422") is about what the
running app answers, which needs neither a browser nor a committed script. An
`http` check (#378) sends one request to the app under test and judges the
answer in code (rule 3):

```json
{ "kind": "http", "name": "an empty order is refused", "method": "POST", "path": "/orders",
  "headers": { "content-type": "application/json" }, "body": "{\"items\":[]}",
  "expect": { "status": 422, "headers": [{ "name": "content-type", "contains": "json" }],
              "json": [{ "path": "error.code", "equals": "empty_order" }] } }
```

A model may plan one, so the request is bounded where the plan loads, and the
loader refuses anything else:

- **Where it goes.** A `path`, never a URL: the run resolves it on the origin
  of the app it booted and proved healthy, with `{{run.app_port}}` pinned, or
  below the profile's target URL. A path that climbs out of either, a desktop
  build, a profile with no app and no target, and a target URL that carries a
  credential are refused or left unverified by name, and nothing is sent.
  Redirects are the answer and are never followed.
- **What it carries.** The method is one of GET, HEAD, POST, PUT, PATCH,
  DELETE and OPTIONS. At most 32 headers of at most 8 KiB each, never one the
  client writes from the request (`host`, `content-length`, `connection` and
  the like); a string body of at most 64 KiB, none on a GET or HEAD; a timeout
  of at most 120 s. The strings may name run values, and nothing else is
  substituted. Only what the plan wrote is sent, and the login role's API
  credential from the profile's fixture when the check names
  `"credential":"login"` (#492): the run adds no other header, cookie or
  credential, nothing from its environment, and execute still holds no
  secret (rule 7). The credential is a QA-only value the seed plants, as the
  login password is.
- **What decides.** `expect.status` is always named, one code or a list.
  Header matchers name a header and one of `equals`, `contains`, `matches` or
  `exists`; JSON matchers name a dot path into the parsed body and one of the
  same four, judged as a tool check's are. An answer the matchers refuse
  fails the criterion, and so does a JSON matcher on a body that is not JSON.
  No answer within the timeout, nowhere to send the request, and a body larger
  than the 1 MiB the check reads leave it unverified: the check could not
  look. The verifier may still argue the evidence down, never up.

The request and the response (status, headers and body) are recorded in
`http.json`, redacted by the run's rules. The values of `authorization`,
`proxy-authorization`, `cookie`, `set-cookie` and any header whose name names a
secret are replaced, a credential the plan wrote is swept wherever the answer
echoes it, a JSON body has its secret keys redacted, and the body kept is cut
at 16 KiB.

The planner is offered the kind only where there is an app to address, the
booted app or a target, and on a flavour with no browser too: it opens no
page. It is told to prefer an http check to a command or a grep for what the
running app answers, and to keep a named test from a suite for behaviour
inside the code that no request shows. A planned http check with nothing to
address is corrected.

A criterion whose text ends in `(http)` names an http check as its proof
(#423). Where the kind is offered, the planner is told to plan one for it, or
to keep other checks and write why in the criterion's `proofNote` (for
example, that only a signed-in request shows it). The plan step corrects, then
refuses, a tagged criterion planned with no http check and no `proofNote`. The
tag is read from the criterion as asked, not from the model's copy of it.
`proofNote` is an optional non-empty string on a planned criterion, and the
loader refuses one on an unplannable criterion, whose reason already says why.

### SMS checks

Use a disposable Compose stack to test the path a visitor takes from
requesting a text to reaching the next page. The [SMS example](../examples/sms-app)
includes the app, catcher, profile and a runnable plan. In `.qa/config.yml`
declare a range of synthetic numbers and the path to the catcher on the
app's own port.

```yaml
sms:
  range: { first: "+12025550100", last: "+12025550199" }
  source: { kind: catcher, url: "http://127.0.0.1:{{run.app_port}}/sms" }
```

The numbers include a leading plus and 7 to 15 digits. Use equal widths
and at most 10,000 consecutive numbers. The URL must use HTTP on
`127.0.0.1` or `localhost` with `{{run.app_port}}`. The adapter refuses
redirects. An app that starts from a command, a deployed target and a
client build cannot declare this source.

1. In a flow, type `{{run.sms_number}}` into the destination field and
   ask the app to send the text. The run reserves that number in its
   stack after boot and seeding. An isolated criterion owns its own stack
   and reservation.
2. Wait for a case-sensitive substring in the body of a text to that number.
   The check below also extracts a code.

```json
{ "kind": "sms", "name": "signin", "body": "Your sign-in code is", "code": {}, "singleUse": true, "timeoutMs": 10000 }
```

3. Have a later flow type `{{sms.signin.code}}` or open `{{sms.signin.link}}`,
   the first HTTP or HTTPS link in the message. A command can also consume
   these values. Use a unique name without dots or braces. The producer
   must precede its consumer in the same stack. A name shared with a mail
   check stays separate. With `singleUse: true` a second consumption of
   the same code or link is unverified.

Omit `code` for a notification. An empty object selects six to eight
digits. With `"code": {"pattern": "PIN ([A-Z]+)"}` the first capture is
the code. An exhausted range, unreadable source, missing match by the
deadline (60 seconds by default) or missing requested code leaves the
check `unverified` with a reason.

The receipt `sms.json` records when a message arrived, wait time, polls,
body match, code presence and link count. Message bodies stay in the
catcher. The runner sweeps the codes and links it reads from later evidence
and withholds screenshots and traces of flows using either. On exit it
releases the number and records the count deleted or a cleanup error in
`sms-cleanup.json`, with a suffix for a named app or isolated criterion.

The [example catcher](../examples/sms-app/catcher.mjs) accepts form fields
`To` and `Body` on `POST /2010-04-01/Accounts/ACtest/Messages.json`. It
holds messages in memory. The app exposes only the lease and listing
operations under `/sms` for the runner. There is no outside delivery.
Reading a real SMS provider on a deployment remains a follow-up. It shares
[the credential decision for mail in #217](https://github.com/ViviDynamics/qare/issues/217#issuecomment-8209915882).
A trusted reader would need to hold the provider credentials. The current
profile rejects a provider source and rejects `sms` on a deployed target.

To run the browser example from the repository root with the workspace
installed and Docker available, use the same steps as the Compose CI job.

```sh
pnpm --filter ./packages/core build
docker build -f images/core/Dockerfile -t qare-core:ci .
node packages/core/node_modules/playwright-core/cli.js install --only-shell chromium
node scripts/sms-boot.mjs qare-core:ci
```

With Chromium installed, `node scripts/sms-browser.mjs` exercises two
runs sharing one catcher over loopback without Docker. It checks that the
two numbers fall in the profile range, that neither run can read the other
message and that both users reach the dashboard. The hosted Compose job
also checks stack containment.

### Mail checks

A `mail` check waits for one message at an address and reads it. The address
and every matcher (`from`, `subject`, `body`) are literal substrings, may carry
`{{run.<name>}}` values, and all matchers must match the same message. The
harness considers only messages the source received after the criterion's
checks began, so a rerun waits for a new message instead of matching the
previous run's mail. The window opens with the criterion, not with the mail
check, because the check that makes an app send runs before the mail check: a
message sent while it ran has already arrived by the time the wait begins. So
the check that causes a message sits before the mail check, in the same
criterion.

A mail check may declare `code: {}` when its message carries a one-time code
(#64): the harness extracts the code from the body — by default the first run
of six to eight digits, or the first capture group of a declared `code.pattern`
— publishes it as `{{mail.<name>.code}}` for later checks, and sweeps it from
the evidence like any other secret. A message with no code in it is
`unverified`, naming the mail check and the pattern it looked for.

A mail check may assert how its message was delivered, not only that it
arrived (#218):

```json
{ "kind": "mail", "name": "welcome", "address": "{{run.mail_address}}",
  "authentication": { "require": ["spf", "dkim", "dmarc"], "domain": "example.com" },
  "placement": "inbox" }
```

- `authentication.require` names the mechanisms that must pass;
  `authentication: {}` asks for all three. `authentication.domain` is the
  sending domain expected: the domain of the message's From header, which the
  passing results must be for or align with.
- `placement` is where the mailbox must say the message landed.

**The receiving provider's verdict is the evidence.** qare reads the
`Authentication-Results` header (RFC 8601) the receiver added to the message:
the server that judged, each `method=result`, and the domain each was
evaluated for (`smtp.mailfrom` for SPF, `header.d` for DKIM, `header.from`
for DMARC). It verifies no signature and asks no DNS itself.

**A header proves nothing by itself, so the profile names the receiver.** A
sender can write `Authentication-Results` too, and the application under
test is the sender. Results count only when the profile declares its mail
source to be a receiver that judges mail, by the id that receiver writes its
results under:

```yaml
mail:
  source: { kind: inbox, url: "https://mail.example.com/qa-inbox", authserv: mx.example.com }
```

Only a header under that id is read, wherever it sits in the message: a
receiver deletes any header a message arrives with that claims its own id
(RFC 8601, section 5), so a header under it is the receiver's own. With no
`authserv` declared, no header in a message is trusted, whatever it says, and
an authentication assertion is `unverified`. A Mailpit catcher cannot be
declared one: it judges no mail and removes no forged header, so
`mail.source.authserv` beside `kind: mailpit` is refused when the profile
loads. The receiver is the profile's to name and never the plan's: a plan is
a model's output, and `authentication.authserv` in a plan is refused.

One passing DKIM signature is enough; with a sending domain expected, it must
be one for a domain that aligns with it, since a relay's own signature
passing says nothing about the domain the message claims to be from.
Alignment is read from the names alone, without the public suffix list: the
same domain, or one a subdomain of the other. The receiver's own `dmarc=`
result is the verdict that counts; the alignment in the evidence is a
reading aid.

**A shortfall is the environment's, never the product's.** A message that
fails a required mechanism, comes from a domain other than the one expected,
or landed elsewhere than expected leaves its criterion `unverified`, with the
record at fault named in the words it is looked up by (`dkim=fail for
header.d=example.com; look at the DKIM key s1._domainkey.example.com`, the
SPF record of the envelope sender's domain, the DMARC record
`_dmarc.<from domain>`), and whose verdict it is. It is never `failed`: a DNS
record or a relay setting is not what the change under test did. Nothing such
a message carries (its link, its code) is published to later checks. A source
that reports no authentication results under the declared receiver's id, and
a source that is no declared receiver at all, as a catcher in the stack is,
leave the assertion `unverified` naming the source, never passed; so does a
mailbox that does not say where a message landed. A diagnostic names the
property the receiver evaluated (`smtp.helo` where SPF was checked for the
HELO name, not always `smtp.mailfrom`).

Whichever way it goes, `message.json` carries what was read, `authentication`
(the server, the From domain, and each result with its domain and whether it
aligns) and `placement`, and the comment shows them in one line beside the
message. If a requested code is absent or delivery leaves a check
unverified, the criterion's evidence list links to the redacted
`message.json` for that check. A check that received no matching message
adds no link. The outcome stays `unverified` in both cases.

Where the messages come from is the profile's business, not the plan's, so the
same check text reads from whatever source the profile declares (#65). Every
source sits behind one interface with four reads: list by address, list by
arrival time, read a message, delete an address's messages. The profile's
optional `mail` section names one source:

- `mail.source: { kind: mailpit, url }` reads a Mailpit catcher in the stack
  over its HTTP API. `url` is where its web interface answers, webroot
  included. Mailpit's search matches a substring of an address, so the adapter
  filters recipients exactly and deletes by message id.
- `mail.source: { kind: inbox, url }`, or the older `mail.inbox: <url>`, is the
  listing contract any sink can implement: a GET of the URL with `address` and
  `after` query parameters answers `{ "messages": [...] }`, each with `from`,
  `subject`, `body` and `received_at`; a DELETE of it with `address` removes
  that address's messages and answers `{ "deleted": <count> }`. A message may
  also carry `headers` (an object of header name to its value or values) and
  `placement` (where the mailbox says it landed), which a check that asserts
  delivery reads (#218).

The Mailpit adapter reads a message's headers from the catcher
(`/api/v1/message/{id}/headers`); a catcher that does not serve them leaves
the message without headers, and a read that runs out of its check's time
ends the read. A catcher adds no `Authentication-Results` header of its own,
removes none the sender wrote, and has no folders, so against it an
authentication or a placement assertion is always `unverified`; they mean
something against a receiving provider the profile names.

A source URL may carry `{{run.<name>}}` values, so a stack can serve its
catcher behind the one port a run mints. The runner polls until a message
matches or the check's timeout passes.

`mail.domain` is the domain the run's address is minted on, for a source that
only receives mail for a domain the project controls. Use the minted address
wherever the app is asked to send: one address per run means two concurrent
runs never read each other's mail, whatever source they share. A dedicated
subdomain for test mail keeps it apart from mail people read, and a person's
mailbox is never a mail source.

A mail check a model plans waits at the minted address (#494), and the plan
step corrects, then refuses, one that waits at any other fixed address, with
one exception: when the profile boots its app and reads a Mailpit catcher
(`mail.source.kind: mailpit` beside `app`), the catcher sits in the run's own
stack, so what the app sends reaches no person and no other run, and a check
may also wait at a QA user's address. Most apps mail only the signed-in user,
so the minted address there never receives anything. A QA user's address is
the login fixture's identifier when it is an address, or one the QA.md the
planner reads gives (after redaction, so a swept address is never offered),
and the planner is told them. An inbox source, `mail.inbox`, a target's
catcher and a profile with no mail section keep the minted address as the only
one, since their mail can be a person's or another run's. A hand-written job
is not held to this: the rule binds what a model plans.

When a run finishes it deletes the mail at the address it minted, so an address
is never found again with stale mail behind it, and writes what it deleted to
`mail-cleanup.json` in the evidence. Only the minted address is cleaned: a
literal address may be shared with a run still waiting at it, so it is left
alone and the record says so. Cleanup decides nothing: a source that cannot
delete is named in the record and the verdict stands.

Adapters for a real provider on a deployed environment (a hosted inbound
endpoint with a credential, IMAP or a mailbox API) are not built yet, and
neither are assertions on a message's authentication results; #217 and #218 track
them. Until then a profile declares a sink.

A message that matches is proven, and the evidence records what the harness
actually observed: the sender, the subject, an excerpt of the body, the wait,
and links extracted from the body, marked as harness-produced data rather than
claims. The criterion's result carries the same record (`mail`), and the
comment shows it under "Mail", so the message that proved a criterion is read
where the verdict is. Before any of it is written, every mail address and
every run of digits shaped like a one-time code is swept from the subject and
the body, whether or not the check declared a code; the sender stays, because
it is the app's own sending identity; and the body is never stored whole, only
the excerpt. The first link, which a later check may follow, is swept as the
secret it is (single-use artefacts, below). The record also says where the
message went (#515): `address`, the address the check waited at, and `to` and
`cc`, the recipients the message's own headers name, as the source reports
them. The address waited at is the run's minted one or a QA user's (#494), so
it is shown as the run's rules leave it, as is a recipient that is that
address; any other recipient is swept like an address in the body, since it
may be a person's, and an address a redaction rule names is redacted in all
of them. A message that never arrives, and a mailbox that cannot be reached, are
both `unverified` with the reason naming the mailbox — neither is a product
failure, and neither may be reported as one. The two are told apart by what the
mailbox did (#495): a wait whose last poll the check's own deadline cut off,
after the mailbox had answered earlier polls, is a message that never arrived,
"no message arrived at <address> within <timeout>ms", with the polls made and
that the last was cut off; a mailbox that never answered a poll, or answered
with an error, is one that could not be read.

### Single-use artefacts

A confirmation link, a password-setup link and a one-time code are all spent the
moment they are used. A mail check may declare `singleUse: true`: the links in
the message it waits for are artefacts, and the harness follows each at most
once per run.

A later check reads the artefact with a `{{mail.<name>.link}}` reference, which
resolves at run time to the first link of the message `<name>` read. Plan time
enforces the ordering before anything boots: a reference must name a mail check
that runs earlier in the job, must read a field the mail check exposes (`link`
and `code`, the latter only when the check declares `code`), and cannot be
ambiguous, so a name shared by two earlier mail checks is refused. The seed
command and a mail check's own matchers carry `{{run.*}}` values only — a mail
artefact does not exist before a run starts.

The first consumer to substitute a single-use artefact consumes it; a later
check that would substitute the same value is skipped `unverified`, naming the
spent artefact and the criterion that consumed it, and its command never runs. A
retry requires a fresh message: the same value is not used twice inside a run,
and a mail check without a message, without its artefact, or with its artefact
spent is `unverified` with the reason naming the artefact — never failed. A mail
check that does not declare `singleUse` may be read by every consumer.

The consumer's evidence records the consumption in `consumed.json`: the artefact
and the mail check it came from, the criterion and check that consumed it, and
the response — the consuming command's status and its stdout and stderr paths.
Flow checks read artefacts the same way (#64): an `open` action's URL and a
`type` action's value may carry `{{mail.<name>.link}}` or `{{mail.<name>.code}}`,
resolved at run time from the message the run observed, and every value that
landed on the page is swept from the action log like the codes the harness
generates itself.

### The second factor

An app that signs its users in through a second factor is checked through that
factor, not around it (#64). The profile's `app.login.totp` carries a test-only
secret the profile's own seed step plants in the QA database — RFC 6238
settings, with sane defaults: six digits, a 30-second period, SHA-1, and
`backupCode` for an app that accepts a recovery code instead. The secret is
swept from every piece of evidence the run writes, alongside the profile's own
redaction rules. The guidance to repos is to seed a known secret and let the
harness log in the way a person does, rather than to disable the second factor
for QA: a login that skips the factor skips whatever the factor protects.

The password itself is typed the same way (#488): `{"action":"password","element":{...}}`
types the login role's password, which the profile loader reads from
`app.login`'s fixture (a YAML mapping keyed by role, each entry with its
`email`, or `username`, and its `password`). The password is swept wherever
the second factor's secret is, QA.md and the diff included before the planner
reads them, so a plan that signs in through the app's form never carries it,
and a flow whose fixture names no password for the role is `unverified`
before anything runs. The field it goes into is concealed in every capture.
What the planner reads holds only the redaction marker, `[redacted]`, where
the password was, so a plan that sends the marker (#517), typed or chosen in
a flow, in an http check's path, headers or body, in a command or in a tool's
arguments, is corrected once and then refused like any other plan gap; a
`type` action is pointed at the `password` action when the fixture gives one.

An http check carries the login role's API credential the same way (#492).
The fixture entry may give the role an `api_token`, sent as a bearer token in
`authorization`, or, with `api_header: X-Api-Key`, as itself in that header
(a name the client writes, such as `host`, carries none). A check asks for it
with `"credential":"login"` and never writes its value or its header: the
plan loader refuses an `authorization` header beside it, and execute refuses
a planned header of the name the fixture gives. The token is swept wherever
the password is, QA.md and the diff included before the planner reads them,
and from every evidence file; `http.json` shows the header redacted and says
the run added the login role's credential. The planner is told the role and
the header and never the value; a plan that asks for the credential where the
fixture gives none is corrected, then refused, and a check run without one is
`unverified` before anything is sent. A criterion whose `proofNote` or
unplannable reason says a request would need a credential (a token, a
signed-in request), while the profile gives one, is asked once to plan the
http check that carries it; the second answer stands.

The plan asks for the second factor with two actions: `{"action":"totp",
"element":{...}}`, which types the code the harness generates from the seeded
secret at the moment the flow runs, and `{"action":"backupCode","element":{...}}`,
which types the seeded recovery value. No plan, and no model, ever carries the
secret or a code: the plan names an element, the harness does the math. A flow
that asks for a second factor the profile does not seed is `unverified` with
the gap named before anything runs.

A code typed against a window that ends before the app reads it is born stale:
the harness waits out a boundary that is about to cross, and a code that
straddles a window while the flow is moving is retried once in the window it
lands in (RFC 6238 §5.2). A factor type that fails is `unverified`, never a
failed criterion: the login did not complete, and the change under test is not
what refused it. A step after the factor was typed reports what it observed —
an assertion that fails once the factor was accepted is a product failure,
`failed`, with the capture still withheld, because page visibility alone is not
a rejection signal (#64). And because redaction cannot read pixels, every
screenshot of a flow whose page carries a code — generated, or read from mail —
is withheld, and the evidence says so. The same sweep follows the code: a
command that echoes a mail-borne link or code publishes it redacted, and a flow
failure whose reason quotes a value the flow put on the page publishes the
reason redacted.

### Containing a command (#224)

A named command is pull request code that runs on the runner with the
toolchain the image carries, the repository's checkout and the booted stack
on its loopback. What it reaches from there, the run contains the way it
contains a build (#223): a named command runs in a **cell** of its own,
through the same docker daemon, from the same image. The command container
has no network and no capability, and the checkout is copied into it,
read-only, whole: a command that runs from a subdirectory still reads the
repository's own files, so its cell holds the repository root and the
command runs from the working directory its check names. A named command may
declare the paths it may write (`commands.<name>.scratch`, each inside the
repository), and each is a writable tmpfs mounted over the copy at the same
repository-relative path. A write anywhere else fails against the read-only
copy, and the failure names itself in the command's output. No display is
asked for: a command opens no windows, and the images a command runs in ship
no Xvfb to start one with.

The cell's one way out is the same gate the build's cell uses, handed the
hosts the profile's stack declares: the booted app, answered on the port the
run published it alone and dialled as the compose service that publishes it,
on the port inside the stack the published port leads to; and every stub's
declared hosts, dialed as the compose service that provides them. Each host a
stub the profile gives ports for (`stubs.<name>.ports`) is answered on its
own loopback address at those ports, so the command reaches the stub on the
port it names, over any protocol, and the gate records the dial as the host
it is dialed by, on the protocol the dial is: a stub's declared port is
tcp, however the app's own port may share its number; a stub that names no
ports is reached as http or https
alone, read from the connection the way a browser dials it. The gate holds a
mapped host to those ports on its own account, asked on the mounted socket
or not: the shim's bindings are the shim's, and a port the stub does not
name is refused at the gate as it is at the shim. A stub's ports
may not be 80 or 443, the gate's own two: the gate answers every host by
those already, so a declaration of them names nothing the command could not
reach. On a target run, which boots no stack, a declared host is the
target's own, on whatever port it answers, carried like any port that is not
the gate's own two; a target on the machine's own loopback is refused, for
the gate reaches no loopback but its own. An
undeclared name resolves to nothing, and a connection to one is refused,
exactly as the build's cell refuses.

A contained command check writes `outbound.json` beside its stdout and
stderr, in the shape the build's evidence carries:

```json
{
  "command": "pnpm --filter web exec vitest run -t greeting",
  "containment": "cell",
  "declared": ["api.billing-vendor.example"],
  "reached": [{ "host": "api.billing-vendor.example", "port": 443, "protocol": "https", "declared": true, "count": 2 }]
}
```

A destination the profile does not declare makes the check `unverified` with
`refused: undeclared host: <host>:<port> (<protocol>); the profile does not
list it in the command's declared hosts`, and a refusal is never cached: the
cache key names the containment, so a result cached before commands were
contained is not replayed as one that was. The host is held to the cell
before anything boots: a profile whose named commands are contained requires
the docker daemon and the image, and a run on a host that lacks them is
`refused` by name before a base checkout or a compose boot, as a contained
build is.

A command opts out in as many words:

```yaml
commands:
  test:
    run: "pnpm exec vitest run"
    about: runs the suite
    egress: uncontained
```

The command then runs beside the run, with the network its step has, and its
evidence carries `"containment": "none"` and the reason nothing is listed. A
command cannot both opt out and declare scratch: the scratch promise is kept
by the cell, so one without the other is a contradiction, refused when the
profile loads.

**A command is contained by what it runs, not by how it is written (#286).**
A plan is a model's output, written with the pull request's diff in front of
it, so the form a check is written in must not be a way out of the cell.
The run decides where a command check runs from its program, the first word
of the command by name, whatever path it was written with:

| The check | Where it runs | Its `outbound.json` |
| --- | --- | --- |
| fills a declared command (its whole form) | in the cell, with that command's scratch paths; or, if that command opts out, with the step's network | `"containment": "cell"` and what it reached; or `"none"` and that the profile opts out |
| runs a program the profile declares a command for, in any other form or with any other arguments | in the cell, with no scratch path, unless every command the profile declares for that program opts out | `"cell"`; or `"none"`, saying every declaration of the program opts out |
| runs a program the profile declares nothing for (a standard tool), on a run that has a cell | in the cell, with no scratch path | `"cell"` |
| runs on a run that has no cell: the profile declares no command that runs contained | with the step's network | `"none"`, saying the profile declares no command that runs contained |

So `node -- check.mjs` and `node check.mjs` land in the same cell, as does
`/usr/bin/node check.mjs`, and a check of another form is never less
contained than the most contained declaration of its program. An opt-out is
the profile's own word for the form it is written on and for no other: beside
a contained declaration of the same program, every other form is contained.
A form no declaration matches gets no scratch path, since none was declared
for it, so a write it makes fails against the read-only copy and says so.

Every command check writes `outbound.json`, in every profile: a check that
ran outside a cell says so and why, where it used to say nothing.

**A profile that declares no contained command: its command checks run
uncontained, and say so (decided, #287).** A run has a cell only when its
profile declares at least one command that runs contained. On a run without
one, a command check (a standard tool: `node`, `python3`, `grep`, `test`)
runs with the network its step has, and its evidence records that it
ran uncontained: `outbound.json` carries `"containment": "none"` and the
reason. The owner decided on 2026-10-09 that this is allowed
([ADR-0008](./decisions/adr-0008-command-checks-without-a-cell.md)); it is
how the code has behaved since #286, and the decision changes none of it.
What the decision accepts, in CONSTITUTION.md's terms: such a check is pull
request code with the runner's network, so for such a profile command checks
do not meet the part of rule 7 that says the step "reaches nothing outside
the declared stubs". Rule 7 states that exception itself, with the suites
of #224 beside it (#297). The other part of rule 7 holds as it does everywhere:
the step holds no model key and no GitHub token, contained or not. The run
never calls such a check contained (rule 4: the evidence says what
happened). It is allowed because a cell needs a docker daemon, a Linux host
and the image, which a one-off `qare check` on a laptop and a profile that
never asked for containment do not have, and refusing every command check
there would change what qare requires of a host. Declaring one contained
command is what gives a profile's command checks a cell; no other profile
key does. Suites are the other case, below.

**Suites are not contained.** A suite may need the docker daemon (`docker
compose exec` inside a booted service), which a cell withholds, and a suite
that is both contained and able to start containers is a privilege handed
twice. The suite's evidence says in as many words that it ran uncontained, so
a reader knows its traffic is not recorded.

## The criteria ledger

A single pull request's acceptance criteria are the small case. The general
case is a repo whose criteria accumulate: hundreds of statements about how the
product behaves, written at different times by different people, some of them
now contradicting each other. QARE maintains that ledger.

The ledger is one schema behind a storage interface, with two backends. Sketch
of an entry, identical either way:

```yaml
- id: BIL-014
  text: A host paid more than the annual threshold gets a 1099 in January.
  proof: command
  status: active          # proposed | active | superseded | retired
  source: { issue: 2988, pr: 3011 }
  supersedes: [BIL-009]
  checks: [billing/spec/payout_tax_spec.rb:1099_threshold]
  last_verified: { sha: 9f3c1ab, run: 812, at: 2026-09-18, verdict: proven }
```

### Where the ledger lives

Both backends hold the same entries and are readable by the same commands, and
`qare ledger migrate` moves a ledger between them without losing history. A
migration carries the document whole, so ids and the hash-chained history
arrive exactly as they left; `--dry-run` reports what would move, and a
migration onto a backend that already holds a ledger is refused unless the run
passes `--force`. A source that holds no ledger is refused too, because a typo
in the flags would otherwise look like a migration of nothing, and the write
onto the destination is checked against the state the migration observed, so a
ledger that changes while the migration runs is never clobbered.

| Backend | Where | Good for |
| --- | --- | --- |
| `branch` (default) | an orphan `qa-ledger` branch in the same repo | keeping criteria out of the working tree while staying versioned, diffable and reviewable, with nothing to host |
| `files` | `.qa/criteria/*.yml` on the working branch | small repos and teams that want criteria in front of them next to the code |

A separate store only earns its keep if it stays legible, so transparency is a
requirement of the backend, not a feature on top:

- Every change records who made it, when, and why, and the records are chained,
  so editing, dropping or reordering any of them makes the ledger refuse to
  load: history is never rewritten. Deleting the last records is the one thing
  a chain cannot see from inside the document, so a rollback is checked
  against an external copy of the chain's head, such as the published history
  file.
- `qare ledger` reads either backend the same way.
- `qare ledger export` writes the whole ledger, entries and history, as plain
  files at any time, so nobody is locked in, and `qare ledger import` reads an
  export back through the same strict loader, records the import itself with
  who and why, and refuses an import that does not carry the target's own
  history forward, so an export loses nothing and history is never truncated.
- `qare ledger publish` writes the current state where the team already looks,
  as a plain markdown file that names the criteria that are unverified, stale,
  changed after the run that last verified them, or quarantined by an open
  question whose criterion is still held. Publishing is explicit, and the
  import that brings a ledger home refreshes the view it publishes.

Lifecycle:

- **Ingest.** QARE reads acceptance criteria from an issue or PR and proposes
  ledger entries. `qare ingest` turns what the sources state into a payload:
  criteria the ledger already carries are kept back as duplicates, wording no
  check can prove is kept back with a single comment on the source that stated
  it, and the rest is proposed with its source named. The payload is delivered
  by `qare-action ingest-deliver`, which opens the pull request a human applies
  and posts each comment at most once. Proposals arrive as a pull request,
  never as a silent edit.
- **Verify.** When each statement was last proven, and by what run, is
  recorded beside the ledger and not in it: a run on the default branch,
  when the repository asks for it (`main-lane-record-passes`), records what
  it proved on the `qa-assets` branch (#295, "Findings on main"). A
  repository that has not asked has no such record, and a pull request's
  run never writes one. The ledger's history can also carry a `verify`
  change, and a pass in it is read where one is there, but no pipeline job
  writes one: the ledger changes only through review.
- **Contradict.** A change can put a new criterion at odds with an old one, or
  make an old one fail on purpose. QARE separates the two: a criterion the diff
  intends to replace is proposed as `superseded` with the replacement linked; a
  criterion that fails without any intent to change it is a regression. The
  classification reads executed evidence first, so a rule the run failed and the
  replacement the run proved settle it without a word from the model, and the
  classifier comes second, proposing the pairing where the evidence cannot
  settle one. What the model proposes lands only as a proposal a review
  applies; nothing supersedes anything on its own.
- **Ask, rarely.** When evidence cannot settle whether a conflict is intended,
  QARE asks one question in one place, with its own recommendation attached.
  The resolution order is fixed: executed evidence settles first, the ledger's
  own recorded answers settle second, and a question is asked last. The
  question goes where the person who can answer it will see it: a conflict a
  pull request introduces is asked in that PR's evidence comment, which already
  notifies its author; a conflict in the criteria themselves is asked on the
  linked issue, mentioning its author, with the PR comment linking there; a
  conflict a sweep finds is asked on the finding's issue, mentioning the person
  the finding blames. Each question carries an id derived from the pair of
  criteria it is about, never from the run, and the id is written into the
  comment as a marker, so a question already asked is never asked again
  anywhere else. An answer is recorded in the ledger with who decided and why,
  and the next conflict over the same pair settles from that record without a
  word from the model. Only the affected criteria are held as `unverified`
  while a question is open; the rest of the run reports normally, and an
  unanswered question never blocks a whole pull request.
- **Retire.** Criteria for removed features are retired with a reason and stay
  in history.

Criteria can only be weakened, superseded or retired through a reviewed change,
and every run's evidence names any ledger change that landed with it. This is
the same defense as locking checks before code: without it, the cheapest way to
go green is to edit the requirement.

### A job handed in

The smallest possible input, and the one an orchestrator uses. Everything QARE
needs arrives in one file, and `qare run --job <path|->` runs it:

```yaml
id: card-4821                       # caller's own id, echoed back
repoPath: /work/repo                # a checkout the caller already has
baseRef: origin/main                # what "before" means
headRef: HEAD                       # what "after" means
profile: { path: .qa }              # a .qa/ profile directory, or { inline: ... }
evidenceDir: /work/evidence/card-4821
post: none                          # only none is understood for now
criteria:
  - id: card-4821-1
    text: A host paid over the threshold sees the 1099 notice on the payouts page.
    checks:
      - kind: flow
        name: the payouts page shows the 1099 notice
        actions:
          - { action: open, url: /payouts }
          - { action: assertText, text: "1099" }
  - id: card-4821-2
    text: bin/rails test test/payout_tax_test.rb passes.
    checks:
      - { kind: command, name: payout tax test, run: "bin/rails test test/payout_tax_test.rb" }
```

`qare run --job` runs the checks a job carries; it does not plan (#450). A
criterion with no `checks` runs nothing and comes back `unverified`, with the
reason "no checks were given for this criterion, so nothing ran", so a job of
plain-text criteria always ends `blocked`. Criteria an orchestrator holds as sentences are
planned first, and the plan is run:

```
qare plan --criteria criteria.json --diff change.diff --profile .qa --out plan.json
qare run --plan plan.json --id card-4821 --repo /work/repo --base origin/main --head HEAD --profile .qa --evidence /work/evidence/card-4821
```

`criteria.json` is the `[{ "id": ..., "text": ... }]` list; `qare run --plan`
builds the job from the plan with `post: none`. A command check in a job names
its command in `run`, as a job built from a plan does (`docs/schemas.md`).

Rules for this mode:

- Nothing is read from a ledger and nothing is written to one. Job criteria
  live and die with the job unless the caller asks for them to be recorded.
- Job criterion ids are the caller's, namespaced so they can never be confused
  with ledger ids or inherit another criterion's verification history.
- No GitHub is required. With `post: none` the result is `result.json` and an
  exit code; evidence is written to a directory the caller names.
- Every other rule still holds: the plan is fixed before execution, the harness
  runs the checks, code decides the verdict, missing stubs refuse the run.

### A criterion in a sentence

The smallest request of all is "check that this works". `qare check` takes the
criterion as a sentence and does the rest: it plans it through nare, runs it,
and judges it, with no issue, diff, job file or ledger.

```
qare check "searching Wikipedia for Ada Lovelace shows her article" --profile .qa
qare check "the home page loads" "the sign-in form rejects an empty password"
qare check --file criteria.txt          # one criterion per line; # comments
```

Each sentence becomes a criterion `check-<n>`, and each is reported on its own
line with its outcome, then `verdict <verdict>; evidence <dir>`. The planner is
told there is no diff and, for a target profile, where the app runs; the
verifier is told there is no diff too. A criterion the planner cannot plan is
`unverified` with the planner's reason, and a planner that cannot run at all
leaves every criterion `unverified`, naming why; nothing is dropped. A
criterion one of whose checks could not run is `unverified` saying so, even
when its other checks pass: half a proof is not a proof. A `visual` check here
captures the head only, because a sentence checked against the app as it runs
has no second side; the criterion is proven by the captures, and qare says on
stderr that nothing was compared (#143). What the verifier overturned is reported on stderr, as `qare judge`
reports it. Evidence goes to `--evidence`, or by default to a directory of its
own under `qare-evidence/` where qare runs, never into the repository
checked. The
evidence directory holds `plan.json`, the executed `result.json` and the
`judged-result.json`, and the exit code is `qare run`'s for the judged
verdict. `--runner none` judges from the evidence alone. `qare replay` re-runs
that judgment later from the same artifacts, with no model and nothing to
reach: the verdict is either byte-identical with the one the run judged, or
the difference is printed criterion by criterion. Nothing is written
to the ledger. The MCP server offers the same entry as its `check` tool, which
returns the judged result and the evidence directory.

### Working small and working large

The same engine serves both ends, and nothing in the pipeline assumes the whole
ledger, a pull request, or GitHub at all:

- **A job handed in.** A caller supplies the criteria itself, in a job file, and
  gets a verdict back. No ledger, no pull request, no issue. This is how an
  orchestrator asks for one specific QA check.
- **A few criteria.** Given one issue, QARE plans and checks only those
  criteria. No ledger is required to run at all.
- **A named subset.** An orchestrator hands QARE a set of criterion ids for one
  card and gets back a verdict for exactly those.
  `qare run --criteria BIL-014,BIL-021` (and the MCP `run_criteria` tool the
  same way) resolves each id against the ledger, all-or-nothing: an id the
  ledger does not carry, and one that is retired or superseded, are refused in
  one message naming every offender and its state, never skipped. What runs is
  what the ledger says verifies each criterion — the suites its checks name —
  and the result records exactly the named subset, never implying more.
- **The whole ledger.** For a diff, QARE selects the criteria the change could
  affect, plus a standing smoke set, within a time budget. What it did not run
  is reported as not selected, never as passed.
- **A sweep.** On a schedule, QARE works through the ledger to refresh staleness
  and catch drift that no pull request would have touched.
- **Any of the above, twice.** A run that names a cache directory
  (`qare run --cache <dir>`) skips unchanged work. A criterion whose checks as
  authored, plan, profile, and base and head revisions are all unchanged
  replays the result the earlier run published, evidence files included,
  instead of re-running the checks; its result row carries a cached marker,
  and the evidence directory carries a cache summary naming every criterion
  the cache served. Any input that moves (a changed check, a changed profile,
  a different revision) changes the key, so that criterion runs for real. A
  cache entry that cannot be read back is a miss, never a claim: the cache can
  cost a re-run, but it cannot invent a result. The boot is not cached, only
  the criteria are, so a cached run still pays for the app it brings up.
- **Any of the above, against a flake.** A run that says how many times a
  failing check repeats (`qare run --flake-attempts <n>`) judges the check
  from its attempts together: a check that fails every attempt is a failure,
  and a check that passes its first attempt is proven and never repeated. A
  check that fails and then passes is unstable, so it did not decide, and
  the run quarantines it, into the store the caller names
  (`qare run --quarantine <dir>`), with the reason and the date: the
  criterion it belongs to reports unverified, never proven, because
  quarantining can never turn a criterion green. The next run reads the
  same store, so a quarantined check is skipped entirely, its criterion
  still reports unverified naming the record, and `qare ledger status`
  prints the quarantine: which checks are held, why, and since when. A
  store that cannot be read is a miss, never a claim: the checks run for
  real, and nothing is quarantined or written over it.

Selection, caching, sharding and budgets are what make the large case possible;
they never change what a verdict means.

### Selection

Selection reads the ledger's own mapping: an entry names the checks it is
verified by, and each check reference names what the check touches. A reference
is either `suite:<name>`, the screens a suite's checks drive, or a
repository-relative path with an optional `:fragment` after it, the code the
check exercises; the fragment, a line or a test name, is stripped for
matching.

`qare select [--ledger <dir>] (--diff <path> | --paths a,b) [--budget <ms>] [--smoke <suite>] [--out <file>]`
turns a diff into a selection, runs no check and no model, and writes the same
report as JSON to `--out`:

- Criteria whose checks cover a touched path are selected, matched at a path
  segment boundary in either direction, so a change to a directory selects a
  check named under it, and a change to a file selects a check named for the
  directory around it.
- A criterion whose checks name the standing smoke suite (`suite:smoke` by
  default, `--smoke` to rename it) runs on every selection, whatever the diff
  touches.
- A criterion the ledger maps to nothing a diff can be matched against runs
  too: a check that names only suites, or an entry with no checks at all, is
  one nobody can prove unaffected. When the mapping is unavailable, the
  selection falls back to the smoke set plus everything unmapped, so it errs
  toward checking more, never less.
- Selection respects a time budget (`--budget`, a whole number of
  milliseconds): the smoke set stands first and is never cut by it, the
  criteria the diff points at fill what remains, and whatever does not fit is
  reported as not selected because of the budget.

What was not selected is reported with the reason, and only that: a criterion
that was not selected appears as not run, never as passed, and one that is
superseded or retired is reported as such rather than run.

### Sharding

A run shards its criteria across workers (`qare run --workers <n>`, a whole
number of criteria at least one, one by default), and sharding changes only
how long the run takes, never what a verdict means (#48). The criteria that
share no state with their neighbours are dealt round-robin over the workers
in plan order and run side by side against the one booted app, which boots
once for the whole run and is reused by every criterion that can reuse it.
The rest stay sequential, in the plan order the job gave them, one after
another.

What may be in flight at the same time is exactly this (#278), and there is
no setting that widens it:

- With one worker, which is the default: nothing. The run executes one
  criterion at a time, in plan order, whichever lane each criterion belongs
  to. The lanes decide how a criterion runs (its own artefact ledger, the
  run's ledger, an app of its own), never that two run at once.
- With more than one worker: the shared criteria run beside each other
  across the workers, which is what asking for more workers means, and a
  profile whose criteria cannot share the app must say so (below). The
  sequential criteria still run one at a time, in plan order between
  themselves. A sequential criterion with an app of its own may run while
  the workers do, because nothing it touches is theirs. A sequential
  criterion on the shared app runs only once the workers have drained: it is
  never in flight beside a shared criterion on the app they share. That is
  a criterion that hands mail on, and also an isolated criterion of a
  profile that boots no app (a target, or a client build), which has no app
  of its own to be given and runs on the shared one.

Either way the results come back in plan order, and a mail hand-off between
criteria sees plan order.

Two criteria are sequential whether or not the author says anything. A
criterion that publishes, consumes or reads mail — one that carries a mail
check, or references an artefact a mail check published as
`{{mail.<name>.link}}` or `{{mail.<name>.code}}` — keeps plan order, because
a run that reordered those hand-offs could return different verdicts than a
serial run does. And a criterion that mutates shared state of the app runs
against an app instance of its own instead of the shared one: its own compose
project, its own host port, its own volumes, torn down with the criterion,
recorded in evidence as `isolation-<criterion id>.json` beside the run's own
isolation record.

Mutating shared state is declared, in one of two ways: a criterion carries
`isolated: true`, or a profile suite does, and every criterion the ledger
verifies by that suite runs on its own app. A run against a target has no
app to boot, so there an isolated declaration cannot conjure one: the
criterion is checked against the declared target like its neighbours are.
Whatever a criterion leaves behind stays invisible to the criteria that run
beside it; anything else a check depends on must be declared one of those
two ways, or the author is depending on serial order the sharding does not
promise.

Results come back in plan order whatever the workers did, so a sharded run's
result reads exactly as a serial run's does, and a one-worker run is the
serial run.

### Sweeps

A sweep is a scheduled run over the whole ledger (`qare sweep --ledger
<dir>`, on a schedule with no pull request anywhere in the picture, #49). It
classifies every active or proposed criterion into one of five buckets and
keeps the standing status report — one GitHub issue, found by its hidden
marker and updated in place, never opened twice — current with that
picture: proven (verified within its area's staleness threshold), stale
(nothing has verified it within the threshold, or it changed after its last
verification), unverified (admitted but never proven), quarantined (held for
an open conflict question) and refused (the last run refused it).

A criterion is verified by a `verify` change in the ledger's history, or by
a pass the main lane recorded (#295) that still stands for the entry as the
ledger words and checks it now (#361). The scheduled job places that record
from the `qa-assets` branch beside the ledger, as `passes/main.json`, before
it classifies; when the pass was recorded is when it was verified, and where
both are there the later counts. A `proposed` criterion stays unverified
whatever is recorded: a pass proves a run, it does not admit a criterion. A
record that cannot be read is a sweep finding, never read as no pass.

Staleness thresholds are per area, in a strict `sweep.json` beside the
ledger: an area names its `staleAfter` as a duration (`30d`, `2w`, `1y`), a
criterion's area comes from the suite or repository-relative path its
verification names, and the strictest threshold among the areas a criterion
touches wins. A criterion with no configured area uses the default
threshold; a repository with no `sweep.json` at all uses the built-in
default, so a sweep works before anyone writes configuration.

A sweep failure is reported as a finding, not as a broken build: a scheduled
sweep has no pull request to turn red, so a ledger or configuration it
cannot read is filed as a sweep finding, one issue per
problem, fingerprinted so the next sweep updates it in place instead of
duplicating it, mentioning the person whose change last touched the ledger.
The ledger, not the report, is the store: the standing report is written for
someone with no QARE installed, exactly as the published view is.

### The fleet report

`qare-action fleet-report` shows every repository qare runs in on one page
(#151). It is built from what each repository already publishes, read through
GitHub's API: the ledger on its branch, the run records on `qa-assets`, and
the open issues qare filed. A run reads, renders and publishes; there is no
server and nothing is kept between runs. The repositories are listed
explicitly in a config file. It writes only to the repository it runs in: a
page committed to a branch, and one summary issue that is rewritten only
when what needs attention changes. A part of a repository that could not be
read is reported as unread and as needing attention, never as healthy, and
text quoted from another repository is written as code so it neither
mentions nor links. See "Fleet report" in [pipeline.md](./pipeline.md).

### Findings on main

A run against `main` (a sweep, or a check of a deployment) has no pull
request to comment on, so what it finds becomes GitHub issues (#154), the way
a missing stub does (#31): one issue per problem, found again by a hidden
marker, never a pile of duplicates. `qare-action main-findings` reads the
judged result of such a run, the ledger and the profile, and files.

The run that produces that judged result is the pipeline's main lane (#294),
which a caller turns on with the input `main-lane`. On a push to the default
branch, on a schedule or on a manual run, and for the default branch alone,
it does what the pull request lane does with the pull request taken out:

- **main_collect** reads the ledger at the revision and writes the plan from
  the checks the ledger records: every `active` criterion, checked by the
  suites its `checks` name (`qare ledger plan`). No model plans on main. The
  ledger already says what proves each criterion, so re-planning would only
  let two runs of the same revision check different things. A criterion whose
  checks name no suite is reported unverified with that reason; it is not
  guessed at, it files nothing, and it is never read as an environment that
  is down. `proposed` criteria are not run.
- **main_execute** boots the app and runs the plan, and holds no secret
  (rule 7). It is the only job of the lane that runs the repository's code.
- **main_judge** asks the verifier about the evidence of each proven
  criterion, told that no change is under review (`qare judge --no-diff`), in
  the job that holds only the model key, and uploads the judged result.
- **main_publish** mints a fresh GitHub identity before downloading artifacts
  or running containers, then calls `main-findings` with that judged result.
  No job holds both the model key and the App private key.

The lane is off by default, and on it is a dry run by default: unless the
caller passes `main-lane-dry-run` as the exact word `false`, the step reads,
prints the title, the labels and the body of each issue it would open, and
whom it would mention, and writes nothing. The lane reads the ledger and
never writes it (rule 5): a run on main changes no criterion.

**Where a pass is recorded (#295,
[ADR-0009](./decisions/adr-0009-passes-on-main-beside-the-ledger.md)).** That
a criterion passed on a revision is a fact about a run, not a change to a
criterion, so it is recorded beside the ledger and never in it: one file,
`passes/main.json`, on the orphan `qa-assets` branch where a run's metrics
and screenshots already go. A caller turns it on with
`main-lane-record-passes`. The step that writes it is main_publish's filing
step: it holds the GitHub identity, runs no repository code, and decides
what a pass is in code, from the judged result and the ledger. main_execute
holds no token and cannot write it (rule 7), no model output can add a pass
(the verifier can only take one away, rule 3), and a pull request never
reaches the lane. For each `active` criterion the run proved, the record
keeps the revision, when it was committed, the run, and a digest of the
ledger entry that was proven; a criterion whose text, proof or checks have
changed since has no pass until a run proves it again. A criterion that
failed keeps the pass it had. A dry run records nothing and says what it
would record. A record that cannot be read stops the filing step by name
before anything is filed (rule 6). Without a recorded pass a failure is a
`qa-failure` for the fallback, never a regression. See "Findings on main" in
[pipeline.md](./pipeline.md).

What is a finding, of which kind, and who it names is decided in code from
the executed result and the ledger. No model has a say in any of it.

- **One issue per problem.** A failed criterion has a fingerprint: its id
  plus a failure signature, the checks that produced the evidence and how the
  criterion failed (its checks, or the verifier overturning them). An open
  issue with that fingerprint gets a comment carrying the new run and its
  evidence; a new issue is opened only for a new fingerprint. An issue is
  qare's own only when the identity qare posts as opened it: a marker anyone
  else wrote finds nothing.
- **What it says.** The criterion's text, the outcome, the verdict, the
  evidence and the run. Text from the run, the ledger and the repository sits
  in code spans, where nothing renders and nothing mentions, and is redacted
  (#52) before it is written. A screenshot is linked only when it was pushed
  to `qa-assets`; every other file is named.
- **Blame.** The record of passes on the default branch (or, where a
  ledger carries one, its own `verify` history) says when each criterion
  last passed and on which revision, so the
  issue lists the commits on the checked revision since then and the pull
  requests that brought them, and mentions each one's author. When the range
  holds several, the issue says which one the evidence points at most: the
  one that changed the most files the criterion's checks cover. When the
  files cannot tell them apart, it says that instead. A pull request a bot
  opened names the person who merged it, else one who approved it, because a
  bot cannot act on a notification; the profile's `findings.bots` lists the
  logins GitHub does not itself mark as bots. At most ten people are
  mentioned on one issue, and one run opens at most ten new issues: the
  rest are left for the next run, and the step says which.
- **Nobody to blame.** When the ledger has no record of a pass, or nothing
  but direct pushes or bots is in the range, the issue mentions the profile's
  `findings.fallback` and says why no author is named. The fallback is a
  list of people and teams in any mix, and every one of them is mentioned
  (#298); one name written alone is a list of one. Each entry is a GitHub
  login or `org/team`, and the profile is refused when it loads, naming the
  entry, for an entry that is neither, a list that names nobody, the same
  handle twice, or more than ten names. These handles are the only text a
  profile contributes that is written as a mention, and each is checked
  again where it is written. With no fallback the issue mentions nobody and
  says how to name one.
- **Notified once.** Mentions are written on the new issue and nowhere else.
  The comment a later run leaves mentions nobody, so a failure that recurs
  does not notify again. Notification is GitHub's own, web and email.
- **Closing the loop.** When a later run proves the criterion, qare comments
  with that run and closes the issue, and retires its marker: the same
  problem coming back later opens a new issue with a new range. An issue
  that is closed and still carries its marker was closed by a person; while
  the criterion still fails it is reopened, with the evidence.
- **Kinds are kept apart.** A failure of a criterion that passed before is a
  `qa-regression` issue. A run in which no check executed because nothing
  could boot or be reached is one `qa-environment` issue for the whole run,
  for the fallback, closed when a run executes a check again; while it is
  down, nothing is reported as failing or recovered. A criterion held by a
  quarantined check files nothing: a flake goes to quarantine and the
  standing report. A failure no earlier revision is shown to have passed is
  a `qa-failure` issue, never called a regression: one nothing shows ever
  passed, and one that fails on the very revision it passed on, where
  nothing landed in between to blame (the issue says which). When a later
  run shows such a criterion regressed, its `qa-failure` issue becomes a
  regression (#304): one comment names the last pass, the changes since and
  their authors, then the label moves to `qa-regression` and the title
  follows.
- **Hand-off.** The `qa-regression` label is the signal an orchestrator
  picks an issue up by. qare itself never fixes and never merges.

Only main_publish files: the step holds the GitHub identity and runs
nothing from the repository (rule 7). The step that runs code holds no
token, so it cannot.

## GitHub identity

QARE posts comments, checks and pull requests, so it needs an identity. Both
are supported and the choice is per install:

| Option | Notes |
| --- | --- |
| GitHub App (preferred for an org) | its own actor, per-repo installation, scoped permissions, and a far higher rate limit |
| Personal access token | one file, nothing to host; work appears as that user, and the limit is shared with everything else that user runs |

Two constraints hold either way. A pull request opened with the default
Actions token does not trigger workflows, so criteria proposals would arrive
with no checks; QARE opens them with the App or the token instead. And the
identity only ever exists in the steps that write to GitHub, in the judge,
report and requeue jobs: never in the step that executes pull request code,
and never beside the planner.

The choice is made by the credentials an install configures, never by code.
The posting code is written against one interface with an implementation for
each: an App's id and private key make qare post as the App, a personal access
token makes it post as that user, and with neither it posts as the workflow
run, which serves for verdicts and comments and is refused for a proposal. The
App wins when both are configured, and half an App stops the step by name. The
reusable pipeline takes all of it as secrets passed by name and hands it to
the steps that write to GitHub and to no other. GitHub lets only an App write
a check run, so under a personal access token that one write stays with the
workflow run's own token and does not carry the user's name. Whether an
identity may open a proposal is decided by what the credential is, not by the
name it was handed over under: the workflow run's token is refused under any
name. The permissions each option needs are listed in
[the pipeline guide](./pipeline.md#github-identity).

## Clients

A flow says what a person does: open this, type that, expect to see the other.
Which software performs those actions is a driver's business. Actions are named
for intent rather than for a library, a driver declares which actions and which
evidence kinds it supports, and a plan asking for something its target cannot do
is rejected before anything boots rather than failing halfway through.

The vocabulary is fixed and small: `open` a URL, `type` a value, `click` an
element, `choose` an option by its accessible name, `waitFor` an element to
become visible, `assertText` that a text is visible, `assertElement` that an
element is visible, `assertUrl` that the page is at a path, `assertOrder` that
named items sit in a given order or at given places (#498), `assertAbsent`
that a text is not on the page (#503), and `capture` a
screenshot as evidence; the two second factor actions (`totp`, `backupCode`)
and `password`, which types the login role's password from its fixture (#488),
complete it. A driver declares the actions
and the evidence kinds it supports, the planner is only offered what the driver
declares, and a plan naming anything else is refused naming the action and the
driver, at load time and again before a run boots. The judge reads the same
driver-independent results either way, so swapping the browser for another
driver that declares the same actions changes nothing in a plan.

For an automatic update, plan the final assertion directly after the
triggering action. The browser logs the first miss of a text or element
assertion and whether the result appeared during polling without another
driver action (#587). It never clicks or refreshes to get that result.
For simple tables, the assertion JSON includes matching rows and column
headings. A `whileWaiting` row comes from an optional accessibility snapshot
that completed during the wait. It requires the same table path, identical
headers and a unique first cell on both reads. Missing or ambiguous
observations supply no earlier state. Both reads use the same redaction
as the rest of the assertion evidence.

An assertion decides from what the page settles to, not from one read of it
(#236). The browser and Electron drivers wait up to five seconds for the text
or the element to become visible before the assertion fails, so a page that is
still rendering is not a page without the element. A reference matches a name
as part of a longer one, so several elements may answer it, and a page may
carry a text twice with one copy folded away: an assertion holds when any
match is visible. When the driver
cannot read the page at all, the check is unverified with the driver's own
words, never failed. A criterion that a check failed names what failed in its
reason, for every kind of check that gives one: a failed flow names the
assertion.

`assertText` holds only when a visible text contains the planned text with
its letter case as written (#536). The match may still be part of a longer
text and white space is still normalized, so `"Ready"` holds on a cell that
reads "Ready" and on "Ready to download", but not on a page whose only match is
"when it is ready.": a status word is very often an ordinary lowercase word
elsewhere on the same page, and a match that folded the case let the step
hold while the row it named still said "Queued". The case is the page's own
text, the one its accessibility snapshot names, not how a style shows it. The
browser and Electron drivers apply the same rule. When the only visible match
differs from the planned text in letter case alone, the failure's reason says
so and quotes the words the page shows and the text around them, through the
same redaction as the rest of the reason, and the action log records it.

The other matches stay with case aside, each for a reason. An element
reference (`click`, `type`, `choose`, `waitFor`, `assertElement`) matches its
accessible name in part and with case aside, as the driver's role query does:
the role narrows it to one kind of control, and a control's label is what the
planner read from the snapshot. A snapshot path step matches its name exactly.
An `assertOrder` name matches an item as a reference does, and an item it names
exactly wins over items it is only part of.
An `assertAbsent` matches with case aside on purpose: an absence asserted that
way is the stricter reading, since the text in any letter case fails it.

`assertUrl` proves where a step lands (#430), which text the app shows on
every page, a greeting or a menu, never can. It names a `path`, and may name
`query` parameters beside it: `{"action": "assertUrl", "path": "/dashboard",
"query": {"tab": "billing"}}`. The driver only reports the URL the page is at;
the harness compares it, in code. Both paths are parsed as URLs, so an encoded
path matches its plain spelling, and one trailing slash is the same landing.
Each query parameter named must be there with its value, and others may be
there too. A redirect is waited out: the URL is read again until it matches or
five seconds pass, and a failed assertion names the path the page was at and
the URL it read, which the action log also records for one that held. A
driver that cannot report its URL leaves the check unverified. On a target,
the asserted path resolves below the target's URL the way an `open` path
does, and run values fill into the path and query values as into any other
flow string. The browser driver declares `assertUrl`. The Electron driver
does not: a window's URL is a file or application URL whose path is not the
path `open` takes, so a plan naming `assertUrl` against it is refused at load,
naming the driver.

`assertOrder` proves where items sit (#498), which an assertion per item never
can: each one holds in any order, so a list whose order regressed passes them
all. It names the `role` of the items and their `names` in the order the page
must show them: `{"action": "assertOrder", "role": "row", "names": ["Renew the
team's domain", "Write the release notes"], "position": 1}`. Without
`position` the names must appear in that order, other items allowed between
them; with it the first name must be that item, counted from one, and each
next name the item after it, so a criterion that names "the first row" holds
the list to its start and not only to the two items' relative order. `within`
names a container by role and accessible name, and the items are counted in
it rather than on the whole page. A position with no `within` (#518) is
counted in the innermost list, table, row group or landmark (such as `main`
or `navigation`) that holds every item the names match, so a table's first
link is link 1 there and not link 11 behind the header's and the filters'
links; the reason and the saved `assert-<n>.json` (`countedIn`) name the
container. With no such container, or a name no item or two items answer, it
is counted on the whole page as before. Without a position, the order is
judged on the whole page. The driver only reports its accessibility
snapshot; the harness reads the order from it, in code. The items are the
nodes of the role in the container in document order, an item's own items (a
nested list's) not counted, and a row that holds column headers is a table's
header, not one of its rows. A name matches an item as a driver reference
does, in part and with case and spacing aside, against the item's accessible
name, or the words inside it for an item with none, such as a list item; an
item the name matches exactly wins over items it is only part of. A name no
item answers, or a container that is not there, fails the assertion. A name
two items answer equally, or two containers, leaves the check unverified,
since the reference does not say which, and so does a driver with no snapshot
or a snapshot that cannot be read. A list still rendering or sorting is
waited out: the snapshot is read again until the order holds or five seconds
pass, and a failed assertion names the item that broke it and the item in its
place. The snapshot cut to the container is written to the evidence with the
order asked for and the order read, whatever the assertion came to. Run
values fill into the names. The browser and Electron drivers declare
`assertOrder`, both from their snapshots.

`assertAbsent` proves a text is gone (#503), which no assertion that something
is visible can: a criterion that says "Log out" replaces "Sign out" holds the
new text there and the old one absent. It names the `text`, and may name the
`role` of the nodes to look at: `{"action": "assertAbsent", "text": "Sign out",
"role": "button"}`. The driver only reports its accessibility snapshot; the
harness decides, in code, that no node of the page (of the role, when one is
named) holds the text in its accessible name, its inline text or its value, in
part and with case and spacing aside, as a reference matches a name. That is
stricter than `assertText`'s letter case as written, and meant to be: "sign
out" left on the page fails an assertion that "Sign out" is gone. A page
that has not rendered holds no text at all, so an `assertAbsent` must follow
an assertion that the page shows something (`assertText`, `assertElement`,
`assertOrder` or `waitFor`) with nothing that acts on the page between them,
and the plan is refused at load otherwise. A text still on the page is waited
out for five seconds, as an order is, and then fails the assertion, naming the
nodes that hold it; a driver with no snapshot, or a snapshot that cannot be
read, leaves the check unverified. The snapshot and the nodes found are
written to the evidence whatever the assertion came to. Run values fill into
the text. The browser and Electron drivers declare `assertAbsent`. An
assertion is never relabelled at the base (#504), this one included.

The browser is the first driver. A desktop shell, a phone and a native
application are the same vocabulary against a different tree, and every one of
those platforms exposes an accessibility tree, so element references stay
semantic on all of them: a role and an accessible name, never a coordinate and
never a label a model invented.

Every driver turns its client's accessibility tree into one normalised snapshot
(#82). A node carries its role from the W3C Core Accessibility API Mappings, its
accessible name, its value, the text it carries inline where it has no name
of its own to show it (a list item's words, #498), its states and its
children, plus a stable path
built from roles, names and landmark ancestry, never from a coordinate or a
generated id. The browser driver maps Playwright's ARIA snapshot onto this
schema. A flow check writes a snapshot to the evidence at every assertion,
trimmed to the subtree the assertion touched, and a control in that subtree
with no accessible name is recorded as a named accessibility finding rather
than a silent pass.

An element reference in a flow action may pin the snapshot path it was authored
against. When the action then misses, the check looks for one element with the
same role, the same accessible name and the same landmark ancestry, and
re-points the reference only when exactly that element is found; anything else
goes to review, named in the reason the check carries. An assertion is never
repaired: if the element an assertion names has moved, the check fails as
itself, because a repair that reached for a different element could otherwise
turn a regression into a pass. Every repair, applied or refused, is recorded
with the reference it came from, the reference it became and the identity
comparison that decided it, written to the run's evidence and named in the
comment the run leaves behind.

Two things do differ by client and belong in the profile rather than in a check.
Getting the application in front of the driver means starting a server for one
client, installing an artefact for another, and launching a binary for a third.
And some clients can only run in certain places, so a target declares what it
requires and a run refuses to start where that is unmet, naming what is missing.

### Evidence beyond the screenshot

A screenshot shows where a flow ended. What makes a failure diagnosable is
the record of how it got there (#78), so a flow check that did not pass
leaves three more things in its directory, on every driver that can produce
them:

| File | What it is | When |
| --- | --- | --- |
| `recording.png` | The screen recording of the flow: an animated PNG that plays once | The check failed, or was `unverified` at an action |
| `failure.log` | The platform's log for the window around the failure | The check did not pass, including a flow that outlived its timeout |
| `assert-<n>.json` | The accessibility tree at the assertion (#82), trimmed to what the assertion touched | Every assertion, passed or failed |

`console.log` holds the platform's whole log for the check, whatever its
outcome.

**The recording** is frames, not a video. A driver that can be recorded
answers one more seam, `frame`: a picture of the screen as it stands, taken
the way it takes a screenshot. The flow asks for one after every action and
one every 500 ms while an action is in flight, and qare puts them together
into an animated PNG, each frame shown for as long as it stood on the screen.
It is frames because of what a recording must never hold. A video is taken by
the platform, past every mask, and nothing can sweep it afterwards; a frame
is a screenshot, and carries the guarantees a screenshot carries. It also
stays an image: the evidence sweep vouches for it as it does for a
screenshot, it is pushed to `qa-assets` and linked from the comment like one,
and it needs no encoder and no new dependency.

A recording is kept free of credentials by three rules, all decided in code:

1. **Masks are applied.** Every frame is taken with the profile's
   `redact.masks` blacked out (#119).
2. **A typed secret is never rendered.** When a flow types a value the run's
   redaction would sweep from the action log (a `redact` value or pattern, a
   token shape, a value going into a field whose name says password, token or
   secret), the element it types into is concealed: blacked out in every
   frame, every screenshot and every audit screenshot from then on. It is
   concealed before the value is typed, and no capture is in flight when it
   lands. The action log names each concealed element. A driver says whether
   it can conceal; one that cannot (the MCP driver) is never said to have:
   its recording stops before the secret is typed, and every screenshot
   after it is withheld, named in the action log, as for a one-time code.
3. **A one-time code stops it.** The recording stops before a `totp` or
   `backupCode` is typed, as screenshots are withheld from then on (#64), and
   is not made at all when a mail-borne code is already on the page. The
   frames taken before that point are kept.

What these rules do not cover is what a screenshot does not cover either: a
secret the application itself puts somewhere on the screen that no mask
names. That is what `redact.masks` is for.

It is bounded. A recording is taken for every flow and kept only when the
check did not pass; a passing flow's frames are dropped, and its action log
says how many. A kept recording holds at most 120 distinct frames and 4 MiB
of frame data, and past either bound the oldest frames go, because the end of
the flow is where the failure is; a frame that alone is past the byte bound
goes too, and a recording left with no frame is not written. A screen that did not change is one frame
shown longer, a still is shown for at most 5 seconds, a frame gets 5 seconds
to be taken, and a frame of another size than the first (a viewport an audit
resized) is left out. The action log says how many frames the recording
holds, over how long, in how many bytes, and what was dropped. One capture
runs at a time: a frame, a screenshot and an accessibility audit never put
masks up or take them down under one another. A flow that outlived its
timeout is told to stop: it takes no more frames, starts no further action
and writes nothing more, so it keeps no recording and adds nothing to
evidence the run has already vouched for.

**The platform log** is what the client itself wrote while the flow ran:
the console messages and page errors of every page or window, each one
opening and closing, a renderer that crashed, and for a desktop build both
streams of its main process and how it exited. It is bounded to its last
5,000 lines of at most 8,192 characters. `failure.log` is the part of it a
reader of a failure wants first: the 30 seconds before the check stopped (at
most the 200 lines nearest it), a mark where it stopped, and what the
platform wrote from there until the application was gone (at most 100
lines), each line with its distance from that moment. Both files are swept
by the run's redaction, and of every code the flow generated or read.

A crash is reported as that line in the log. A crash dump is not collected: a
minidump is a memory image that can hold any secret the process held, and
nothing can sweep it, so it is never published.

| Driver | Recording | Platform log | Tree snapshot |
| --- | --- | --- | --- |
| Browser | Yes | Console, page errors, crashed and closed pages | Yes |
| Electron (Linux, in its cell or beside the run) | Yes, of the window the flow is in | The same per window, plus the main process's output and exit | Yes |
| MCP | No: it declares no `recording` | Its call log, `tool-calls.json` | When the host maps one |
| Android, iOS, native desktop (#73, #74, #85) | Not built. The seam is `frame`: a driver that can take a masked screenshot is recorded with no more work | Not built. The seam is the session's platform log: a device log (logcat, the simulator's log) is recorded into it under a label of its own, and `failure.log` follows | The normalised snapshot (#82) |

What is unexercised: no device log has been recorded into the platform log,
and a driver that can only record natively (a video file from the platform)
has no seam here, because nothing here can mask or sweep one. Both belong to
the issues that build those drivers.

### Requirements and placement

A run knows where it can execute before it starts, rather than discovering it
in a failure (#76). What a profile requires of the host is one table, held in
code (`placement.ts`), with two sources.

What the profile declares, in a top-level `requires` section that any profile
may carry:

```yaml
requires:
  os: macos              # linux, macos or windows
  virtualisation: true   # hardware virtualisation, which an emulator needs
  devices: [android]     # an attached device of each kind
```

And what its shape already implies:

| The profile | Requires of the host |
| --- | --- |
| boots a server (`app`), or names a `target` | nothing: the browser runs headless anywhere |
| launches a contained client build (the default) | a **cell**: a docker daemon on the machine that holds the image the run is in (#223) |
| launches an uncontained client build (`client.egress: uncontained`) | a **display**, or an Xvfb the driver can start one with (#72) |
| declares a named command that runs contained (the default, #224) | a **cell**: the same docker daemon and image |
| drives a device (#73, #74) | adds its row when the driver lands |

A profile is a file a pull request can edit, so `requires` takes only those
three keys and only values the run can hold a host to, and a section that
contradicts the profile is refused when it loads: a contained build is
launched in a cell, which is a Linux container, so it cannot require macOS or
Windows, and so is a named command that runs contained (#224).

The run holds the host to the table before anything is provisioned: before a
base checkout, a build command, an install, a compose boot or a health probe.
A host that is short ends the run `refused`, with every criterion
`unverified` and one reason that names everything missing at once:

```
refused: unmet requirement: a macos host (requires.os): this host is linux; hardware virtualisation (requires.virtualisation): /dev/kvm is not there, so this host offers no hardware virtualisation. Nothing was provisioned.
```

`refused`, not `blocked`: nothing was faulted and nothing was tried, so the
check run is neutral, as for a repository with no profile. In a run over
several apps, the app whose host is short is refused for that app alone and
the others still run.

How each requirement is detected:

- **Operating system**: the platform the run's process is on. In the
  pipeline that is the qare image, so it is Linux whatever the runner is.
- **Hardware virtualisation**: on Linux, a `/dev/kvm` the run's user can open
  for reading and writing. On any other host it is not detected, and a run
  that requires it is refused saying so.
- **Attached devices**: `android` is a device `adb devices` lists in the
  `device` state. An emulator is not an attached device: it is what
  `virtualisation` is for. `ios` is refused when the profile loads until its
  driver exists (#74).
- **Cell** and **display**: the probes the boot already had (#223, #72), now
  asked once, up front.

Claiming a device, giving a run its own, and resetting it are not part of
this (#77), and neither is preparing a macOS or Windows host (#90).

The evidence says where a verdict came from. Every `result.json`, each side's
included, records the kind of host that produced it under
`environment.host`: its operating system, its architecture, whether hardware
virtualisation is usable, and the runner it is (`github-hosted` or
`self-hosted`) when the run was placed on one. A profile that requires
anything has it recorded under `requirements`, met or not, and the comment
names both.

**Public repositories stay on hosted runners.** A run that finds itself on a
self-hosted runner for a public repository is refused the same way, before
anything runs (`refused: placement: ...`): a runner that outlives its job
keeps whatever a pull request left on it (rule 7). Self-hosted capacity is
opt in, with the pipeline's `self-hosted: allow` input. `qare run` decides
it, in code, from three facts the pipeline's execute job hands it: the
runner's kind as GitHub Actions names it, the repository's visibility, and
the opt in. A refusal there comes after the workflow's checkout, though, and
a checkout is already the pull request's files on the machine. So the
pipeline holds the same rule, in the same words, as the first step of
collect, plan and execute, before any checkout: there the job fails by name
and the report job says the run was not evaluated. A private repository is
asked nothing. See
[the pipeline guide](./pipeline.md#a-public-repository-stays-on-hosted-runners).

### Provisioning

Getting the application in front of its driver is one lifecycle whatever the
client is (#75), and each side of a comparison goes through it:

| Step | A server (`app`) | A build the run installs (`client.artefact`) |
| --- | --- | --- |
| Obtain | The compose recipe in the side's tree | The artefact the profile names for the side: the file the pipeline already put in the workspace, or, when it is not there, the output of the build command the profile declares |
| Install | `docker compose up`, under the run's own project | Unpacked into a directory of the run's own, outside the checkout and the evidence |
| Build | `docker compose build` of the service and what it depends on, before anything starts, within `app.boot.build.timeout` (#241) | The build command the profile declares, when the artefact is not already there |
| Health | An HTTP probe of `app.health.http`, within `app.health.timeout`, which starts once the images are built | The driver launches the build once and waits for its first window, within `client.health.timeout` |
| Teardown | `docker compose down`, by the pipeline when the run ends, so the stack's logs can still be read | Removed by the run when the side's checks are done, on a blocked provisioning, and on a cancelled run |
| Seed | `app.seed.command`, once the health probe passes (#240) | Nothing: a client profile has no seed |
| When a step fails | `blocked`, with what compose said attached | `blocked`, naming the artefact, with the provisioning log attached |

A server's images are built before its health deadline starts (#241).
`docker compose up` builds a missing image itself, so on a runner with no
layer cache a cold build used to be timed by `app.health.timeout`, and a boot
that would have come up was blocked as one that had not. The run now builds
first, as its own step: `docker compose build` under the run's project, every
service of the stack since every one starts (#510), bounded by `app.boot.build.timeout` (a duration,
`15m` when the profile names none). `app.health.timeout` then times the boot
alone, the `up` and the health probe, and can say what a boot needs rather
than what a build might. If Docker ends the build with a writer lock marked
unavailable, the run tries the same build once more with only the time left
on the original clock (#563). On failure the log keeps both attempts. The
summary skips long mount paths to show the lock itself. A build that still
exits non-zero, fails for another reason or outlives its bound is
`blocked`, naming the build (`compose build exited 1`, `compose build exceeded
its bound of 15m (app.boot.build.timeout)`) and never the health check, with
what the build wrote as `provision.log`; nothing was started, so nothing is
seeded and no check runs. Both sides build: the head, and the base when it
boots, each from its own tree's recipe. A compose file that builds nothing
has nothing to build, and the step is over at once.

A compose call that fails during boot, the build, the `up`, or the start of
the stack's resolver, stubs or relay, quotes what it said in the reason, not
only its exit code (#412): the last lines of its output, at most five of 240
characters each, with colour and pull and start progress dropped, after
`; its output ended:`. A pull that failed is otherwise one error line under a
hundred lines of progress. The whole output stays in `provision.log`.

A provisioning failure is never a failed criterion: nothing was checked, so
every criterion is `unverified` with the reason, and carries `provision.log`
as its evidence. The log is written into the side's evidence directory, swept
by the same redaction as every other file there, and for a build the run
installed it records each step: the artefact's size and SHA-256, the
installer's own output, what the build wrote while the health check launched
it, and the teardown.

A booted stack that does not come up (#407), because `compose up` exits, the
boot outlives its health deadline, the health check never passes, a step of
its containment blocks the boot, or its seed fails, is read before anything
takes it down. The run lists every service with `compose ps -a` and reads
each one's last 200 log lines with `compose logs --tail 200`, and writes each
log, redacted, to `<side>/services/<service>.log`. `result.json` carries
`boot.services` (`base.boot` for the base side): each service with its state,
exit code and health, the path of its log, and for each service that failed
its last 20 redacted lines. The comment names the service that stopped, its
exit code and those lines. When the stack was contained, the run's resolver
is read too, so `egress` lists the names the stack looked up before it
failed: a boot that died on a refused lookup says so. A failed boot is still
`blocked`; what it looked up decides nothing more.

A profile names an artefact in its `client` section:

```yaml
client:
  driver: electron
  args: [--no-sandbox]
  artefact:
    kind: archive                          # what the driver's installer takes: archive (a tar) or directory
    executable: my-app/my-app              # inside the installed artefact
    head: { path: qare-artefacts/head.tar }
    base: { path: qare-artefacts/base.tar }   # optional: gives the run its base side
    timeout: 10m                           # optional: the bound on a build or an install; 10m by default
  health: { timeout: 30s }                 # optional; 30s by default
flavour: web
```

Both paths are inside the repository the run checks, held to the rule
`client.executable` has: relative, never climbing out, and what they resolve
to must be inside the checkout, so a profile, which a pull request can edit,
never points the run at another file on the host. The execute step reaches
nothing outside the run and holds no token, so qare downloads nothing: a
prebuilt artefact is a file the project's own pipeline put in the workspace
(the reusable pipeline's `artefacts` input fetches one workflow artifact for
that, see docs/pipeline.md).

`base` is what gives a client a second side. With it the run installs the
base build and runs the plan against it, removes it, then does the same with
the head build, and the comparison is the one a booted profile gets (#147):
`base/` and `head/` evidence, what the base showed for each criterion, and
`regression` on a criterion the base build proved and the head build fails.
A base artefact that is already there is installed as it is: no checkout of
the base is made and nothing is rebuilt. Both paths are read from the head
profile, the one the run was configured with, as the base side's cost limits
are. qare records the hash of each file it installed and cannot tell which
revision a prebuilt file was built from: the pipeline that produced it
vouches for that. A profile's `base` section bounds a client's base side
with `criteria: all | none` and `budget`; `criteria: ledger` reads the ledger
of a base checkout, which a prebuilt base does not have, and is refused.

A base that cannot be provisioned never blocks the head. The base is reported
as not executed, naming the artefact, `base/provision.log` is kept and listed
as each criterion's base evidence, and every criterion is `not-compared`.
Only the head's provisioning can block the run.

`<side>.build` is a command that produces the side's artefact when it is not
there: `head: { path: dist/app.tar, build: node scripts/package.mjs }`. It is
spawned with no shell, split on whitespace like a declared command, in the
tree of its side (the head checkout, or a checkout of the base revision made
as for a booted profile), and it is told where to write in `QARE_ARTEFACT`.
It is pull request code: on a host it gets the minimal environment (#91). An
artefact that already exists is never rebuilt. qare knows nothing about how
to build anything; building in the pipeline is the project's own job.

The installer is the seam a platform plugs into: it is keyed by artefact
kind, puts the artefact where the driver can launch it, says what the driver
launches (a path for a desktop build, an application id on a device), and
says how to remove it. The Electron driver ships `archive` and `directory`.
The Android and iOS drivers (#73, #74) add their package kinds behind the
same seam; that path is exercised by a fake installer in the test suite and
by nothing real, so installing on a device or an emulator, and a health
check there, are not proven. A profile cannot name a kind no shipped driver
installs.

What provisioning does not do: it does not combine a booted stack with a
client build (`app` and `client` stay exclusive, so a desktop application
that needs its own backend booted is not covered), it does not run a client
profile inside a several-app run, and its cache key does not carry the
artefact's hash, so a pipeline that produces two different builds from one
revision should not cache.

### The Electron driver

The second driver, shipped (#72). A desktop shell is a browser in a window, so
the driver declares the browser's whole vocabulary, and a flow written for the
browser runs against a desktop build with nothing edited but the profile it
runs under. `examples/electron-app` holds that proof: one `plan.json`, a
profile that names a URL and a profile that names a build, and a CI job that
runs the plan against both.

A profile names the build in a `client` section, the third shape beside `app`
and `target`, and like a target profile it needs nothing else but `QA.md`:

```yaml
client:
  driver: electron
  executable: dist/linux-unpacked/my-app    # from the repository the run checks
  args: [--no-sandbox]                      # optional; passed to the build as written
  hosts: [api.example.com]                  # optional; the hosts the build may reach
flavour: web
```

The run boots nothing. Before any check runs it holds the build to being
there and the host to being able to show a window, and a run that fails either
is `blocked`, naming the path or the display, with no criterion marked
`failed`. This shape launches a build that is already unpacked in the
checkout, in place, for one side; a profile that declares `client.health`
has it launched once first and held to opening its first window. A build the
run installs, for one side or for both, is named with `client.artefact`
instead (see [Provisioning](#provisioning)); a profile names one or the
other. The build is the repository's own: `executable` is a path inside the repository the run
checks, an absolute path or one that climbs out is refused when the profile
loads, and a path that resolves through a link to somewhere outside the
checkout blocks the run, so a profile can never point the run at another
binary on the host.

Each flow check launches the build fresh, with a user data directory of its
own that is removed afterwards, so one check's state never explains
another's. The driver starts the executable itself and attaches to it over
the DevTools endpoint the build opens, through Playwright, so the locators,
the snapshot, the masked screenshots and the trace are the browser driver's
own. It owns `--remote-debugging-port` and `--user-data-dir`, and a profile
that passes either is refused. On a Linux host with no display the driver
starts a virtual one (Xvfb, which the `web` image ships) for the launch and
stops it afterwards, so a pipeline's execute step needs nothing added. The
build is pull request code, so it is launched inside a cell with no network of
its own ([Containing the build](#containing-the-build)), where the display and
the environment are the cell's. A profile that opts out of the cell launches
the build beside the run: on a host with the minimal environment a command
step gets there (PATH, HOME, and the display), never the host's own; inside
an image with the image's.

An application has windows where a browser flow has one page, and the
vocabulary names no window. An element reference is looked for in every open
window, newest first, and the window that shows it is the one the next
screenshot and snapshot are taken of. A flow written for one page runs
unchanged; one that opens a second window follows the application into it and
comes back when it closes. An action waits for its element as long as an
action is given, so a window that is still opening is waited for like an
element that is still rendering; an assertion asks every open window once,
and waits for nothing.

`open` takes a path inside the application. `/` is the page the application's
first window loaded, and any other path resolves beside it, the way a path on
a target resolves below its URL. A full URL is refused before the run boots:
a desktop shell has no address bar, and a window of the application is not
pointed at a page it never shipped.

Its evidence is the browser's (the action log, screenshots, the snapshot at
each assertion, the trace kept outside the published evidence) plus the
application's own console output, as `console.log` in each flow check's
directory: both streams of the main process by line from its first byte,
every window's console messages and page errors, and each window opening and
closing, in the order they happened. It is read once the application has
exited, so what it wrote on the way out is in it, and it is swept by the same
redaction as the action log. The build is pull request code, so its output is
bounded: the log keeps the last 5,000 lines and says how many it dropped, and
a line is cut at 8,192 characters and says so, whether or not it ever ends.
A window whose renderer died is a line in it too. A check that did not pass
also gets the recording of the window the flow was in and the log around the
failure ([Evidence beyond the screenshot](#evidence-beyond-the-screenshot)),
both taken through the cell's relayed endpoint like every other capture.

What the driver cannot do it declares, and a plan that asks for it is refused
when it loads and again before a run boots, naming the check and the driver:

| It cannot | Because | So |
| --- | --- | --- |
| Run a `visual` check | A capture is taken at named widths and themes, and a desktop window is sized by its window manager, not a viewport | The plan is refused; a client profile that names widths or themes is refused when it loads; the planner is not offered the kind |
| Run an `a11y` check | The audit resizes and re-themes the page the same way | The plan is refused; a client profile with an `a11y` section is refused when it loads |
| Open a full URL | A desktop shell has no address bar | The plan is refused naming the action |
| Compare with a base revision without a build of it | A build launched in place (`client.executable`), or a `client.artefact` with no `base`, is one build | The run has one side: the result carries `client: { driver, executable, comparison: "none" }` and the comment says so. A profile that names `client.artefact.base` has two (#75): `comparison: "base"`, with the artefact each side was installed from. A run over several apps refuses a client profile, which runs on its own |
| See what the build reaches from its windows | The main process reaches the network without a page seeing it | The whole process is contained instead, and its gate keeps the record ([Containing the build](#containing-the-build)) |
| Seed a second factor | A client profile has no `app.login` | A flow that types a `totp` or `backupCode` is `unverified` before it runs, naming the gap |
| Type the login role's password | A client profile has no `app.login` fixture | A flow that types a `password` is `unverified` before it runs, naming the gap |
| Drive a build that turns remote debugging off | The driver attaches over the endpoint `--remote-debugging-port` opens | The flow is `unverified`, naming it, with the application's output |
| Run where no window can be shown | It opens real windows | The run is `blocked`, naming the display |

It is proven on Linux. Nothing in the driver is Linux's alone, but macOS and
Windows hosts are their own issue (#90), and the cell a build is contained in
is a Linux container.

### Containing the build

The build a client profile launches is pull request code that qare starts and
cannot see into: its main process opens sockets no window ever shows. So the
run does not watch it, it contains it (#223,
[ADR-0006](./decisions/adr-0006-client-egress-cell.md)). Each launch gets a
**cell**: a container the runner's docker daemon starts from the image the
run is in, with no network but loopback (`--network none`), no capability,
no docker socket, and nothing of the machine's filesystem mounted: the
directory the build is in is copied into it, read-only.

The cell's one way out is a socket to a **gate**, a second container holding
`client.hosts`. Inside the cell a launcher answers DNS on loopback: it asks
the gate about each name, answers a declared one with loopback, and answers
any other with no such name, so no query leaves the cell. It listens there on
ports 80 and 443, reads the host each connection is for (the `Host` header,
or the server name in the TLS client hello) and has the gate connect it. TLS
is carried, never opened. A build needs no proxy setting and honours none:
there is no other route to take.

`client.hosts` reads the way `target.hosts` does: a name, or `*.` before a
name for one label below it. Nothing declared is nothing reachable.

Every launch of the build is contained: each flow check's, and the one the
health check makes before any check runs (#75). The cell holds a copy of the
directory the build is launched from, at the same path: the directory the
executable is in for a build launched in place, or the one the run installed
an artefact to. The copy is made over the daemon's API, so it does not have
to be a path the daemon can see, and it is a copy on purpose. A mount of the
live checkout would hand the build whatever another process leaves there
while it runs, a unix socket to a proxy outside the cell included, and
`--network none` does not close a socket on a filesystem. A copy carries no
socket and nothing made after it was taken. The rest of the repository is
not in the cell: a build that reads files outside its own directory does not
find them. Both sides of a comparison are contained alike, and each side's
flow checks carry their own `outbound.json`. A build command (`client.artefact.*.build`) is a
command, not the build: it runs with the step's network, as a command check
does on a run that has no command cell (#286).

| The build reaches for | Inside the cell | In the evidence |
| --- | --- | --- |
| A declared host, on port 80 or 443 | It answers | `outbound.json` lists the host, port, protocol and count, `declared: true` |
| A name the profile does not declare | It does not resolve | Listed with `declared: false`; the flow is `unverified` with `refused: undeclared host: <host>:<port> (<protocol>)` and the run is `refused`, as an undeclared host refuses a target run |
| A declared host on another port | The connection is refused | Not listed: nothing left the cell to be named |
| A bare address | No route | Not listed, for the same reason |

`outbound.json` is written into every flow check of a client run, after the
build has exited and whatever the flow's outcome, a timeout included:

```json
{
  "client": "dist/linux-unpacked/my-app",
  "containment": "cell",
  "declared": ["api.example.com"],
  "reached": [{ "host": "api.example.com", "port": 443, "protocol": "https", "declared": true, "count": 3 }]
}
```

It fails closed. Before any check runs, the run is held to being able to make
a cell: a docker daemon it can reach, and the image it runs in
(`QARE_IMAGE_REF`, which the pipeline's execute step sets). Without either
the run is `blocked`, naming what is missing, and the build is never launched
with the step's network instead. A gate whose record does not come back
leaves the flow `unverified`, never passed on an empty list.

A profile opts out in as many words:

```yaml
client:
  driver: electron
  executable: dist/linux-unpacked/my-app
  egress: uncontained
```

The build is then launched beside the run, with the network its step has.
The result carries `client.egress: "uncontained"`, the comment says the build
was not contained, and each flow check's `outbound.json` carries
`"containment": "none"` and the reason nothing is listed. A profile cannot
both opt out and declare hosts.

What the cell does not do:

- It contains the build, not the step. A suite and a compose service still
  run with the network the step has
  ([ADR-0005](./decisions/adr-0005-execute-docker-access.md)). A named
  command runs contained now (#224); a suite does not, because it may need
  the daemon a cell withholds.
- The profile is a file in the repository, so a pull request can add a host
  to it. The addition is in the diff and in `outbound.json`.
- A runtime's own background traffic becomes a host nobody declared.
  Electron's spellchecker downloads its dictionary from
  `redirector.gvt1.com` as soon as the application starts: an application
  gives the spellchecker no language, as the example does, or its profile
  declares the host.
- The build runs in the image rather than beside the run, from a read-only
  copy of its own directory. The docker daemon has to be on the machine the
  run is on.
- A flow check of a contained build is cached like any other, under a key
  that names the containment, and a refusal is never cached: every run asks
  its own gate.

`examples/electron-app` proves it in CI on a hosted runner, from the build's
main process, through Node and through Chromium's own network stack: a
declared host answers and is recorded, an undeclared name is refused by name,
a bare address has no route, a unix socket a process outside the cell
listens on in the build's own directory is not there to connect to, and the
opted-out profile says it was not contained. The provisioned profile's two installed builds run contained
too, their health checks included.

## Installing and running QARE

QARE runs the same way installed on a host or inside a container. Neither is
the real one and the other a convenience: the same command, the same profile
and the same evidence come out of both, and the evidence records which it was.

### Images

The image family is layered. The base image is the smallest thing that runs
QARE at all: the CLI, the ledger, the judge, command and mail checks, and a
pinned nare, with no client driver. Every other image is built from it and adds
one driver family, so nothing is installed twice and a project that needs
something unusual starts from the base and adds only that. Paths, the entry
point and the user are a stable contract, so a derived image keeps working
across QARE releases.

The shipped flavours are `core` (the base) and `web` (built from the core,
adding the browser engine, its browsers, a virtual display, and the one
library a desktop shell needs beside the browser's, so the Electron driver
runs in it too). A profile
names the flavour its checks need, and the run refuses a name the family does
not ship before anything boots: the family is the pipeline's, and a name
outside it can only be a misspelling or a wish the family has not grown yet.
Absent means the base is enough, which a profile of command and mail checks
is. The plan step holds the plan to the same fact (#258): for a profile whose
flows would run on the browser driver in a flavour that ships no browser, the
planner is offered suites, commands and mail only, and a plan holding an
action flow, a visual check or an a11y check is corrected once and then
refused, naming the flavour and `flavour: web` as the setting that changes
it. A profile that names a client or maps an MCP driver plans against that
driver, whatever its flavour.

Every image pins the versions it ships and stamps them where a run reads them
into its evidence, so a containerised run names the image ref and digest that
produced it, the flavour it ran as, and the qare, nare and driver versions
inside, rather than asking the registry. The base image holds a size budget
the pipeline enforces, because the budget is what keeps the base the smallest
thing that runs QARE; and no derived image reinstalls anything the base
already ships, which CI checks by comparing the bytes of the base's files
between a base image and a derived one.

The pipeline runs on the family: plan and judge run qare in the core image,
execute runs the flavour the profile targets, and a release publishes the
images for amd64 and arm64 to the registry. A pull of the image is what a run
of the pipeline is, so no job builds qare from source to plan, execute or
judge; and until a release publishes the images, those pulls fail naming
exactly that, because a quiet fallback to a source build is the failure mode
the family exists to remove.

### In a repository's pipeline

The pipeline is a reusable workflow, shipped (#145). A repository does not
copy it: it calls `ViviDynamics/qare/.github/workflows/pipeline.yml` at a
release tag from a workflow of about ten lines, and passes what is its own to
choose: the profile path, the model and its endpoint, the runners, and the
model key and the identity qare posts as, each by the name of the secret that
holds it. The triggers, the
concurrency group and the permission ceiling stay with the caller, because a
called workflow can hold no permission its calling job does not grant.
[docs/pipeline.md](pipeline.md) is the caller's guide.

A release tag is the pin. Each release's pipeline names that release as the
qare it runs (a called workflow cannot learn its own ref, so the release is
written into the file and stamped with the version), so the tag in `uses:`
moves the pipeline, the qare its token-only jobs build and the images its
other jobs pull together, and upgrading is that one line.

The secret boundaries are the ones the jobs have always had: the caller
passes its secrets by name and never inherits them into the pipeline, the
planner and the verifier steps are the only ones that see the model key, the
steps that write to GitHub are the only ones that see the identity, and the
job that runs pull request code holds nothing. No step or job is allowed to
fail without failing the run, and a missing model key stops the plan by name
rather than reading as a pass.

qare's own pull requests run through the same file: its QARE workflow is a
caller that names the file in its own tree, so a change to the pipeline is
checked by its own pull request, and pins the base commit where another
repository pins a release, so the qare a token-holding job runs is still a
revision the pull request cannot change.

### On a host

The host install is the same package the image ships: `@qare/cli` at a pinned
version, with the pinned nare installed beside it (the wheel from nare's
release, `python3 -m pip install --user`), and nothing else added by hand.
The pinned nare needs Python 3.12 or newer, the python the core image is built
on, so a host whose `python3` is older (a self-hosted CI runner, say) installs
a newer one first: on GitHub Actions, `actions/setup-python` with
`python-version: '3.12'` before the step that installs nare. Otherwise pip
refuses the wheel with "requires a different Python".
Drivers are added on demand, one per client family the profile's suites
actually target: `playwright-core` and `npx playwright install chromium` for a
suite that drives a browser, a container runtime only for a profile that boots
an app.

`qare doctor` names what the host has, what the profile needs, and how to
install what is missing. It checks node, the pinned nare, the docker daemon
for a profile that boots an app, and the chromium driver for a profile whose
suites drive a browser. While nare is missing it also checks that `python3` is
new enough to install it, so a too-old interpreter is named before pip refuses
the wheel; once nare is installed the interpreter is only reported, because
nare may run under its own. It reports the kind of host this is, and holds it
to the table a run refuses on ([Requirements and placement](#requirements-and-placement),
#76): the operating system, hardware virtualisation and attached devices a
profile declares in `requires`, a cell for a contained client build (#223),
and a display for one launched on the host itself (#72): a running one, or an
Xvfb the driver can start. A profile that installs an archive (`client.artefact`,
#75) requires `tar`, which unpacks it. The browser driver runs headless. Devices
a profile reaches through its registered MCP servers are not checked. A profile that is there but broken is a caller
mistake, named on the error stream.

A run on a host obeys the same rules a container run does, and the one rule
the image cannot enforce for itself the harness imposes: a command step (the
step that runs pull request code) runs with the minimal deterministic
environment (PATH, HOME and the entries the profile gives it), so a host's
tokens and other secrets never reach pull request code. Inside a container the
step keeps the inherit contract, because the image controls that environment.
Either way the result and its evidence are the same shape, and the result
records where the run executed: `environment.execution` is `native` or
`containerised`, with the qare version, the node version and the nare contract
it ran with, and `environment.host` is the kind of host it ran on (#76). A containerised run adds the image that produced it: the ref and
digest the runner that pulled the image passed, the flavour the image sets,
the driver versions it ships, and the pinned versions the image stamps (#88).

### Tools QARE did not ship

A host that installs QARE will have tools QARE has never heard of: an in-house
device rig, a proprietary simulator, a test data service. Rather than a plug-in
system per tool, QARE speaks one generic protocol to them: MCP. A profile
registers a host's MCP servers by saying how to start or reach each one
(`command` or `url` — start splits on whitespace and spawns with no shell, reach
speaks JSON-RPC over HTTP), which of each server's tools are allowed, and which
steps the server may run in:

- **For the planner to look through (`steps: [plan]`), shipped (#93).** The plan
  step starts the servers its profile registers, speaks the MCP handshake, and
  serves the allowed tools to the model session through nare's own MCP client
  (#399), the way the exploration channel (#87, #377) reaches it: each
  registered server is its own alias in the `--mcp-config` nare is handed, and
  `--tools` names only the allowed tools, as `server__tool`, so two servers'
  tools cannot collide and nothing the profile did not allow is offered. Only
  tool calls and their results cross, and every result is fenced as untrusted
  data. A plan-step server or tool whose name nare cannot carry is refused when
  the profile loads (ADR-0012). A server that cannot be started or reached is
  reported, never silently skipped; the calls the planner made, their
  arguments and their results are recorded with the run's evidence as
  `mcp-calls.jsonl`.
- **As a driver or a check, shipped (#94).** QARE's code calls the tools
  directly, with no model in between, by mapping its action vocabulary onto
  them. The rules do not change: references stay semantic, the harness records
  what the tool returned, and code decides the verdict. A tool that can only
  act on coordinates is not a driver.

A registered server declares which steps it may run in. A server that needs a
credential says so by name, and the profile refuses to place it in the execute
step — the step that runs pull request code — so the refusal is a profile
mistake named when the profile loads, not a leak found later.

### The MCP adapter

The generic protocol is Model Context Protocol (JSON-RPC 2.0, no model in the
loop). A profile registers host servers in an `mcp` list, one entry per server,
each saying how to reach it (`command` or `url`), which of its tools are
allowed, and which steps it may run in (#93). One entry at most may also carry
a `driver` mapping — the mapping is what makes that server a driver.

The `driver` mapping is the driver-capability declaration: it maps each flow
intent (`open`, `click`, `type`, `choose`, `waitFor`, `assertText`,
`assertElement`, `capture`, `snapshot`) onto a tool on that entry's allowlist
and binds every argument the intent carries. A plan that names an intent the
mapping does not bind is refused at plan time, before a job runs — the mapping,
not a string in the check, is what makes the server a driver, so a plan cannot
ask a driver for a step the host never mapped. The mapping is also checked
against the server's own tool schemas at connect time: a tool whose bound
argument is a number takes coordinates, not element references, and the
connect refuses it with that named ("only acts on coordinates"), so a
coordinate-only tool can never be a driver.

```yaml
mcp:
  - name: device rig
    url: http://127.0.0.1:9/mcp
    tools: [navigate, click_ref, page_text]
    steps: [execute]
    driver:
      open: { tool: navigate, args: { url: url } }
      click: { tool: click_ref, args: { ref: element } }
```

A plan can also name a `tool` check: one call to a tool on a registered
entry's allowlist, with arguments the plan substitutes, and an `assert` list
naming explicit matchers (`equals`, `contains`, `matches`, or a path into the
tool's structured result). A tool check with no assertions does not parse — a
free-text result is never judged by a model; code decides from the matchers the
plan names. Every call is evidence: the runner writes the tool name, the
substituted arguments, the redacted result and the assertion outcomes to the
check's `tool.json`, and a driven flow records each mapped call in the flow
directory's `tool-calls.json`, swept with the profile's redaction rules.

A run can prove a criterion through a sample MCP server this repository
ships for tests: a plain loopback server with element-reference tools,
proving the done-when with no model call and no outside network.

## Running against a deployed environment

Most runs use a stack QARE boots itself, where every dependency is a stub. A run
can instead point at a deployed environment such as staging, where the
dependencies are real. The checks are the same checks; only the profile's target
and its sources change.

Such a profile names a `target` in place of `app`, and it needs nothing else
but `QA.md`: no compose file, seed, login fixture file, stubs, or `fixtures/` and
`stubs/` directories. `visual` and `suites` stay optional.

```yaml
target:
  url: https://staging.example.com
  health: { http: /up, timeout: 30s }       # a path on the target, or a full URL
  hosts: ["*.cdn.example.com"]              # other hosts its checks may reach
```

The run boots nothing. It proves the target is up with the health check, which
must answer 200 (redirects are not followed, so name the page that answers),
and a target that never answers is `blocked`, naming the URL, with no criterion
marked `failed`. Command checks, the command of a suite a flow names, and a
flow's strings (a URL to open, a value to type, a text to assert) reach the
target through `{{run.target_url}}`. A flow's `open` action also takes a path
on the target (`/wiki/Ada_Lovelace`), which resolves below its URL, so a target
served under a sub-path keeps it; a health path resolves the same way, and a
path that climbs out of the target (`/../admin`) is refused. In a flow's
strings and a suite's command only `{{run.<name>}}` is a reference, beside
the placeholder a suite names as its `filter` (#376): other braces are the
page's or the command's own and pass through untouched. A
profile that boots its own stack does not mint `{{run.target_url}}`, so a
reference to it there fails closed at plan time.

Every host a flow's browser reaches, WebSockets included, is recorded in the
check's `outbound.json`, however the flow ended, a timeout included. A browser
backend that cannot report what it reached leaves the flow `unverified`. The target's own host is always allowed, and `target.hosts`
names the rest, with the same `*.` wildcards as a stub's hosts. A host that is
neither refuses the run, as a missing stub does in a booted run, except that no
stub issue is filed: a target has no stubs. A named command the profile
contains is held to the same list: its cell carries the target's own host and
every host `target.hosts` declares ([Containing a
command](#containing-a-command)). Suites are not intercepted: a suite drives
its own browser, which QARE cannot see. Only the traffic of the browser QARE
drives is recorded. A process the run starts is contained rather than watched;
that is done for the build a client profile launches ([Containing the
build](#containing-the-build)) and for command checks (#224).

There is only one side, so nothing runs at a base revision and no regression is
looked for. The result carries the target URL and `comparison: "none"`.
The PR comment says whether QARE checked the deployed revision.
`qare readiness` reports a target profile as ready: without a boot, a compose
file and stub coverage are not gaps. A client profile (#72) is the same there:
it launches a build, so it boots and stubs nothing.

The one part that differs in kind is anything QARE has to observe from outside
the app. Mail is the usual case: locally a sink in the stack catches it, and on a
deployed environment QARE reads a real mailbox instead. Credentials for those
sources exist only in this mode, never in the sandboxed step that executes pull
request code, and anything that cannot be reached is reported as `unverified`
with the reason named, never as a failed criterion.

### Signing in to a deployed target

To check a page behind sign-in, declare a disposable QA role under
`target.login`. A pool or preview template shares one role under
`targets.login`. The selected target supplies the origin and base path.
Check it in a single-profile job. A job over several apps cannot name a
deployed target in its report and refuses it before reading its fixtures.
[ADR-0015](decisions/adr-0015-deployed-credentials.md) covers these
synthetic accounts. Anyone able to run pull request code can read the
test data. Keep provider keys, production accounts and other secrets out.

```yaml
flavour: web
target:
  url: https://qa.example.test/shop
  health: { http: /up, timeout: 30s }
  login:
    role: editor
    identifier: qa-editor
    password: { ref: QARE_FIXTURE_PASSWORD }
    totp: { ref: QARE_FIXTURE_FACTOR }
    apiToken: { ref: QARE_FIXTURE_TOKEN }
```

Only `role` and at least one of `password`, `totp` or `apiToken` are
required. `identifier` is a public login name. Type it with `type`, then
use `password` and `totp` on the form controls. Each input must still be
on the selected target when QARE types it. The second factor takes a
base32 seed and accepts `digits`, `period` and `algorithm` beside `ref`
(defaults 6, 30 seconds and SHA1). With `totp` you can also declare
`backupCode: { ref: QARE_FIXTURE_BACKUP }` and use the `backupCode` action.
An HTTP check with `"credential": "login"` sends the token as a bearer
token, or as the value of the optional `apiHeader`. It follows no redirect.

References take the prefix `QARE_FIXTURE_`, an uppercase letter and up to
95 further uppercase letters, digits or underscores. Values belong only
in [execute inputs](pipeline.md#signing-in-on-a-target). If you specify
`step` on a reference, login action or check, only `execute` is allowed.
A different step is named and refused at validation. An unset or unusable
reference leaves the criteria that need it `unverified` and names the
reference. Independent checks can still prove their criteria.

QARE sweeps the resolved values and generated codes from evidence, skips
raw traces for login flows and withholds captures that could show a code.
A signed-in check should assert the outcome a user cares about, such as
the [saved draft in this example](../examples/target-login/plan.json).

### Checking the deployment

A healthy site may still be serving yesterday's build. Give QARE a way
to read the deployed revision before it tests the feature.

```yaml
target:
  url: https://blue.example.test/shop
  health: { http: /up, timeout: 30s }
  revision: { path: /version, field: commit }
  dataset: { path: /version, header: X-Seed }
```

After `GET /shop/up` succeeds, QARE reads `GET /shop/version` once per
attempt. For example, the app can return `{"commit":"b12c4f3"}` with an
`X-Seed: shop-v3` header. Set `headRef` to the exact identifier the app
reports. The pipeline supplies the full commit SHA, so the endpoint
must also report the full SHA there. Set `expectedDataset: shop-v3` in
a single-profile job, pass `--expected-dataset shop-v3` to `qare run` or
`qare check`, or use the [workflow input](pipeline.md#choosing-a-target-for-one-run)
`expected-dataset`. A flag and job must agree. Without an expectation
QARE records the reported dataset and accepts any valid value.

Each marker is optional. Use a path starting with one slash and either
a top-level JSON `field` or a case-insensitive response `header`.
A `targets` set declares them alongside its shared `health`. Use public
identifiers of up to 256 characters with no surrounding whitespace
or control characters. A marker request stays under the target URL,
requires HTTP 200 and follows no redirects. The JSON body must fit in
64 KiB. Only the requested values go into the evidence.

QARE waits up to the health timeout after health succeeds. Every declared
marker must be readable and every expectation must match in one attempt.
Until then no criterion runs. An unreadable marker, a persistent mismatch
or an expected dataset with no source blocks verification. The criteria
remain unverified. Runs with markers bypass the check cache because a
deployment can be reseeded without a code change.

With no revision source QARE keeps the usual health check and reports
that the revision was not checked. A one-off `qare check` also has no
expected commit. It records a declared revision without comparing it.
The [result and comment](schemas.md#deployment-markers) describe what
the site reported before checks began. Reserve the target through the
end of the run to prevent another rollout during the checks.

### Choosing a target for one run

A single-profile job can use `targets` in place of `target` (#609).
The profile defines the destinations. The caller supplies a name.

#### A shared pool

An orchestrator claims a slot from the shared pool and waits for its
deployment. If it claims `blue`, it passes `--target-name blue` to
`qare run` to check `https://blue.example.test`. The orchestrator releases
the slot during cleanup, even if the check fails.

```yaml
targets:
  health: { http: /up, timeout: 5s }
  hosts: [static.example.test]
  pool:
    - name: green
      url: https://green.example.test
    - name: blue
      url: https://blue.example.test
      hosts: [blue-static.example.test]
```

Here `green` can reach its own host and `static.example.test`. The list on
`blue` replaces the shared list. An empty list allows just the target's
own host. The health path resolves under the selected URL, including any
path prefix. Pool names are unique lower-case DNS labels.

#### A preview environment per pull request

For a preview environment per pull request, the caller builds the name
from the pull request number. For pull request 42, `--target-name pr-42`
selects `https://qa-pr-42.example.test`. The template fixes the parent
domain and the pattern limits the names the caller can supply.

```yaml
targets:
  health: { http: /up, timeout: 5s }
  hosts: [static.example.test]
  urlTemplate: https://qa-{{target.name}}.example.test
  namePattern: '^pr-[0-9]{1,8}$'
```

The template takes one `{{target.name}}`. Both the name and the completed
label use 1 to 63 lower-case ASCII letters, digits or interior hyphens.
The pattern must have anchors, an optional literal prefix, one character
class using those characters or the ranges `a-z` and `0-9`, and one
quantifier (`+`, `{n}` or `{min,max}` with bounds from 1 to 63). For
example, `^[a-z0-9-]{1,20}$` permits short slot names. A caller cannot
supply a scheme, suffix, port, path or extra host.

#### Passing the name and checking the result

Pass `targetName: blue` in the job, or use `--target-name blue` with
`qare plan`, `qare run`, `qare check` or `qare boundary policy`. The name
belongs to the run. A job and a flag must agree. A set requires a name
even when the pool has one member. A missing name or a name outside the
set stops selection before the model or the health probe. Omit the input
for a fixed `target.url`.

The selected URL becomes `{{run.target_url}}`. Only that target contributes
hosts to the VM policy. Separately declared mail sources and `outbound.hosts`
still apply. The [result](schemas.md#resultjson-schemaversion-1), `target.json`
and pull request comment identify the choice. To check which revision
the site serves, declare [deployment markers](#checking-the-deployment).

Both example profiles live under [examples/target-sets](../examples/target-sets).
After `pnpm build`, run `node --test examples/test/target-sets.test.mjs`
to exercise the built CLI against a local HTTP server. The server sees
the selected hostname on both the health probe (`GET /up`) and the
application request (`GET /site`). The response names the site that answered.

The [CI workflow](../.github/workflows/ci.yml) builds the CLI and runs
the examples and package tests with `pnpm test`. The
[orchestrator test](../packages/cli/test/orchestrator.test.ts) runs the
command above and checks the names and hosts against this guide. Each
request reports its method, path, host and status. The examples use
loopback and need no deployed environment.

## Triggers

- CI completes green on a PR (`workflow_run`), once per head SHA.
- A `/qa` comment on the PR.
- A `/qa-dismiss <id>` or `/qa-promote <id>` comment on the PR, which runs no
  checks: it dismisses an advisory UX finding or files it as an issue (#150).
- A `qa` label.
- Locally: `qare run` from the CLI or the Claude Code skill.

Fork PRs are refused outright in the Action.

## Output

- One sticky PR comment, regenerated per push: criterion, check, result,
  before/after/diff images, trace link, preview URL if any, verifier notes.
- A `qare` check run with the state from the table above.
- Artifacts: screenshots, traces, logs, `plan.json`, `result.json`.
- Screenshots also land on the orphan `qa-assets` branch, under a path naming
  the run (date, head SHA and Actions run id), append-only, so the comment's
  screenshot links keep resolving after the artifacts expire. The posted
  comment links each screenshot to its branch path; everything else links to
  the artifact.
  ([ADR-0002](./decisions/adr-0002-screenshot-storage.md))
- Everything above is redacted before it is published: known token shapes
  (the same rules nare applies to its own events, plus a few more), key and
  password assignments, passwords in URLs, and the profile's `redact` values
  and patterns. A run redacts what it writes; the pipeline sweeps the evidence
  directory again before uploading it, and a file the sweep cannot vouch for (a
  binary that is not an image, a symlink) stops the upload. A check's captured
  output never trips this: output that is not text is saved as a note naming
  the check and its byte count (#470, execute stage 3 under [Pipeline](#pipeline)), so the sweep still refuses any other
  file it cannot read.
- A flow check that did not pass carries a screen recording, the platform's
  log around the failure and the accessibility tree at the assertion (#78,
  [Evidence beyond the screenshot](#evidence-beyond-the-screenshot)). The
  recording is an animated PNG, so it lands on `qa-assets` and is linked from
  the comment like a screenshot.
- Screenshots are masked at capture (#119): the profile's `redact.masks`
  selectors name page regions the browser blacks out while it takes the
  screenshot, so fixture data never reaches the pixels text rules cannot read.
  The same masks apply to base and head screenshots alike, so masking never
  shows as a visual difference, and the evidence names the masks that applied
  to each screenshot: a flow's action log, and a visual check's `visual.json`. What a mask cannot cover, text redaction still covers.
- Advisory UX findings (#150), when the run was reviewed: a section of the
  comment marked advisory, and the `advisory` key of `judged-result.json`.
  They are never in the verdict or the check run.
- `result.json` is the machine contract other harnesses consume.
- Both artifact schemas are documented in [schemas.md](./schemas.md); the
  orchestrator contract (invocation, exit codes and reaction per verdict) in
  [orchestrator.md](./orchestrator.md).

## Readiness report

The first run on a repo with no `.qa/` does not QA anything. It inventories how
the app boots, which outbound services it reaches, which are stubbed, and which
are not, then posts a readiness report and files one issue per missing stub.

`qare init [path]` turns that inventory into a starting point (#146). It
writes `.qa/` and the workflow that calls the pipeline
([pipeline.md](./pipeline.md)), and never overwrites: an existing `.qa/` or
caller workflow is left alone, and init prints what it would have written.

With `--author-skill`, init also installs the optional
[qare-author skill](writing-criteria.md#draft-with-a-coding-agent) in the
project's agent directories. `qare init [path] --author-only` installs just
that skill, without scanning the app, generating a profile or calling GitHub.
It accepts no setup options. Both modes check for conflicting files before
writing. Neither changes existing skills.

- A repository with a compose file gets a profile that boots it: the compose
  file, the service that is the application (the one built from the
  repository, or `--service <name>`), the health URL its healthcheck gives on
  the run's own port (`{{run.app_port}}`), one stub per outbound origin the
  scan read, and the suites init recognises by their files (Cucumber,
  Playwright, RSpec system tests), each run inside that service as
  `docker compose -p qare-{{run.id}} -f <compose> exec -T <service> <command>`,
  because the run image carries none of the app's runtime (#374). A service
  that publishes a fixed port, or none, gets a placeholder naming the
  `${QARE_APP_PORT:-<port>}` entry that puts it on the run's port.
- A repository with no compose file but a start script (package.json's
  `start`) gets a profile that boots by command (#379): the script, run
  after installing with the package manager its lockfile names, in
  `node:22` on port 3000, with placeholders asking a person to confirm the
  image and the port. Suites run inside the one service as
  `docker compose -p qare-{{run.id}} exec -T app <command>`. A compose file
  wins when there is one.
- A repository with neither gets a target profile for `--target <url>`.
  Without that, init writes nothing and names the flag.
  The health check passes on a 200 alone, so `--health <path>` names a page
  that answers one; without it the path is `/` and a placeholder asks for it
  to be confirmed.

What init cannot know it leaves as `TODO(qare init):` lines in `QA.md` and
`config.yml`. The profile loads with them in place, so readiness reports each
one as a gap until a person replaces it, along with a compose file or service
the profile names that is not there, and a stub whose compose service nothing
defines. init ends with that list as its next steps: it is the list
`qare readiness` prints, so the two cannot disagree. Loopback hosts and the
compose file's own service names are not outbound origins. On a git checkout
the scan skips what git ignores (#425), a virtualenv, a build, a log, whose
URLs the application never reaches, and its report names what it skipped.
Outside one, or without git, it reads the whole tree but `.git`,
`node_modules`, `dist` and `.qa`.

The scan reads application code and config, not what describes or tests it
(#415): docs (`docs/`, `doc/`, Markdown and other prose files), tests and
specs (`test/`, `spec/`, `e2e/`, `*_spec.*`, `*.test.*`), fixtures and seeds,
tool and agent config (`.github/`, `.ai/`, `.claude/` and the like), design
assets (`.svg`, `.ai`, `.pdf`) and lockfiles. Each names URLs the running
application never reaches, and the report counts each group it left out. A
profile that boots from compose has its Boot section report that file and the
service it boots, and only that service is held to a healthcheck: its stubs
and neighbours are waited on as running. A stub host the scan never saw is no
gap, since the app reaches a stub by its host name, often through
`extra_hosts`, which no URL in the tree spells out.

Each stub gap is named as the issue it becomes, under the key a refused run
files with (`qare-stub: <host>`), so the issue a run would file later is the
same one. `--file-issues <owner/name>` files them, with `GITHUB_TOKEN` or
`GH_TOKEN`; without it nothing is filed, because the scan reads every URL in
the tree and a person prunes the stub list first.

## Surfaces

One TypeScript codebase, one core, thin adapters:

| Package | Purpose |
| --- | --- |
| `@qare/core` | plan, execute, judge, report; provider interface; `result.json` schema |
| `@qare/cli` | `qare init`, `qare readiness`, `qare doctor`, `qare run`, `qare run --job`, `qare judge`, `qare replay`, `qare ledger`, `qare ingest`, `qare redact`, `qare reap`, `qare sweep` |
| `@qare/action` | GitHub Action wrapping the three jobs |
| `@qare/mcp` | MCP server so orchestrators, Codex, OpenCode and others can call it |
| `plugin/claude-code` | skill, verifier subagent, Stop hook for local runs |

Model access: qare shells out to `nare run` and consumes its typed JSONL
events and session files. Model, provider and sampling flags are nare's
concern, so qare supports the providers nare does: `anthropic` (Anthropic's
API), `bedrock` (Claude on Amazon Bedrock), and `openai`, which is any service
that speaks Chat Completions (OpenAI, a LiteLLM proxy, vLLM, Ollama). The
pipeline's inputs name a provider, a model, an endpoint and one key variable,
which is what `anthropic` and `openai` read; `bedrock` reads AWS credentials
and a region from nare's environment instead, so it is for callers that run
nare where those are set. The workflow `qare init` writes uses the default
provider, `openai`, with `gpt-4.1-mini` and the `OPENAI_API_KEY` secret. Model
variance is what makes verdicts unstable, so a caller pins one model, and
verdicts stay decided in code whichever provider planned the checks.

Capabilities qare needs from nare, each an issue on nare when it is missing:
schema-constrained output for `plan.json`, a read-only tool set for the
verifier step and the advisory UX reviewer, a per-step token budget with a
retry on truncation, and a read-only way to look at an image file
(ViviDynamics/nare#48), without which the UX reviewer reads snapshots and
logs and no screenshot.

## Repo conventions

Matches NARE and the rest of the Coordinare family: public, Elastic License 2.0 (LICENSE
and NOTICE copied from NARE), issues yes and pull requests no (CONTRIBUTING.md
and SECURITY.md adapted from NARE), CalVer. Node LTS, TypeScript strict, Playwright Test, pnpm workspaces, vitest.

## Milestones

**M0: skeleton.** Repo, license, CI, packages, `result.json` schema, CalVer.

**M1: core loop on one repo (pilot: an internal Rails admin console, during a
framework upgrade that changes most of its screens).**
1. `.qa/` profile schema and loader with validation errors that name the field.
2. Boot and health check from compose, harness-run, with a timeout and logs.
3. Plan step: issue plus diff plus profile to `plan.json`; empty plan fails closed.
4. Execute `command` checks with exit codes and captured output.
5. Execute `visual` checks at widths and themes; base and head screenshots.
6. Execute `flow` checks from a fixed action set, plus existing suites.
7. Egress recording and `refused: missing stub`.
8. Judge: verdicts in code, regressions against base, `blocked` vs `failed`.
9. Evidence comment and check run.
10. First real `.qa/` profile, for the pilot app.

**M2: automation.** GitHub Action with the three-job split, `workflow_run`,
`/qa`, label triggers, once-per-SHA memory, fork refusal, `qa-waived`.

**M3: guards.** Plan locked before implementation (plan commit first, guard on
edits to locked checks), verifier model step, agent-written stub flagging.

**M4: harness integration.** MCP server, Claude Code plugin, an orchestrator
calling QARE through `result.json`.

**M5: readiness and second repo.** `qare readiness`, stub issue filing, and a
profile for a second Rails app whose flow checks come from its Cucumber suite.

**M6: criteria ledger.** Ledger format, ingest as proposals, identity across
rewording, verification records, contradiction detection, the resolution
protocol, the integrity guard, and `qare ledger`.

**M7: scale and steady state.** Impact selection with a budget, subset runs by
criterion id, caching and skip-unchanged, parallel execution, scheduled sweeps,
flake quarantine, and the measures that say whether any of this is working.

Intended order: M0, M1, M2, M3, M6, M4, M5, M7. The ledger comes before the
harness integrations, because an orchestrator asking for a subset of criteria
needs the ledger to exist.

Later: per-PR preview namespaces via the Argo CD ApplicationSet pull request
generator, Argos for visual review, API before/after on Go services.

## Out of scope for now

- Merging or approving PRs.
- Recording production traffic.
- Replacing unit and integration suites; QARE runs them, it does not own them.

## Decisions made

- **Language:** TypeScript, because Playwright's runner, screenshot comparison
  and trace viewer are native there, and the design is what carries over from
  earlier work rather than the code.
- **Agent harness:** nare, by constitution.
- **Ledger storage:** both backends, `branch` by default, with export and
  migration so neither is a trap.
  ([ADR-0004](./decisions/adr-0004-ledger-authority.md))
- **GitHub identity:** App or personal access token, chosen per install.
  ([ADR-0003](./decisions/adr-0003-posting-identity.md))
- **Unsettled conflicts:** hold only the affected criteria, never the run.
  ([ADR-0004](./decisions/adr-0004-ledger-authority.md))
- **Plan approval:** review with the pull request; the plan is locked before
  implementation. ([ADR-0001](./decisions/adr-0001-plan-approval.md))
- **Screenshot storage:** Action artifacts carry the run; an orphan
  `qa-assets` branch is the long-term home.
  ([ADR-0002](./decisions/adr-0002-screenshot-storage.md))
- **Declared commands:** a declared command is a form to prefer, not the only
  form its program may be planned in; `grep` alone is held to its declared
  form. Confirmed by the owner on 2026-10-09.
  ([ADR-0007](./decisions/adr-0007-declared-commands-are-preferred-forms.md))
- **Command checks without a cell:** when a profile declares no contained
  command, its command checks may run with the step's network, and the
  evidence records that they ran uncontained. Decided by the owner on
  2026-10-09.
  ([ADR-0008](./decisions/adr-0008-command-checks-without-a-cell.md))
- **Passes on main:** what a run on the default branch proved is recorded
  beside the ledger, on the `qa-assets` branch, by the judge side, and never
  in the ledger. Provisional, pending the owner's confirmation.
  ([ADR-0009](./decisions/adr-0009-passes-on-main-beside-the-ledger.md))
- **Execute on hosted runners:** the execute job runs pull request code in a
  Firecracker VM inside the GitHub-hosted runner, and firewall rules and a
  resolver on the runner, outside the VM, hold what leaves it to an allow
  list derived from the profile. Decided by the owner on 2026-12-07 (#314);
  built in phases. Phases 2 to 6 are in the pipeline behind
  `execute-vm: block`, the default on GitHub-hosted runners when the input
  is left empty, and `off` on any other runner; an explicit `off` or `block`
  is honoured on either. Under it the plan runs
  in a VM with the images its stack starts and builds from pulled on the
  runner by digest and handed in, everything that leaves the VM is held by
  address to the allow list `qare boundary policy` derives from the profile
  (the target and `target.hosts`, `client.hosts`, the mail source, and
  `outbound.hosts`), an undeclared destination refuses the whole run, naming
  it, and the run is refused or blocked by name, never run on the runner,
  when the VM cannot be had. From phase 5 every connection on ports 80 and
  443 goes to a name proxy on the runner, which reads the `Host` header or
  the TLS server name without opening TLS, and carries it on only for a
  declared name that qare's resolver resolved to the address it was sent to;
  a connection that names no host is refused, but for one to a bare address
  the target (`target.url`, `target.hosts`) or `outbound.hosts` declares. A
  connection on another port reaches only an address a declared host
  resolved to, and its name is not checked. Every host a build or a suite
  fetches from, each package index and registry a build or a test installs
  from included, must be in `outbound.hosts`. After one release that warned
  callers on GitHub-hosted runners, `block` became their default; a run left
  on the default says so in its job summary, with how to declare hosts and
  how to opt out with `execute-vm: off`. From phase 6 main_execute, the
  main lane's run, is chosen and run the same way: the build cache goes into
  the VM on a disk, and the next one comes back on a disk of its own, read
  by qare's extractor on the runner. A client build's artefacts reach the
  guest in the workspace, and its cell runs there.
  ([ADR-0014](./decisions/adr-0014-execute-in-a-vm-on-hosted-runners.md))

## Open questions

None. Both questions from the draft are closed:

1. Plan approval: review with the pull request, the plan locked before
   implementation. ([ADR-0001](./decisions/adr-0001-plan-approval.md))
2. Screenshot storage: Action artifacts carry the run, an orphan `qa-assets`
   branch holds them for the long term.
   ([ADR-0002](./decisions/adr-0002-screenshot-storage.md))
