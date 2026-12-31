# Running the QARE pipeline in your repository

qare ships its pull request pipeline as a reusable workflow,
[`.github/workflows/pipeline.yml`](../.github/workflows/pipeline.yml). A
repository calls it from a workflow of about ten lines and pins a qare
release tag. There is nothing to copy and nothing to keep in step by hand:
qare's own pull requests run through the same file
([`qare.yml`](../.github/workflows/qare.yml) is a caller like yours).

Collect reads the acceptance criteria of all issues the pull request closes.
If these supply none, including when there are no linked issues, it reads
the [same list format](quickstart.md#3-tell-qare-what-to-verify) in the PR
description. It ignores fenced examples and HTML comments in the description.
An issue that cannot be fetched or a malformed criteria section stops
collection. A PR cannot replace criteria from an issue.

The job summary identifies the source. When neither source supplies criteria,
QARE explains the skip in the run summary. On same-repository pull requests
with a writable token it also updates the QARE comment with an example. A skip
calls no model and publishes no verdict check. A later run replaces the notice.
Forks and Dependabot runs keep the summary only.

Keep the workflow and its image on the same release. If an older image
only reads issues, collect warns that PR criteria could not be checked.
Use a linked issue or upgrade the pin to request verification.

Plan asks a model for a check plan. Execute runs the plan against the pull
request with no secrets on the machine. Judge verifies the evidence with the
model key alone. Publish posts the recorded verdict as one comment and a check
run with a fresh identity token.

## The caller workflow

Save this as `.github/workflows/qare.yml`:

```yaml
name: QARE
on:
  pull_request:
    types: [opened, reopened, synchronize, edited]
concurrency:
  group: qare-${{ github.event.action == 'edited' && github.event.changes.body == null && format('metadata-{0}', github.run_id) || github.event_name == 'pull_request' && format('pr-{0}', github.event.number) || github.ref }}
  cancel-in-progress: true
jobs:
  qare:
    if: github.event_name != 'pull_request' || (github.event.pull_request.state == 'open' && (github.event.action != 'edited' || github.event.changes.body != null))
    permissions: { actions: read, checks: write, contents: write, issues: write, pull-requests: write }
    uses: ViviDynamics/qare/.github/workflows/pipeline.yml@2026.10.53
    with:
      qare-ref: '2026.10.53'
      nare-model: gpt-4.1-mini
    secrets:
      model-key: ${{ secrets.OPENAI_API_KEY }}
```

That is the whole installation, beside the profile in `.qa/` that says how
your application boots and what its suites are. `qare init` writes both: this
workflow, pinned to the release of the qare that ran it, and a starting
profile, and it lists what is left for you to fill in, ending with the
`gh secret set` command for the model key the workflow reads. When the profile
boots an application, the workflow also includes the push trigger described
under "Triggers".

Each open pull request has its own concurrency group. A push or a description
edit replaces the previous run for that PR. Title edits skip verification
without interrupting it. An edit after merge also skips verification and
stays separate from checks on the default branch, even when the two events
share a ref.
On GitHub-hosted runners, no extra runner setup is needed.

A repository with its own runners, a model behind an OpenAI-compatible
endpoint, a profile somewhere other than `.qa`, and stubs that should
re-queue refused pull requests when they merge, says so in the same place:

```yaml
name: QARE
on:
  pull_request:
    types: [opened, reopened, synchronize, edited]
  push:
    branches: [main]
    paths: ['services/web/qa/**']
  issue_comment:
    types: [created]
concurrency:
  group: qare-${{ github.event.action == 'edited' && github.event.changes.body == null && format('metadata-{0}', github.run_id) || github.event_name == 'pull_request' && format('pr-{0}', github.event.number) || github.event.comment.id || github.ref }}
  cancel-in-progress: true
jobs:
  qare:
    if: github.event_name != 'pull_request' || (github.event.pull_request.state == 'open' && (github.event.action != 'edited' || github.event.changes.body != null))
    permissions:
      actions: read
      checks: write
      contents: write
      issues: write
      pull-requests: write
    uses: ViviDynamics/qare/.github/workflows/pipeline.yml@2026.10.53
    with:
      qare-ref: '2026.10.53'
      runs-on: '["self-hosted", "linux", "x64"]'
      profile: services/web/qa
      nare-base-url: https://llm.example.com/v1
      nare-model: claude-haiku
    secrets:
      model-key: ${{ secrets.QARE_MODEL_KEY }}
      app-id: ${{ secrets.QARE_APP_ID }}
      app-private-key: ${{ secrets.QARE_APP_PRIVATE_KEY }}
      personal-access-token: ${{ secrets.QARE_GITHUB_TOKEN }}
```

The last three lines are who qare posts as, and all three are optional: see
"GitHub identity". The `issue_comment` trigger is optional too: see "Advisory
UX review".

## Where the report is

A run reports in three places, and the first two carry the same criterion
table: one row per criterion, giving its text (cut to one line), its outcome,
its reason in plain words, and one link to its evidence.

- **The pull request comment.** One comment, updated on every run: the
  verdict, the counts, the table, and everything else the run recorded (where
  it executed, the base comparison, a stack that did not come up, repairs,
  accessibility, mail). The evidence link opens the run's evidence artifact
  and names the directory in it that holds the criterion's files; a
  screenshot pushed to the `qa-assets` branch is linked beside it, because it
  outlives the artifact. What the planner's diff left out is in a "Planner
  diff" section, collapsed until opened.
- **The "QARE verdict" check run** on the head commit. Its summary is the
  verdict and the counts on the first line, then the table and a link to the
  comment. GitHub caps a check run's summary at 65535 characters, so a table
  that would not fit is cut by whole rows, and a line under it says how many
  criteria it shows and links to the comment, which has every one.
- **The run's summary page.** Each job writes what it did, in words:

  | job | its summary |
  | --- | --- |
  | collect | how many criteria were read, from which issue ("issue #469, which this pull request closes"), and how many of the change's files the planner's diff left out |
  | plan | each criterion with the kind of check planned for it (flow, http, command, suite, audit, and the rest) and the check's name, or why it is unplannable; then where planning time went, each batch naming its criteria by their row |
  | execute | the outcome counts and the table as the run recorded them, before the judge's verifier reviews the evidence |
  | publish | the verdict and the table the check run carries, with a link to the comment |

Criterion text comes from the issue and reasons from the run, so both are
shown as code spans in every place, with table pipes escaped: nothing in them
renders as a link, HTML or a mention, and they pass through the same
redaction as the rest of the published evidence.

The summaries and the check run report the verdict; they never change how a
job or the check ends. A blocked run is still green unless `blocked-check:
failure` says otherwise (see "Blocked as a failing check"): a run cannot end
neutral, and failing it would mark the pull request red when only the
evidence was thin. So a blocked run carries one warning annotation on the run
page instead, from the publish job, naming the verdict and the counts and
linking the comment ("QARE verdict: blocked, 0 proven, 0 failed, 4
unverified. The report is the pull request comment: ..."). It carries no
criterion text or reason, and a passed, failed, refused or waived verdict has
none. It is printed by the qare in the image the run pulled, so an image
from before it prints none.

The plan, execute and publish summaries are rendered by the qare in the
image the run pulled (`qare job-summary`, and `post-evidence
--report-summary`). An image from before them is asked first, and its run
writes what it did before: the planning time table by criterion id, the
outcome counts, and the verdict line with where to find each criterion.

### Testing a pull request template

A criterion such as “The untouched PR template supplies no criteria and a
filled template supplies one” can use a `pr-template` check. QARE reads
`.github/pull_request_template.md` in each checkout that runs. It uses the
same criteria reader as collection, first on the blank document and then on
a copy with the commented heading replaced by that heading and one example
bullet. The template must have one HTML comment containing a standalone
`## Acceptance criteria` or `## Done when` heading.

The check records counts and the sample in `pr-template.json` without
copying the template into evidence. Missing, linked, unreadable or oversized
files (over 64 KiB) are unverified. GitHub's template selection and the
author's actual edits remain outside this check.

### What the verifier sees from CI

Each judge receives the result of its own completed execute job through
`--execute-result`. A successful job can still contain a blocked or failed
QA run. It says nothing about later jobs or the status of the whole PR.

With VM networking enabled the runner records a summary in
`environment.boundary.observations` in `result.json`. It separates policy
entries, permitted DNS questions and connections the proxy carried. A DNS
question alone cannot show that a download happened. The verifier gets
up to 24 distinct entries per list plus up to 24 refusals and their total.
An unavailable or partial summary cannot establish an absence. The full
runner record stays in `boundary.json`. It covers both revisions together,
so use the separate base and head check evidence for revision-specific claims.

## Inputs

An optional [repository policy](organization-config.md#enroll-a-hosted-repository)
supplies defaults for the four batch, concurrency and token inputs. For
enrolled callers an empty value inherits, and an explicit value must fit
both ceilings. The defaults below describe a caller without a policy.

| Input | Default | What it is |
| --- | --- | --- |
| `nare-model` | required | The model the planner and the verifier ask, as the provider names it. |
| `nare-provider` | `openai` | The nare provider that reaches the model. `openai` is any service that speaks Chat Completions (OpenAI, a LiteLLM proxy, vLLM, Ollama); `anthropic` is Anthropic's API. |
| `nare-base-url` | empty | The endpoint of an OpenAI-compatible service. Empty means the provider's own. |
| `nare-context-window` | empty | Set this to the model's full context window in tokens, especially when a proxy omits the limit. An explicit window must fit both the estimated input (including system instructions and tools) and the reply budget (`max-output-tokens`, 16384 by default). If the sum still reaches the window after any compaction, nare stops the turn before sending it and qare records the limit in the evidence. Leave this empty to use the backend's input allowance or the 32000-token fallback. Both already measure input alone. An explicit value must be a positive whole number. Outside the pipeline, set `NARE_CONTEXT_WINDOW`. |
| `nare-stream` | empty | Set to `true` to stream the planner's and the verifier's model turns, so an edge proxy that cuts idle connections before a turn completes is not the failure. Empty keeps the default, non-streaming; the output is the same either way. |
| `nare-image-input` | empty | Set to `true` when `nare-model` takes PNG and JPEG input, so the verifier reads a flow's screenshots (`final.png`, `failure.png`, captures) as images through nare's `--image-input`. nare does not guess a model's capability, and a text-only model declared capable errors, so leave it empty or `false` for one. Off, the verifier is told it cannot see screenshots and judges from the text evidence: the action log and the accessibility snapshot taken at each assertion. Only the verifier is handed it, never the planner. Outside the pipeline the same setting is the `QARE_VERIFIER_IMAGE_INPUT` environment variable. |
| `max-output-tokens` | empty | The most the planner, the verifier and the UX review may write in one model turn, in tokens. Empty keeps qare's default of 16384. A reasoning model spends this budget thinking before it answers: raise it when a turn is cut off at `max_tokens` (the plan step says so, with the budget it ran on), and lower it for a model that allows less, knowing a lower budget can cut the UX review short too. Outside the pipeline the same setting is the `QARE_MAX_OUTPUT_TOKENS` environment variable. |
| `plan-batch-size` | empty | How many criteria the planner is asked to plan in one model turn. Empty keeps qare's default of 1: each criterion is its own turn, with its own `max-output-tokens` budget, and the turns' plans are merged into one plan that holds every criterion once. A first turn cut off at `max_tokens` uses the existing correction turn to ask for a compact complete plan within the same token budget; truncated output is never accepted. If both turns fail, or a turn errors or is refused, that batch costs only its own criteria, which come back unplannable with the reason, and the plan's recorded usage is the sum over every turn. A turn that errors is named by a fixed failure class (the model call failed, returned no answer, and so on), and the model service's own words, which can name the model and the proxy, are written only to the plan job's log, never to `plan.json` (#469). One is the default because it is what keeps a slow reasoning model inside the default budget; every turn carries the diff again, so raise it for a model that answers fast and bills for input. Outside the pipeline the same setting is the `QARE_PLAN_BATCH_SIZE` environment variable. The plan job's summary shows where the time went (#418): a table of each batch's criteria, outcome, seconds and model turns, and the slowest batch by name. |
| `plan-concurrency` | empty | How many plan batches may be with the model at the same time. Empty keeps qare's default of 1: the batches run one after another, which is what every endpoint can take. The batches are independent, so the plan is the same at any setting: every criterion once, in the order asked, with the usage summed over every batch, and a batch that fails while others are in flight still costs only its own criteria. It helps when the endpoint serves several requests side by side (a hosted model, or a self-hosted server with spare parallel slots) and the plan has more than one batch: the wall clock of the plan step falls towards that of its slowest batch. It does not help when the endpoint serves one request at a time or shares one GPU between them (the turns queue or each runs slower, and a turn that waits long enough can be cut by a proxy's timeout or refused with a rate limit, which costs that batch's criteria), when the plan is a single batch, or for cost: the same turns are sent, and the tokens are the same. The number of batches comes from `plan-batch-size`; this setting only says how many of them wait on the model at once. Set it to what the endpoint is known to take, not higher. A plan whose turns are given a tool channel runs one batch at a time whatever this says: the exploration channel serves one page that every turn would steer, and the profile's registered MCP servers (`mcp:`) are started once for the whole plan and may hold state that one turn would move under another. Outside the pipeline the same setting is the `QARE_PLAN_CONCURRENCY` environment variable. |
| `verify-batch-size` | empty | How many proven criteria the verifier is asked about in one model turn. Empty keeps qare's default of 1: each proven criterion is its own turn, with its own `max-output-tokens` budget, and the turns' findings are merged. If the verifier repeats itself or reaches `max_tokens`, nare gets one correction for a single criterion. A larger batch splits once into two smaller turns without another cutoff correction (#545, #565). A turn that is still cut off, errors or cannot be read leaves only its own criteria unverified, with the reason, and the verifier's recorded usage is the sum over every turn, the cut-off one included. A passing failure of the model service (HTTP 429 or a gateway status, a closed connection, a timeout) is tried again by nare inside the turn, and each retry is written to the judge job's log by class. It is a setting of its own and not `plan-batch-size`: the planner writes checks and the verifier reads evidence, so the size that suits one says nothing about the other. Every turn carries the diff again, so raise it for a model that answers fast and bills for input. For long suite output the verifier reads the opening observations and final summary in separate files (up to 16 KiB of swept text each). A third file covers the middle if it fits in 16 KiB. Otherwise the opening file reports the omitted byte count. The full saved stream remains available in the evidence. Outside the pipeline the same setting is the `QARE_VERIFY_BATCH_SIZE` environment variable. |
| `model-key-env` | `OPENAI_API_KEY` | The environment variable the provider reads its key from. Set it to `ANTHROPIC_API_KEY` with `nare-provider: anthropic`. |
| `profile` | `.qa` | The directory that holds the QA profile. |
| `companion-prs` | empty | Pair declared Compose services with GitHub pull requests for the head only. For example, `api=123,worker=45`. Use `profile/service=number` when checking multiple profiles. See the [two-repository example](../examples/companion-app/README.md). |
| `target-fixtures` | empty | Optional JSON object of disposable QA sign-in inputs, supplied only to execute. See [Signing in on a target](#signing-in-on-a-target). |
| `expected-dataset` | empty | Require the deployed target to report this dataset before checks run. Leave empty to record its declared dataset without comparing it. |
| `target-name` | empty | For a [target set](#choosing-a-target-for-one-run), pass a pool member or a preview name. Every other profile leaves this empty. |
| `runs-on` | `"ubuntu-latest"` | Where every job runs, as JSON: one label, or a list of labels for your own runners. |
| `execute-runs-on` | empty | Where execute and main_execute run, in the same JSON form. Self-hosted execution requires a pool different from `runs-on`, unless `ephemeral-runners` is `true`. Empty still means `runs-on` on GitHub-hosted runners. See "Your own runners". |
| `ephemeral-runners` | empty | `true` declares that each job gets a fresh machine destroyed afterwards, with no docker daemon, volume or cache shared between jobs. This caller declaration is recorded in `result.json` and posted evidence; qare cannot verify the lifecycle. See "Your own runners". |
| `execute-vm` | empty | Empty, the default, is `block` on a GitHub-hosted runner and `off` on any other (#314). A run left on the default on a GitHub-hosted runner says so in its job summary, with how to declare hosts under `outbound.hosts` and how to opt out. An explicit `off` or `block` is honoured on any runner. `off` runs execute as described here, on the runner, and the evidence says the run had no VM boundary. `block` (#314, ADR-0014) runs the plan inside a Firecracker VM of its own on a GitHub-hosted Linux runner, built and attested by qare's release, and holds everything that leaves the VM to an allow list derived from the profile: the target and `target.hosts`, `client.hosts`, the mail source execute reads, and `outbound.hosts` for hosts a build or a suite fetches from. **Every package index and registry a build or a test installs from must be in `outbound.hosts`** (for example `registry.npmjs.org` for npm, or `pypi.org` and `files.pythonhosted.org` for pip), or the install's lookup is refused and the run with it. A stub's hosts, GitHub and registries are never on it: the images the run's stack starts and builds from are pulled on the runner and handed in, and a base a Dockerfile pins by digest is read from them. The runner enforces the list outside the VM: DNS reaches only qare's resolver, which answers the names the list declares and nothing else, and a TCP connection only an address it handed out. On ports 80 and 443 the connection also goes to qare's name proxy on the runner, which carries it on only for a declared name the resolver resolved to that address (see "The network boundary"). A connection on another port reaches only an address a declared host resolved to, and its name is not checked. Any other name, another name at a declared address, a connection on 80 or 443 that names no host (but one to a bare address the target or `outbound.hosts` declares), a literal address, the runner itself, metadata and private addresses, IPv6 and UDP are dropped, recorded in `boundary.json` (the list is `policy.json`), and refuse the whole run, each named in the comment and the job summary. It never sees what travels to a declared host. The android flavour and a profile that needs an emulator or an attached device are refused under it, naming `execute-vm: off`, and so is any runner that cannot boot the VM, an arm64 runner among them. main_execute, the main lane's run, reads the input and chooses the same way, and runs inside a VM of its own under `block` (phase 6), with the build cache going in and coming out by disk (see "The build cache"). Any other value stops the run by name. See "The guest image, `qare-vm`" in docs/images.md. |
| `self-hosted` | empty | `allow` lets a public repository's pipeline run on self-hosted runners. Empty, collect, plan and execute stop there by name, before any checkout. It changes nothing for a private repository or on hosted runners. See "Your own runners". |
| `planner-diff-exclude` | empty | Space-separated git pathspecs omitted from the diff used for planning and verification. These exclusions always win. |
| `planner-diff-include-lockfiles` | empty | Exact repository-relative lockfile paths to retain in that diff, separated by spaces. Generated paths stay excluded by default. |
| `planner-diff-default-exclude` | `true` | Whether the planner's copy of the diff also leaves out lockfiles and common generated paths, on top of `planner-diff-exclude`. `false` keeps them in. The evidence comment lists every path left out. See "Defaults for real repositories". |
| `flake-attempts` | `2` | How many times execute runs a failing check before it judges it: one retry by default. A check that fails and then passes is quarantined and its criterion reported unverified, never proven. `1` turns retries off. See "Defaults for real repositories". |
| `quarantine` | `.qa` | The directory, relative to the repository root, that holds the quarantine store (`quarantine.json`), the ledger directory by default. A pull request run reads the base revision's store, never the pull request's. Empty turns quarantine off. See "Defaults for real repositories". |
| `build-cache` | empty | `true` gives the images execute and main_execute build a buildx layer cache (#381). Only main_execute, on your default branch, saves it; a pull request's run only reads it. See "The build cache". |
| `blocked-check` | `neutral` | How the `QARE verdict` check run reports a blocked verdict. `failure` makes a run that disproved nothing but left a criterion unverified a failing check. See "Defaults for real repositories". |
| `artefacts` | empty | The name of a workflow artifact that holds the builds a client profile installs, uploaded by an earlier job of your workflow. execute downloads it into `qare-artefacts/` at the repository root before the run. See "Profiles that install a build". |
| `main-lane` | empty | `true` runs the main lane: on a push to your default branch, on a schedule or on a manual run, the pipeline boots the app, runs the suites the ledger records for its active criteria, judges them, and hands the result to `main-findings`. Empty, none of it runs. See "Findings on main". |
| `main-lane-dry-run` | `true` | Whether the main lane only says what it would file. Anything but `false` is a dry run: it reads, prints the issues it would open and whom it would mention, and writes nothing. |
| `main-lane-record-passes` | empty | `true` has the main lane record what each run proved, in `passes/main.json` on the `qa-assets` branch, so that a later failure is a `qa-regression` traced to the changes since. Anything else records nothing, and so does a dry run. See "Regressions" under "Findings on main". |
| `qare-ref` | last stamped release | Pass the same release tag as in `uses:` to select the matching runtime. |

## Defaults for real repositories

Four settings are on by default, because a repository with a real test suite
and a real lockfile needs them, and each one has a value that turns it off.

### Temporary model failures

The planner and both verifiers let nare resend a temporarily failed request
up to six times, with at most 120 seconds of waiting per request. The usual
waits are 2, 4, 8, 16, 30 and 30 seconds. A longer wait requested by the
provider must fit the remaining budget. Time spent in a request counts
towards its own timeout separately. A permanent refusal such as HTTP 401
or 403 stops immediately.

Only the interrupted request is retried. The workflow keeps its place,
including evidence already collected. A newer push or description edit
can still cancel the run, and the publisher checks the PR head and body
before posting. If the budget runs out, the failure remains visible.
The local CLI keeps nare’s defaults.

### One retry for a failing check

```yaml
with:
  flake-attempts: '1'   # off: every check is judged on its first attempt
```

By default (`flake-attempts: '2'`) a check that fails is run once more before
it is judged. A retry never turns a failure into a pass:

- A check that passes its first attempt is proven and is not run again.
- A check that fails every attempt is a failure, as it was without retries.
- A check that fails and then passes is unstable. It decided nothing, so its
  criterion is reported unverified, never proven, with the reason
  `quarantined (<date>): unstable: the check failed and passed across 2
  attempts of this run`, and the evidence comment says the check was
  quarantined. Each attempt keeps its own evidence directory
  (`checks/<criterion>/<n>` for the first, `checks/<criterion>/<n>-attempt2`
  for the retry), so both runs can be read.

An unverified criterion makes the verdict blocked. That is a red execute job
and, by default, a neutral `QARE verdict` check run (see `blocked-check`
below). On the main lane a quarantined check files no finding: a flake is not
a regression.

### The quarantine store

```yaml
with:
  quarantine: ''   # off: nothing is read or recorded
```

A check that failed and then passed is recorded in the quarantine store,
`quarantine.json` in the directory `quarantine` names (relative to the
repository root), with the reason and the date. The default is `.qa`, the
ledger directory, which is where `qare ledger status` reads the store from to
print it. A run that reads a store skips the checks it holds, and their
criteria report unverified naming the record, until someone removes them
from it.

Where the store comes from is the point:

- A pull request run reads the store from the base revision, never from the
  pull request, so a pull request cannot quarantine its own failing check.
  When the base cannot be checked out, the run starts from an empty store.
- The main lane reads the default branch's own copy, which was reviewed.
- Either way the run writes into a copy on the runner, and the store it wrote
  is uploaded with the evidence as `quarantine.json`. Nothing is committed for
  you: to keep a quarantine, commit that file where `quarantine` points, in a
  pull request like any other change. To release a check, delete its record.

### Lockfiles and generated paths left out of the planner's diff

```yaml
with:
  planner-diff-default-exclude: 'false'   # off: only planner-diff-exclude applies
```

The planner's prompt reaches nare by file, so no argument size limit applies
to it. What bounds it is the model's context window (`nare-context-window`): a
diff larger than the window cannot reach the planner whole, and a lockfile is
often most of a diff. By default the planner's copy of the diff leaves out these pathspecs, on
top of anything `planner-diff-exclude` names:

`pnpm-lock.yaml` `*/pnpm-lock.yaml` `package-lock.json` `*/package-lock.json`
`npm-shrinkwrap.json` `*/npm-shrinkwrap.json` `yarn.lock` `*/yarn.lock`
`bun.lock` `*/bun.lock` `bun.lockb` `*/bun.lockb` `Cargo.lock` `*/Cargo.lock`
`Gemfile.lock` `*/Gemfile.lock` `poetry.lock` `*/poetry.lock` `Pipfile.lock`
`*/Pipfile.lock` `uv.lock` `*/uv.lock` `composer.lock` `*/composer.lock`
`go.sum` `*/go.sum` `*.min.js` `*.min.css` `*.js.map` `*.css.map` `dist/*`
`*/dist/*` `node_modules/*` `*/node_modules/*` `vendor/*` `*/vendor/*`

A pathspec's `*` matches across directories, so `*/dist/*` is any `dist`
directory below the root. The evidence comment has a "Planner diff" section,
collapsed by default, that names every pathspec applied and every path of the
change it matched (the first 50, and a count of the rest), so a reviewer can
see what the planner and verifier missed. Both use the same scrubbed diff.
The full diff stays in the QA inputs.

For a dependency check, name just the lockfiles that show the resolved versions.

```yaml
with:
  planner-diff-include-lockfiles: 'Gemfile.lock apps/web/yarn.lock'
```

This keeps the root `Gemfile.lock` and the named nested `yarn.lock`. All other
default exclusions still apply, including generated directories and any
explicit `planner-diff-exclude` rules. Use exact paths with the lockfile names
listed above. Directory components can contain letters, digits, dots, underscores,
hyphens and `@`. Globs, absolute paths, `.` and `..` components are rejected.
With default filtering off, lockfiles are already included.

### Blocked as a failing check

```yaml
with:
  blocked-check: failure   # opt in; neutral is the default
```

A blocked verdict disproved nothing but left a criterion unverified: a check
that could not reach the app, a quarantined check, a verifier that could not
review. By default its `QARE verdict` check run is neutral, so a branch rule
that requires the check does not stop the merge. With `blocked-check:
failure` it is a failing check, and its summary says the caller chose that.
Only blocked moves: passed is still a success, failed a failure, and refused
and waived stay neutral. The opt-in needs a qare whose image knows it; an
older image stops the publish step by name rather than posting neutral.

Look for **Next** in the reason cell of each unverified row in the comment,
job summary or check run. A filter that selected no tests needs a check of
the selector and prerequisites. A verifier finding calls for a stronger
observation, while a missing answer calls for checking the judge log. A
model error during planning calls for restoring the model and replanning.
These hints come from the recorded reason and leave the verdict and evidence
unchanged.

### A check that ran nothing

```yaml
# .qa/config.yml
commands:
  unit:
    run: "python3 -m pytest -q {{path}}"
    about: runs one test file of the project
    notRunExit: 5   # pytest's exit when it collects no test
```

A command can find nothing to run: no build handed over, no test collected,
a program the image does not carry. `notRunExit` names the exit by which the
command says so, a whole number from 3 to 125 (77 is the usual code for a
skipped test). A check that fills the command in its declared form and exits
with that code is `unverified`, never failed, with a reason that starts
"the check ran nothing" and quotes the first line the command printed. Any
other non-zero exit still fails the check, and a command that declares no
`notRunExit` fails on every non-zero exit as before.

The run is blocked, so the check run is neutral unless `blocked-check:
failure` says otherwise. execute stays green when every unverified criterion
is one of these or one the planner could not plan, and it prints one warning
annotation per criterion whose check ran nothing, naming the criterion and
its reason:

> criterion c-1a2b: the check ran nothing: it exited 77, which its declared
> command names as running nothing, and said: unit-test: no test ran, so this
> proves nothing: no build of the workspace at qare-artefacts/workspace.tar.gz

The reason is the run's text, swept by the same redaction as the evidence
and escaped so it stays one annotation. A blocked run with any other
unverified criterion (a check that could not reach the app, a stack that did
not come up) is a fault, and execute stays red. qare's own `unit-test`
command declares `notRunExit: 77`.

## Secrets

Each is passed by name. Only the model key is needed for a run:

| Secret | What it is |
| --- | --- |
| `model-key` | The key for the model service. The caller names which of its own secrets holds it: `model-key: ${{ secrets.YOUR_SECRET }}`. |
| `app-id` | The id (or client id) of the GitHub App qare posts as. Optional. It is declared as a secret so that you can hand it over from a secret or from a variable (`${{ vars.QARE_APP_ID }}`). |
| `app-private-key` | A private key of that App, the whole `.pem` file. Optional, and passed together with `app-id`. |
| `personal-access-token` | A personal access token qare posts with when no App is passed. Optional. |

Pass them by name, as above, and never with `secrets: inherit`: the pipeline
should be handed the secrets it uses, not every secret the repository holds.
Only two steps ever see the model key, the planner in plan and the verifier
in judge, and neither holds a GitHub token or the identity. The advisory UX
review is asked in that same judge step, after the verdict is computed, so it
adds no holder of the key. The identity reaches only the steps that write to
GitHub, in publish, main_publish, report, advisory and requeue. collect uses
a scoped read-only App token to read previously recorded advisory dismissals.
Its mint step still holds the full App key; the optional PAT fallback retains
the permissions of the caller's PAT.
execute, the job that runs the pull request's code, holds no secret at all.
That map is at the top of `pipeline.yml` and a test holds the file to it.

A pull request from a fork has no secrets, so plan skips and collect says
why. A repository that never set the secret gets a failed plan step that
names `model-key`, not a pass.

## GitHub identity

qare writes to GitHub: one comment and a check run on the pull request,
issues for missing stubs, the `qa-assets` branch, and pull requests that
propose criteria. Who it writes as is your choice, and you make it by which
secrets the caller passes. Nothing else changes, in your workflow or in qare:

| You pass | qare posts as | Notes |
| --- | --- | --- |
| `app-id` and `app-private-key` | your GitHub App, `<app name>[bot]` | Preferred for an organisation: its own actor, installed per repository, scoped permissions, a far higher rate limit. |
| `personal-access-token` | the user the token belongs to | One secret and nothing to register. The rate limit is shared with everything else that user runs. |
| neither | `github-actions[bot]`, with the run's own token | Nothing to set up. Good for verdicts and comments; it cannot open a criteria proposal that gets checked (below). |

When more than one is passed, the App wins over the token, and either wins
over the run's own token. Passing `app-id` without `app-private-key`, or the
reverse, stops the posting step with a message that names the missing one:
half an App never falls back to a weaker identity without saying so.

Two constraints decide between them:

- **A pull request opened with the run's own token triggers no workflows.**
  GitHub does this so workflows cannot start each other without end. A
  criteria proposal opened that way would reach its reviewer with no checks
  on it, so `qare-action ingest-deliver` refuses to open one with the run's
  own token, under whatever name it was handed over, and names the two
  identities that can. Verdicts, comments and
  stub issues do not have this constraint.
- **Only a GitHub App may write a check run.** A personal access token
  cannot, whatever its scopes. With a token, the check run is still written
  by the run's own token, which GitHub counts as an App, and everything else
  is written as the user. This needs nothing from you: the pipeline hands the
  posting steps both.

What each needs:

The GitHub App, as repository permissions, installed on every repository
that calls the pipeline:

| Permission | Access | What it is for |
| --- | --- | --- |
| Contents | Read and write | The `qa-assets` branch, and the branch a criteria proposal is opened from. |
| Issues | Read and write | Stub issues, sweep findings, findings on `main`, questions on issues, an advisory finding a person promoted. |
| Pull requests | Read and write | The evidence comment, the `/qa` comments of requeue, the answers to advisory replies, criteria proposals. |
| Checks | Read and write | The `QARE verdict` check run. |
| Metadata | Read | Required by GitHub for every App. |

It needs no webhook, no organisation permission and no account permission.

Where the private key goes: one step of each job that posts, and the
read-only context step's mint in collect. It reaches no other step. That step, "Mint the App token for this job", runs
`scripts/mint-app-token.mjs` of the pinned qare with node on the runner,
before any dependency is installed, any artifact downloaded or any container
run. The script imports node's own modules alone. It signs in as the App with the private
key, asks for the installation on the calling repository, and is given a
token for that one repository, with the permissions that job declares and no
others, that expires within the hour. The steps that post are handed that
token and the App's slug. The key never enters a container, and no step that
holds it reads anything the run produced. A job tries to give its token back
when it ends, whether it passed or failed (with `curl` 7.55 or later; a
revocation that fails is a warning, and the token expires within the hour
either way).

What this does not change: the key is still a secret of the job. GitHub
hands a job's runner every secret the job's steps name, so what runs on the
runner later in the same job (the build of the pinned qare in report,
advisory and requeue, by its lockfile and with no cache, the step that
enables pnpm with corepack, and the image pull in collect and publish) runs on
a machine that was given the key, though never in its own environment. A container is not that machine. And "before
anything else of the run" is a statement about one job: a runner that
outlives its jobs keeps what earlier jobs left on it, so on your own runners
give execute a pool of its own with `execute-runs-on`.

Before publish and main_publish post from the image with a minted token, they
check that the image reads one, and stop by name if it does not: an image
older than this would otherwise find no App and post as something weaker.

Three things follow from that:

- **The App must hold each permission in the table.** A job asks for exactly
  what it declares (publish: Contents, Checks, Issues and Pull requests at
  write; report: Checks, Issues and Pull requests at write and Contents at
  read; advisory and requeue: Issues and Pull requests at write and Contents
  at read; main_publish: Contents and Issues at write and Pull requests at
  read). An App that lacks one is refused the token, and the minting step
  fails with a message that names what was asked for. report mints the same
  way, so nothing is posted on the pull request: the red job is the notice.
- **Publishing gets a fresh token after judging.** judge and main_judge hold
  the model key and no App key. They upload their recorded results even when
  the verifier exits nonzero, and publish/main_publish start only when that
  result has a readable supported verdict. Generated judge output uses a fresh
  directory outside the checkout, so an old tracked result cannot authorize
  publishing after an early failure. Their first steps mint a token;
  an hour spent verifying cannot age that token. Publishing itself must finish
  within its token's hour. If it cannot post, report mints its own token and
  names the unpublished verdict and failed step. Missing judged results never
  fall back to posting the executed input as verified. The extra publishing
  runner starts are the owner-approved timing and cost choice in #306.
- **The run's own jobs are read with the run's own token.** report lists the
  jobs of the run to name the one that failed, with `actions: read` of the
  Actions token, so the App needs no Actions permission. Only when that
  token is refused is the identity asked instead.

`qare-action` run outside the pipeline still takes `QARE_APP_ID` and
`QARE_APP_PRIVATE_KEY` and mints the token itself, as the examples further
down do. A job of your own that would rather not hand it the key can run the
same script first and pass `QARE_APP_TOKEN` and `QARE_APP_SLUG` instead.

A personal access token, fine-grained, limited to the repositories that call
the pipeline: Contents, Issues and Pull requests at Read and write, Metadata
at Read. A fine-grained token has no Checks permission to grant, for the
reason above. A classic token needs the `repo` scope (`public_repo` is enough
for a public repository). Neither needs the `workflow` scope: qare never
writes a workflow file.

The run's own token needs only the permissions the calling job grants, which
is the next section. Keep granting them whichever identity you choose: the
check run under a personal access token is written with them, and collect
reads the linked issues with them.

Two things change on the pull requests that are open when you switch:

- The comment is found again by its author. The new identity posts a comment
  of its own, and the one the old identity left stays as it was, naming the
  commit it checked.
- The `QARE verdict` check run comes from a different App. If a branch
  protection rule requires that check from a named source, choose the new
  source there.

## Permissions

A called workflow can hold no permission its calling job does not grant, so
the calling job grants the ceiling and each pipeline job declares only what
it needs under it:

| Permission | Which job uses it |
| --- | --- |
| `contents: write` | publish, to push the run's screenshots to the `qa-assets` branch. Every other job reads. |
| `checks: write` | publish and report, for the check run on the head commit. |
| `pull-requests: write`, `issues: write` | publish, report, advisory and requeue, for the comment, the stub issues and the replies to advisory findings. collect reads issues. |
| `actions: read` | report, to name the job and step that failed when no verdict was published; publish, to add each job's wall clock to the run's metrics record (#381). |
| `issues: write`, `pull-requests: read`, `contents: write` | main_publish, when the main lane is on: to file what a run on the default branch found, to read the changes a finding blames, and, with `main-lane-record-passes`, to push the record of passes to the `qa-assets` branch. |

These are the permissions of the run's own token. A GitHub App or a personal
access token carries its own (see "GitHub identity"), and the calling job
grants these all the same.

Granting less stops the run before any job starts, with an error that names
the job and the permission.

## What the pipeline trusts

Every action the pipeline uses is named by its full commit, with the version
beside it as a comment, so a tag that moves changes nothing a run executes;
a test holds every workflow file to that. pnpm is the one qare's
`package.json` names, by version and hash, enabled with corepack: no action
installs it. Each job uses a fresh corepack directory, carried to later
steps, so a previous job's cached pnpm cannot replace the hash-checked
download. The core container builder uses the same hashed declaration through
Corepack. No job restores a
dependency cache.

The examples in this guide name actions the same way. Name the actions of
your own jobs by commit too: a job that holds a secret runs whatever its
actions' tags point at on the day.

## What the runner needs

A GitHub-hosted runner has all of it. Your own runner needs `docker` with the
buildx plugin and its `imagetools inspect` command, `git`,
`curl` and `jq`. It does not need the GitHub CLI, nor node, pnpm or Python set up by hand:
collect, main_collect, plan, execute, judge and publishing run qare and nare inside the published images
(`ghcr.io/vividynamics/qare-core` and the flavour the profile names), and
the jobs that run anything outside an image (report, advisory, requeue, and
the one step of collect, publish and main_publish that mints the App's token)
set up node themselves with `actions/setup-node`.

Planning, execution and judging resolve the selected release tag to its registry
digest before pulling. Publishing uses the exact digest recorded by judging. Every container in that job uses the resolved digest, while evidence
records both the release tag and digest. A missing buildx plugin, an unreadable
registry response or a malformed digest stops the job with a named error.
Later jobs resolve their own image; this does not replace release immutability.

A profile that boots its application (`app.boot`) also needs, on the runner
execute lands on, the docker compose v2 plugin, and the buildx plugin if the
compose file builds an image. A profile that boots by command
(`app.boot: { command, image, port }`, #379) always builds one, its image on
top of a copy of the checkout, so it needs buildx too. The runner's user must be able to run
`docker compose` itself: execute hands the run exactly the docker that user
has. A runner with no compose plugin says so in the job summary.

`execute-vm: block` (#314), which is the default on a GitHub-hosted runner
when `execute-vm` is left empty, needs more of the runner execute and
main_execute land on: Linux
on x86_64 with `/dev/kvm`, passwordless `sudo` (Firecracker's jailer starts
as root and drops to a user of its own, and the network boundary makes a tap,
an nftables table and two accepts in docker's forward chain), `perl`,
`mkfs.ext4`, `nft` (installed from the runner's package archive when it is
missing), `iptables`, and the GitHub CLI, whose `gh attestation verify
--bundle` checks the guest image's provenance offline, with no token. A
GitHub-hosted Linux runner has all of it. The tap takes `198.18.250.0/30`,
from the benchmarking range no real host or docker pool uses. Without `/dev/kvm`, or on another
platform, the run is refused by name; without the rest it is blocked by name.
It is never run without the VM. A GitHub-hosted runner that cannot boot it
(an arm64 runner, or macOS or Windows) is refused by name under the default
too: set `execute-vm: off` there. A self-hosted runner runs `off` unless the
caller says `block`.

Under `block` the run reaches only the hosts the profile declares. Put every
other host a build or a suite fetches from in `outbound.hosts`, every package
index and registry a build or a test installs from included: npm's
`registry.npmjs.org`, pip's `pypi.org` and `files.pythonhosted.org`, a
private registry, a font or asset CDN. An undeclared one refuses the run,
naming it, so the first refused run lists what to add. To run on the runner
instead, with no VM boundary, set `execute-vm: off`.

The runner and its docker daemon must share the workspace and the runner's
temporary directory (`RUNNER_TEMP`), at the same paths. On a runner that is a
machine they do. On a runner that is a pod with the daemon in a sidecar, mount
the work directory into both containers. Nothing else has to be shared:
execute copies the docker client and its plugins under `RUNNER_TEMP` and
mounts them into the run's container from there, because a daemon that does
not see the runner's `/usr/bin` cannot mount the client from it.

## How long a run takes

Each run's metrics record carries the wall clock of every job of the run
that had finished when publish wrote it (#381): collect, plan, execute,
judge, and any job of your own workflow the run includes, by the name the
job has without your caller's prefix. A skipped job ran nothing and is left
out. publish reads them from the Actions API with the run's own token, which
is what its `actions: read` is for, and a read that fails leaves the record
without them and the verdict as it was.

The standing report (#49) gives each job one line: its median wall clock
over the latest ten runs that recorded it, beside its median over the ten
before, so a change to the pipeline, the profile or the runners shows as two
numbers side by side. With ten runs or fewer it gives one median. A
record written before publish added the jobs is still a run, and counts for
nothing in these lines.

Its proven-or-failed rate (#373) is all-time: every run ever recorded,
reruns included. Beside it the standing report gives the rate over its last
30 days, counted as the fleet report counts its rate (the latest run of each pull request once, see "How the rate is counted"), naming the window;
the rate on the latest released version that has at least five runs
recorded, counted the same way, naming the version; and the window's
unverified criteria by reason class: planning gap, outside a pull request's reach (with its classes, #546), check ran nothing, environment, model call failed, verifier finding, refused, and,
only when one falls there, waived, quarantined or reason not recorded (#547). The class is read in code
from the start of each criterion's recorded reason, which the run's
metrics record keeps for every unverified criterion, beside the qare version
that ran it. The windowed and the version rate are each given a second time
over the criteria a pull request can reach (#546): the criteria only CI, a
release, a deployment, something after the merge or the process can show are
left out of that sample, and said to be. They are still unverified; the rate
as today stays beside it, and the fleet report gives both the same way.

collect runs the published core image of the pinned version, as plan does
(#381), so no job of a pull request's run installs or builds qare from
source.

## Self-hosted runner checklist

An operator of self-hosted runners verifies this checklist before allowing
repository code onto them. These are requirements of the infrastructure,
including the runner controller, its image and network, rather than settings
inside the application profile. GitHub-hosted runners need no extra setup.

| Item | Requirement and why | How to check it |
| --- | --- | --- |
| `ephemeral` | Each runner accepts one job and is then destroyed, so repository code cannot leave a process or file for a later job. | Inspect the controller's ephemeral or just-in-time registration and its destruction logs; submit two jobs and verify they get different runner instances and disks, with the first destroyed after its job. |
| `docker` | Each job has a Docker daemon and storage no other job shares, because Docker access can control every container on that daemon and reach its files. | Inspect the daemon endpoint, controller mounts and volumes; each job needs its own daemon and storage, never the node's Docker socket or a daemon shared with another runner, and its containers must disappear with the job. |
| `execute-pool` | The job that executes repository code runs in a pool of its own on a sandboxed runtime, so a breakout cannot reach machines used by jobs holding secrets. | Compare `execute-runs-on` with `runs-on` and runner group membership, then inspect the controller's runtime class or VM boundary and its enforcement; labels alone and a regular Docker container around a mounted daemon socket do not provide this boundary. |
| `network` | The execute pool can reach the internet and its own services and nothing internal, so repository code cannot reach a cluster API, another workload or cloud metadata. | Inspect egress firewall or network policies and routing, then test from an execute job that an internet destination and its own services work while the cluster API, other internal subnets, node services and metadata endpoints are denied. |
| `credentials` | No registry, cluster, cloud, model or GitHub credential is readable from the execute job's environment or mounts, because repository code inherits that machine's access. | Audit the runner's exported variable names, mounted volumes and HOME configuration; disable automatic service account token mounts and remove registry login files, kubeconfigs, cloud credentials and identity token files from the job, keeping image-pull credentials with the controller. |
| `image-digest` | The runner image is pulled by an immutable digest, so an image tag cannot silently change the machine that receives repository code. | Inspect the controller's runner image specification for `@sha256:<digest>` and compare it with the actual image identifier of the launched pod or VM; a mutable tag or a digest of only the qare flavour image does not verify the runner image. |

The checklist recommends both destruction after one job and a separate execute
pool. The placement gate's recorded allowance for an explicitly declared
ephemeral pool is an alternative admission rule; passing that gate does not
verify the runtime, daemon, credentials or network items above.

Run `qare doctor --json` inside a self-hosted job to see the observations it
can make. Each finding names its `checklist` item and a `status` of `finding`
or `unobservable`; ordinary text output uses those same words. The checks
look for known credential variable names and readable credential paths,
including Kubernetes service account tokens, Docker login configuration,
AWS credentials, kubeconfigs and cloud identity files. They also check the
cluster API address named by `KUBERNETES_SERVICE_HOST` and a remote Docker
endpoint with bounded, unauthenticated probes. Credential values and file
contents are never recorded. A remote daemon is a warning to verify
ownership, since it may be dedicated or shared.

Doctor says plainly that it cannot observe one-job destruction, exclusive
daemon ownership, pool membership, sandbox enforcement, the complete network
boundary, credentials outside its environment and known paths, or the runner
controller's image pull. Containerized doctor has only the container's view;
run it on the runner itself to inspect the runner's environment and mounts.
Its readiness result describes whether qare can run, and these warnings do
not certify that a runner is safe or change criterion verdicts.

The pipeline inspects self-hosted execute and main execute runners before
checkout and writes visible findings and these limitations straight to the
job summary. It forwards a snapshot containing only credential names, known
file labels and reachability observations into the run, where the same
findings appear under `environment.runnerSafety` in `evidence/result.json`
and in the evidence comment. This also exposes findings the run container
would otherwise hide, without forwarding the credentials themselves.

## Which checks each flavour runs

execute runs in the image the profile's `flavour` names, and a profile that
names none runs in `core`. The flavour decides which checks can run at all,
because only one of them ships a browser:

| Check | `core` (the default) | `web` |
| --- | --- | --- |
| `command` | yes | yes |
| `mail` | yes | yes |
| `flow` that names a suite | yes: the suite's command brings whatever it drives | yes |
| `flow` of actions (open, click, assertText, and the rest) | no: there is no browser to launch | yes |
| `visual` | no | yes |
| `a11y` | no | yes |

```yaml
# .qa/config.yml
flavour: web   # the checks need a browser
```

The plan step reads the flavour before it asks the model. For a profile whose
flavour ships no browser, the planner is told so and is offered only suites,
commands and mail: it is handed the profile's suites with the command each
one runs, so a criterion a suite already covers is planned as that suite. A
criterion that only a browser could show comes back unplannable, saying that
`flavour: web` is what changes it. A plan that still holds an action flow, a
visual check or an a11y check is corrected once and then refused at the plan
step, naming the flavour and the setting, rather than left to end unverified
when the browser fails to launch.

Two kinds of profile are not held to this, because their flows do not run on
the image's browser: one that names a `client` (see "Profiles that install a
build") plans against that client's driver, and one that maps an MCP driver
plans against the mapping. Each declares what it can do for itself.

## Profiles that boot an application

execute runs `qare run` inside the image, and the run boots the profile's
compose file against the runner's docker daemon. The containers compose
starts are siblings of the run's container, not children of it, so three
things hold:

- **The app is at `localhost`.** The run shares the runner's network. qare
  picks a free port and hands it to compose as `QARE_APP_PORT`, so the compose
  file publishes on it, `ports: ["127.0.0.1:${QARE_APP_PORT:-3000}:3000"]`,
  and the profile's health URL and every check name the app at
  `http://localhost:{{run.app_port}}`.
- **Paths are the runner's.** The workspace is mounted at its own path, so a
  bind mount or a build context a compose file names resolves for the daemon
  exactly as it does for the run.
- **The whole stack boots.** The run starts `app.boot.service` and the
  services it depends on, waits for them, and then starts every other
  service compose starts by default (#510): a background worker, a scheduler
  or a queue consumer depends on the app, never the other way round, and
  runs anyway. A service held back by a compose `profiles:` entry stays
  down, as it does under a plain `docker compose up`.
  A further service that does not start ends the boot `blocked`, naming the
  compose call, with each service's state and log in the evidence. In a contained stack each one
  joins the contained networks and resolves through the run's resolver like
  the rest.
- **Images are built before the health deadline starts.** A compose file
  that builds its images is built first, as its own step, bounded by
  `app.boot.build.timeout` (15m by default). `app.health.timeout` times only
  the boot, so a runner with no layer cache needs no separate
  `docker compose build` step in your workflow and no inflated health timeout:

  ```yaml
  app:
    boot: { compose: compose.qa.yaml, service: web, build: { timeout: 25m } }
    health: { http: "http://localhost:{{run.app_port}}/up", timeout: 120s }
  ```

  A build that fails or outlives its bound ends the run `blocked`, naming the
  build, with the build's output in `provision.log`.
- **A suite can run inside the booted service.** The run's compose project is
  `qare-<run id>`, so a suite that needs the stack's own hostnames (a
  database, a stub) names it:

  ```yaml
  suites:
    - name: sign-in
      command: "docker compose -p qare-{{run.id}} -f compose.qa.yaml exec -T web bundle exec cucumber features/sign_in.feature"
      kind: flow
  ```

  Keep the step summary on stdout or stderr, including when a wrapper runs
  the suite. A setup hook can fail a Cucumber scenario in JUnit even when
  every step was skipped. If no step ran, qare leaves the criterion
  unverified and shows the redacted output in the evidence comment.
  A flow suite that exits non-zero without reporting a step or test gets
  the same treatment. A failed step or test can still show a regression
  against the base. When the exit code itself is the assertion, use
  `kind: command`. A command suite can fail silently.

  To give the verifier a small structured record, have a command suite
  print one JSON object on stdout. Send diagnostics to stderr.

  ```yaml
  suites:
    - name: purchase
      kind: command
      command: node checks/purchase.mjs
      stdoutJson: receipt.json
  ```

  QARE redacts the object and links the file beside `suite.txt`. It puts
  a pointer in `stdout.txt` so the unswept stream never appears in a
  failure summary. The filename must start with a lowercase letter,
  followed by up to 62 lowercase letters, digits, underscores or hyphens
  and then `.json`. QARE reserves `result.json`.

  Use a nonempty UTF-8 object with at most 32 levels of nesting. Keep
  both the output and the redacted record within 16 KiB. Use fixed field
  names and put sensitive values only in fields, never in their names.
  A missing, invalid, truncated or unsafe record leaves a successful
  command unverified. The verifier still decides whether the evidence
  supports the claim. A filtered suite needs stdout for its test report
  and cannot set `stdoutJson`.

  A suite that runs your project's own tests can take a filter, so one
  criterion runs one test. `filter` names the placeholder of the command that
  takes a test name or path, and `report` the machine-readable format the
  runner prints on stdout (`vitest-json`, `junit-xml` or `node-tap`), which
  the run reads to count what ran:

  ```yaml
  suites:
    - name: rspec
      command: "docker compose -p qare-{{run.id}} -f compose.qa.yaml exec -T web bundle exec rspec {{test}} --format RspecJunitFormatter"
      kind: command
      filter: test
      report: junit-xml
  ```

  The planner is told which suites take a filter, and plans a criterion about
  behaviour as a suite check naming the test that covers it
  (`{"kind":"flow","suite":"rspec","filter":"spec/models/invoice_spec.rb:12"}`)
  before it falls back to a grep of the source. The filter is one token, checked
  in code: letters, digits and `. _ / : * + ? ^ [ ] = , @ -`, not starting with
  `-`, not absolute and not climbing out with `..`. The command that runs is
  always the profile's, with that one token filled in. A run that ran no test,
  or whose report cannot be read, is unverified however it exited, since some
  runners exit 0 when a filter matches nothing. A filtered suite always needs a
  filter, so a ledger `suite:<name>` reference to one is unverified: declare a
  second suite without a filter for a whole-suite run.

  Every suite, whatever its `kind`, is shown to the planner as the flow check
  that runs it, with the command qare then runs, so a `kind: command` suite is
  never mistaken for a command check (#421). A plan that marks a criterion
  unplannable because "no suites are declared" while the profile declares some
  is corrected, then refused. One that marks a criterion unplannable while a
  suite takes a filter, without naming that suite, is asked once to say why
  none of its tests covers it; its second answer stands, since a criterion only
  a browser could show is rightly unplannable (#414).

- **The seed runs inside the booted service the same way.** The run executes
  `app.seed.command` once the app is healthy and before any check. It runs
  inside the run image, where your application's runtime is not, so a seed
  that needs the app's own code names the service:

  ```yaml
  app:
    seed: { command: "docker compose -p qare-{{run.id}} -f compose.qa.yaml exec -T web bin/rails db:seed:qa" }
  ```

  A seed that exits non-zero ends the run `blocked`, naming the command and
  its exit code, with `seed.log` in the evidence. `app.seed.timeout` bounds it
  (5m by default).

When the run ends, the pipeline takes its compose projects down, volumes
included. Images the stack built stay in the runner's cache.

### Signing in to an app that uses OIDC alone

A run's browser reaches the booted app on the port the stack publishes
(#424). An app that signs in only through an identity provider (OIDC) sends
that browser to the provider and back, and the app and the browser must both
reach the provider by one issuer URL. A provider outside the stack would need
credentials in the execute job, which holds none. Without help, such an app
can be checked only signed out.

There are two routes. The first runs the provider in the stack as a stub the
browser reaches (#454), so a flow goes through the real redirect and callback.
The second is a sign-in route the app serves only in its QA stack, which skips
the provider.

#### Through an identity provider in the stack

Run a stub provider as a service of the QA stack: a mock OIDC server, or a
small one of your own. Publish none of its ports, and declare it as a stub the
browser reaches with `browser: true`:

```yaml
# .qa/config.yml
app:
  boot: { compose: compose.qa.yaml, service: web }
  health: { http: "http://localhost:{{run.app_port}}/up", timeout: 120s }
  seed: { command: "true" }
stubs:
  - service: identity
    hosts: ["idp.qa.test"]
    ports: [9400]          # the port in the issuer URL; 80 when none is named
    browser: true          # the run's browser reaches it too, through the relay
    provided_by: { compose_service: idp }
visual: { widths: [1280], themes: [light] }
suites: []
```

```yaml
# compose.qa.yaml
services:
  web:
    build: .
    ports: ["127.0.0.1:${QARE_APP_PORT:-3000}:3000"]
    environment:
      OIDC_ISSUER: http://idp.qa.test:9400
    depends_on: [idp]
  idp:
    image: your-stub-provider   # answers http on 9400 as http://idp.qa.test:9400, and publishes no port
```

- **The app reaches the provider through the run's resolver**, as it does any
  stub: `idp.qa.test` is answered with the provider service's address, so the
  app reads the discovery document and exchanges each code on the stack's own
  network.
- **The browser reaches it through the relay.** The relay carries each port
  the stub names to the provider's service, and publishes it on `127.0.0.1`
  alone, on a free port the run picks the way it picks the app's, so two
  runs on one runner never share one. The browser of every flow resolves
  `idp.qa.test:9400` there. The
  browser still dials the URL the app gave it, so the provider sees
  `Host: idp.qa.test:9400` and its own issuer. Only the hosts and ports the
  stub names go to the relay; the browser looks up every other name as it
  did before.
- **The issuer is http.** The browser trusts no certificate a stub made for
  itself, so the stub answers http. An app that refuses an http issuer needs a
  setting its QA stack turns on. The app itself is on `localhost`, so its
  own cookies behave as they do in development.
- **Pick names nothing real answers.** `.test` is reserved for this. The
  provider must accept the app's redirect URI on `localhost` at any port,
  since the run publishes the app on a free one.
- **The stack must be contained.** An uncontained stack has no relay, so the
  browser cannot reach the stub, and the comment says why the stack was not
  contained. A `browser: true` stub whose `provided_by.compose_service` the
  stack does not run blocks the boot, naming both.

`QA.md` tells the planner how a flow signs in, and the planner follows the
browser to the provider and back, proving where it lands with `assertUrl`:

```json
{
  "kind": "flow",
  "name": "sign in through the stack's provider",
  "actions": [
    { "action": "open", "url": "/" },
    { "action": "click", "element": { "role": "link", "name": "Sign in" } },
    { "action": "assertText", "text": "QA identity provider" },
    { "action": "click", "element": { "role": "button", "name": "Continue as owner@qa.test" } },
    { "action": "assertUrl", "path": "/dashboard" },
    { "action": "assertText", "text": "Signed in as owner@qa.test" }
  ]
}
```

[`examples/oidc-app`](../examples/oidc-app) is an app that signs in only
through OpenID Connect, beside a stub provider in plain node that publishes
no port. qare's CI runs the pipeline's execute steps against it in the web
image, holds this flow and a signed-out one to passing, and checks that the
relay published the provider's port on loopback alone.

#### Through a QA-only sign-in route

The other route is a sign-in route the app serves only in its QA stack. It
sets a session for a user the seed planted, the way the provider's callback
would, and a flow opens it before it does anything that needs a signed-in
user. qare needs no change for it: the route is the app's, the switch is the
QA stack's compose file, and the profile tells the planner it is there.

Hold the route to these rules, because it signs anyone in who can reach it:

- It answers only when an environment variable that only `compose.qa.yaml`
  sets is there, here `QA_SIGN_IN=1`, and is a plain 404 otherwise. Nothing in
  the production image, its configuration or its deployment sets that
  variable, and one of the app's own tests proves the route is off by default.
- It signs in only users the seed planted for QA, by an identifier the seed
  chose, and refuses any other. It takes no password and no token, so the
  profile seeds no secret for it.
- It sits under a path no real route uses, here `/__qa/sign-in`, so a stray
  request in production fails loudly rather than reaching something real.

The profile needs no `app.login` and no `fixtures/` directory for it (#422):

```yaml
# .qa/config.yml
app:
  boot: { compose: compose.qa.yaml, service: web }
  health: { http: "http://localhost:8000/healthz", timeout: 120s }
  seed: { command: "docker compose -p qare-{{run.id}} -f compose.qa.yaml exec -T web python -m app.seed_qa" }
stubs: []
visual: { widths: [1280], themes: [light] }
suites: []
```

```yaml
# compose.qa.yaml
services:
  web:
    build: .
    ports: ["127.0.0.1:${QARE_APP_PORT:-8000}:8000"]
    environment:
      QA_SIGN_IN: "1"    # the QA-only sign-in route answers in this stack and nowhere else
```

`QA.md` tells the planner how a flow signs in:

```markdown
## Signing in

The app signs in only through OIDC, which a run cannot reach. In the QA stack,
open /__qa/sign-in?user=owner@qa.test first: it signs in the owner the seed
planted and lands on /dashboard. There is no password sign-in.
```

The planner then opens the route at the start of every flow that needs a
signed-in user, and can prove where it lands with `assertUrl` (#430):

```json
{
  "kind": "flow",
  "name": "the owner sees their portfolio",
  "actions": [
    { "action": "open", "url": "/__qa/sign-in?user=owner@qa.test" },
    { "action": "assertUrl", "path": "/dashboard" },
    { "action": "assertText", "text": "Portfolio" }
  ]
}
```

What this route does not check is the OIDC sign-in itself: the redirect to
the provider and the callback that turns its answer into a session. The
identity provider route above checks both; with this one, check them in the
app's own tests.

### The stack's egress is contained

A booted stack reaches nothing outside its declared stubs (#382). Before
anything of the stack starts, the run reads it as compose resolves it and
adds an override of its own:

- **Every network of the stack is internal.** Docker gives an internal
  network no route out, so no service of the stack reaches the internet,
  the runner's network or another run's stack. Every service also joins
  one more internal network, `qare-contained`, and stays on every network
  it was on, the implicit `default` of a service that declares none
  included (#408). A pinned `ipv4_address` and every other network setting
  are kept, so a stack that finds its services by static address and
  `extra_hosts` boots as it was written.
- **The run's resolver answers every name.** A resolver from the image the
  run is in (`qare cell egress-dns`) runs on `qare-contained`, and every
  service resolves through it. Your services still find each other by
  compose name. A host a stub declares (`stubs[].hosts`, `*.` for one label)
  is answered with the address of the service named in
  `provided_by.compose_service`, so the app dials the stub by the vendor's
  own host name and needs no configuration of its own for it. Any other name
  is answered that there is no such host, and recorded. The stub services
  start before the app, and the run hands the resolver their addresses as
  the daemon reports them (`docker inspect`), so the resolver needs no
  embedded DNS to find them (#408).
- **The relay publishes the ports.** Docker publishes no port of an
  internal network, so each port your compose file publishes moves to a
  relay (`qare cell egress-relay`), which publishes it on the same address
  and carries each connection to your service. The relay starts once the
  stack is up, and carries each port to the address the daemon reports for
  its service, never to its name, so it works on a daemon that answers no
  embedded DNS (#408). The health check, the checks, a seed or suite that
  execs into a service, and a contained command's gate reach the app
  exactly as before. A stub the profile marks `browser: true` gets relay
  ports of its own, on loopback, which the run's browser resolves the
  stub's hosts to (#454; see
  [Signing in to an app that uses OIDC alone](#signing-in-to-an-app-that-uses-oidc-alone)).

After the checks the run reads what the resolver recorded. Every name the
stack looked up that no stub declares refuses the run (`refused: missing
stub: <host>:unknown (dns)`), at the head or at the base, because stubs
merge first so the base boots against them too. The checks still run and
their outcomes stand; the comment lists each name, the stub issue step
files each one, and `result.json` records it under `egress` (and
`base.egress`, or `profiles[].egress` for a run over several apps). A record
the run cannot read keeps a run from passing: it is `blocked`.

What this does not record: a connection to a literal address looks up no
name, so the internal network refuses it and the record cannot list it.
Under `execute-vm: block` (#314) the runner's own record lists it, with
everything else that leaves the VM: see "The VM boundary" below. Inside the
VM, in execute and in main_execute alike (phase 6), the stack is contained
exactly as here, against the guest's daemon: the VM's allow list is a second
record, outside the first, and replaces nothing of it.

A stack is booted uncontained, and the comment says so with the reason,
when the run cannot hold it to this: no image is named to run the resolver
from (`QARE_IMAGE_REF`, which the execute step sets; a local `qare run`
outside the image has none), a service runs with `network_mode: host`, the
stack joins an external network, or it publishes a udp port or a port
range. The same holds when the daemon cannot give the run an address it
needs, a stub service's or the address of a service whose port the relay
carries, or the resolver cannot be handed the stub addresses (#408): the
run takes the stack it began to contain down and boots it as it is, so a
stack is never booted half contained. A stack that cannot be taken down
blocks the boot. A target profile boots nothing, so its comment says the
target's own egress was not contained by the run.

### The VM boundary

Under `execute-vm: block` (#314, [ADR-0014](decisions/adr-0014-execute-in-a-vm-on-hosted-runners.md))
the run executes inside a Firecracker VM on the runner, and the runner, outside
it, holds what leaves the VM to the allow list `qare boundary policy`
derives from the profile before the VM boots. It is in the evidence as
`policy.json`. The VM has one interface, a tap. From it:

- DNS reaches only `qare boundary dns`, which runs on the runner from the
  image the run is in. A name the list declares (exactly, or one label under
  a `*.` entry) is asked of the runner's own resolver, and the IPv4 addresses
  it resolves to are let through the firewall before they are handed out. An
  address in a private, loopback, link-local, metadata, benchmarking or
  multicast range is never handed out, whatever a name resolves to. Any other
  name, a stub's host, and every type but an address are answered with no
  such host or nothing, and never forwarded.
- A TCP connection reaches an address the resolver handed out, or one a
  profile declares as itself, and nothing else. UDP other than DNS, IPv6,
  the runner's own addresses and services, and a literal address no allowed
  name resolved to are dropped.
- On ports 80 and 443 the name is checked too (phase 5). An address is not
  a name: one CDN address serves many hosts, so by address alone a declared
  host's address would carry any name it serves. Every TCP connection on
  those two ports goes to a name proxy on the runner, in the resolver's
  process, which reads the `Host` header of a plain request or the server
  name of a TLS client hello, without opening TLS, and carries the bytes on
  only when the name is declared and the resolver handed out the address the
  connection was sent to for that name. Another name at a declared address
  is refused, and so is a connection that names no host (a TLS client hello
  with no server name, a request with no `Host` header), except one to an
  IPv4 address `outbound.hosts` or the target (`target.url`, `target.hosts`)
  declares as itself, since a connection to a bare address sends no name. A connection that ends having sent nothing is
  counted (`silent`) and carries nothing.
- A connection on any other port reaches only an address a declared host
  resolved to, and its name is not checked.
- Every lookup and every connection attempted, allowed or not, is recorded
  by the resolver and the firewall's own sets, on the runner, where the VM
  cannot write. After the VM stops, `qare boundary collect` writes the record
  as `boundary.json`, naming each connection with the names that led to its
  address, or as a literal address, and each connection on 80 and 443 with
  the name it asked for (`proxied`).

What the record does to the verdict follows the stack's own: each
undeclared destination refuses the whole run (`refused: undeclared
destination from the VM: exfil.example.net (dns)`, `203.0.113.7:4444 (tcp,
literal address)`, `104.20.23.154:443 (https, asked for example.org, which
the allow list does not declare)`, `104.20.23.154:80 (http, no Host
header)`, `IPv6 (3 packets)`), the checks keep their outcomes, and
the comment and the job summary list each one. A stub's host looked up
outside the stack is named as such, and the stub issue step does not file
it: the stub exists, and something outside the stack asked for the real
vendor. A record that is not whole (a resolver that died, and the name
proxy in its process with it, or a record at its bound) turns every proven
criterion unverified, so the run does not pass; a failure stays a failure.
A proxy that is not there carries nothing: a connection on 80 or 443 then
reaches nothing at all.

A build inside the VM never asks a registry: the images the stack names are
pulled on the runner and handed in, and a base a Dockerfile pins by digest
is read from them through a build context (`oci-layout://`) the compose boot
adds inside the VM. That is the one way a boot inside the VM differs from a
boot on the runner, and it changes nothing a profile says.

What it does not do: on ports other than 80 and 443 it decides by address,
so a declared host's address admits any name it serves there; on 80 and 443
it reads the name of a connection's first request or client hello, and what
follows on that connection (a later request, or anything inside the TLS it
carries) goes on unread; it never sees what travels to a declared host; and
anything inside the VM, the guest's own evidence included, is pull request
code's to change.

[`examples/boundary-app`](../examples/boundary-app) has a suite that, as root
in the guest, reaches its declared host and tries an undeclared name, a
stub's host, a literal address, the metadata and platform addresses, the
runner's own address, UDP and IPv6. qare's CI runs it inside the VM and holds
the run to a refusal that names each.
[`examples/outbound-app`](../examples/outbound-app) builds on a base pinned by
digest and fetches from the host its `outbound.hosts` declares, and
[`examples/target-site`](../examples/target-site) checks a public site: each
must give the same verdict on the runner and inside the VM, reaching its
declared hosts through the name proxy by name.
[`examples/names-app`](../examples/names-app) has a suite that reaches its
declared target by name over TLS and HTTP and a declared bare address over
TLS with no server name, and asks the target's own address for another name
the same provider serves there, over TLS and HTTP, and for no name at all.
Without the boundary those reach the provider; inside it qare's CI holds the
run to a refusal that names exactly those four.
[`examples/bare-target-app`](../examples/bare-target-app) has a target given as
a bare address, `1.1.1.1`, which its health check, its command check and its
suite reach with no server name and with no `Host` header, and a suite that
opens TLS with no server name to its declared name's address and to an
address no profile names. qare's CI and each release run it as a caller who
leaves `execute-vm` unset on a GitHub-hosted runner gets it, through the
pipeline's own step that chooses `block`, and hold the run to a refusal that
names exactly those two.

[`examples/egress-app`](../examples/egress-app) is a stack whose app reaches
its stub by the vendor's host name, tries a vendor no stub declares and a
literal address. qare's CI runs the pipeline's execute steps against it and
holds the run to a refusal that lists that vendor.

[`examples/pinned-app`](../examples/pinned-app) is a stack written for a
daemon with no embedded DNS: a default network with a subnet of its own, a
database and a stub pinned to addresses on it, and an app that declares no
network and finds both through `extra_hosts`. qare's CI boots it contained
through the pipeline's execute steps, seeds it, holds every check to
passing, and reads the live stack to show the relay and the resolver were
handed addresses, not service names.

#### Picking pinned addresses

A stack pinned to addresses (#408) names a range for its default network and
an address on it for each service the app dials. Docker refuses to create a
network whose range overlaps one it already holds, so two stacks that pin the
same range cannot be up on one daemon at once: two repositories sharing a
runner, or two runs of one repository.

- Pick each repository its own /24 inside `198.18.0.0/15`, the range set aside
  for benchmarking (RFC 2544), which no real host and no docker default pool
  uses. `examples/pinned-app` takes `198.18.89.0/24`. Keep a note of which
  repository holds which, in the runner's documentation or beside the runner
  pool's configuration.
- Keep the range off the daemon's own pools: `docker network inspect bridge`
  shows the default bridge's, and `default-address-pools` in the daemon's
  `daemon.json` lists the ranges compose draws from when nothing is pinned.
- A run boots one stack at a time on each side, so one range is enough for a
  repository. A criterion that boots an app of its own (a suite marked
  `isolated: true`, with `qare run --workers` above 1) brings up a second copy of the
  stack beside the shared one, and a pinned range cannot be in two places: run
  such a profile with one worker, or reach its services by name instead.

Before it starts a pinned stack, the run reads the ranges its compose files pin
and the ranges of every network on the daemon, and a clash blocks the boot
naming both (#417): "the compose file pins the network default to
198.18.89.0/24, which overlaps the network qare-…_default (198.18.89.0/24)
already on this docker daemon". A leftover stack holding the range is taken
down with `qare reap`; another repository's is a reason to pick another range.
When the daemon cannot be asked, the boot goes on, and compose's own refusal,
quoted in the comment (#412), says the same less precisely.

[`examples/crash-app`](../examples/crash-app) is a stack whose only service
looks up a database no stub declares, prints why it cannot go on, and exits
1 (#407). qare's CI boots it through the pipeline's execute steps and holds
the evidence to explaining that: the service's redacted log at
`<side>/services/web.log`, and a comment that names `web`, its exit code 1,
the line it printed and the name it looked up.

[`examples/compose-app`](../examples/compose-app) is a small profile of this
shape. qare's CI runs the pipeline's own execute steps against it on every
change, so this path is exercised and not only described.

### The base side: what runs there, and a prebuilt image

A profile that boots an app is checked at the base commit too, so a
criterion that worked there and fails now is reported as a regression
(#147). That costs a second build and boot. Two settings in `base` keep it
down:

```yaml
# .qa/config.yml
base:
  criteria: ledger                   # the default: see below
  image: ghcr.io/acme/app:{base}     # optional: run this image at the base instead of building it
```

**`base.criteria` defaults to `ledger`** (#381). With no `base.criteria`, the
base side runs only the criteria the ledger at the base carries as active,
which are the old behaviours a regression can be found in. This is less than
before, when the default was `all`: a criterion the base's ledger does not
carry yet (every criterion a pull request introduces, and every criterion of
a repository with no ledger) is no longer run at the base. It is reported
"not compared", with the default named in the reason, and a head failure of
it is not labelled a regression. The head still decides every outcome, and a
criterion whose check is decided against the base still runs there whatever
the ledger carries (a visual check, an accessibility audit, and a flow check
when `a11y.standing` audits every flow), so those outcomes are as before.
One verdict can change: a waiver does not cover a regression, so a waived
criterion that would have regressed failed the run before, and when the base
no longer runs it, the run ends `waived`. Set `base.criteria: all` for the
old behaviour. A profile that installs a build
(`client`) cannot read a ledger at the base, so its default stays `all`.

**`base.image`** names an image to run as the app's service on the base side
in place of building it there, usually one your own CI pushed for each
commit. `{base}` in it is replaced by the full base commit. It is read from
the profile the run is configured with, never from the model. The run pulls
it and reads its `org.opencontainers.image.revision` label, which
`docker/metadata-action` writes. The image is used only when that label is
the base commit. When the pull fails, the label is missing, or it names
another commit, the base side is built from the base tree as before, so a
wrong image never stands in for the base and a missing one costs only the
time it would have saved. `base.images` in the run's `result.json` names
each image offered, the digest it resolved to, the commit its label names,
and whether it was used, with the reason when it was not.

It works for both boot forms. For a compose boot the run adds an override
that sets the service's `image`, resets its `build` (`!reset`, which needs
compose 2.24 or later) and turns pulls off; the stack's other services are
still built. For a command boot the project the run writes names the image
in place of its build, so the image must hold the app as the build would:
the checkout at `/app` on top of `app.boot.image`. The head is always built
from the pull request.

**A base with no profile** (#419). The pull request that onboards a
repository adds `.qa/`, so its base revision has none and nothing runs
there: every criterion is reported "not compared", naming the missing
profile. The head still decides every outcome, with one rule for the
accessibility audits the planner adds on its own. An audit the planner
inferred, marked `inferred` because the criterion did not ask for it, has no
base audit to tell old violations from new ones, so its violations are
reported as advisory: counted under "advisory" in the comment's
Accessibility section, with the missing base named as the reason, and the
criterion decides on its other checks. An audit the criterion asked for
still decides as it would with any other missing base audit: violations at
a failing impact leave the criterion unverified, naming why. The planner's
mark holds only where the criterion's own words say nothing about
accessibility (accessible, WCAG, contrast, screen reader, keyboard, focus,
tap targets, alt text, ARIA), so a plan cannot relax an audit a criterion
asked for by calling it inferred. A standing audit, one the profile turns
on with `a11y.standing: true`, follows the same rule (#426): the profile that
turns it on is the change being onboarded, so its violations are advisory
unless the criterion's own words ask for accessibility. A base that has a profile and does not
boot is a different case: its audits stay unverified, because that base is a
fault and not an onboarding. The advisory outcome is not cached, so the next
run, with a profile at the base, compares as usual.

The plan job reads the base revision, because it holds the model key, so on
that pull request it once planned with no profile at all: no declared
suites, no app address (so no http check), no commands and no QA.md, while
execute and judge used the head's. Since #431 collect sees that the base has
no profile at the caller's `profile` path and exports the head's profile
directory from git objects, regular files only, as the `qa-pr-profile`
artifact. The plan job lays it at the same path and hands it to
`qare plan --pr-profile`, which reads it as data: it starts none of the
profile's host MCP servers, and the plan does not explore, because exploring
boots the base. The plan job's summary and the run comment say which
profile the plan read (the base's, the pull request's, or none). With a
profile at the base, nothing changes. ADR-0013 records the decision.

### The build cache

A booted app's images are built on fresh hosted runners with no layer
cache, at the base and at the head. `build-cache: 'true'` gives those builds
a buildx layer cache (#381), kept with `actions/cache`:

```yaml
    with:
      build-cache: 'true'
```

How it runs. execute and main_execute restore the newest cache under the key
`qare-build-cache-<runner os>-`, make a `docker-container` buildx builder of
their own on the runner (the runner's default `docker` driver cannot use a
local cache), and hand it to the run. The run asks compose which services build and writes an override
that reads each one's layers from the restored cache. main_execute also
exports the layers of its build, and saves them under a new key once the run
ends. A builder that will not start, or a compose that cannot list its
services, leaves the images to build with no cache: the cache saves time and
never gates a run.

Inside the VM (`execute-vm: block`, #314 phase 6) no builder is made on the
runner. The guest's own daemon builds, and its image store (containerd's,
Docker's default) reads and writes a local cache with the default driver.
The restored cache goes into the VM on the inputs disk, at its own path, and
the run reads it there. main_execute's guest writes the next one over a
directory of its scratch disk and, after the evidence, to a disk of its own.
Once the VM has stopped, `qare boundary cache` reads that disk on the runner
with no network, by the evidence's rules (regular files and directories
only, nothing outside `cache/`, no path twice, at most 8 GiB and 200,000
entries), into the directory the save step saves. A cache that is not
written, does not fit, or breaks a rule is named in the step summary and
nothing is saved; the run is unaffected. A pull request's run writes none
inside the VM either: it is handed no directory to write to.

Why the scope is safe. A cache a pull request could write would be read by
main or by another pull request, and execute runs the pull request's code.
So:

- Only main_execute saves the cache, and only on your default branch (a
  push, a schedule or a manual run of it). What it saves are layers of code
  that was merged.
- A pull request's execute only restores. GitHub lets a pull request's run
  restore its own ref's caches and its base branch's, and nothing in that
  run saves one, so what it reads was written on the default branch.
- execute owns the runner's docker (see "Profiles that boot an
  application"), so a pull request's code could reach the runner's cache
  token and write an entry itself. GitHub scopes that write to the pull
  request's own ref (`refs/pull/<n>/merge`), which only later runs of the
  same pull request restore. Main and every other pull request never see it.
  What it could poison is that pull request's own later runs, whose code it
  already controls, and its base side, which cannot raise a verdict.
- It holds no secrets: the jobs that write and read it hold none, and what it
  holds is image layers built from a checkout.
- No job that holds a secret or a token restores it (#305).

On compose that builds through bake, reading or exporting a cache in a
directory outside the build context needs a file system entitlement, so a
build handed a cache is run with `BUILDX_BAKE_ENTITLEMENTS_FS=0`, a pull
request's that only reads it as much as the main lane's. Releases before
#314's phase 6 did not give it to a pull request's build, so once main had
saved a cache bake refused to read it and the run was blocked. Off by default: a cache costs storage (10 GB
a repository on GitHub-hosted runners, the oldest entries evicted first) and
pays only for images that take long to build.

### Planning against the running base app

By default the planner reads the diff, the criteria and `QA.md`, and the
elements a flow acts on are its best reading of them. A profile can instead
have the planner look at the app first (#377):

```yaml
# .qa/config.yml
flavour: web       # the browser is in the web image
explore: base      # boot the base revision's app in the plan job and let the planner explore it
```

With `explore: base` the plan job does four more things. When `explore` is
absent or says `off`, nothing changes.

Exploration starts with the first pull request after the profile lands on
the base (#413). The plan job reads `explore` from the base revision, which
is the app it boots, so the pull request that adds the profile has no base
app to explore: its flows are planned from the diff. That run says so, in the
plan job's summary and in the comment ("Exploration: the profile asks the
planner to explore, but the base revision has no profile..."), rather than
turning exploration off without a word.

1. It boots the base revision's app from the base checkout, with the same
   recipe, stubs and seed the base side of a run uses. The prebuilt base
   image (`base.image`) and the build cache are never used here: the plan job
   holds the model key, and an image trusted by the label its pusher wrote
   does not belong beside it. The stack is contained as the execute job
   contains a run's (#382, #485): its networks are internal, the run's
   resolver answers the stub hosts the profile declares with their compose
   services and every other name with "no such host", and a relay carries
   the ports it publishes. This step is handed the runner's docker and exits
   once the app is up.
2. It starts a browser and the exploration server in a container of their
   own, with no docker access, on the runner's network.
3. It runs the planner as before, on the runner's network and pointed at that
   server. The planner can call `observe`, `snapshot` and `navigate`, and
   nothing else; `navigate` stays on the app. Every element a planned flow
   names carries the page it was read from (`"page": "/settings"`) and its
   path in that page's snapshot (`"at"`), and a plan naming an element the
   planner was never shown is corrected once and then marked unplannable.
   The app explored is the base, so a control the change renames is named by
   its new label with the label the snapshot showed beside it
   (`"renamedFrom": "Sign out"`); the plan step holds the old label to the
   snapshot and both labels to the diff, the head runs the new label, and
   the base clicks or types into the control by its old one (#504).
4. It removes the browser and takes the app down, and uploads what the boot,
   the seed and the server printed as the `exploration-logs` artifact,
   swept by the profile's redaction rules.

No step it adds is handed a secret, and the boot and the browser start before
the model key is written anywhere. A boot, seed or browser that fails stops
the plan job, naming the step, rather than planning blind. The runner needs
docker compose for it, as execute does for a booted app.

The explored app is contained or it is not booted at all (#485). A run that
cannot contain a stack (a service on `network_mode: host`, an external
network, a published UDP port or port range) boots it as it is and says so in
its evidence; beside the model key that is not allowed. Then the base app is
not booted, the flows are planned from the diff as with exploration off, and
the plan job's summary says why: "the base app was not explored: it could not
be contained, so it was not booted beside the model key (...)". A contained
boot says so in the summary too.

What it does trust: the base revision's own services run on the machine while
the planner holds the key, contained, so they reach only the stubs the
profile declares. That is code your repository already merged. Its images are
built in the boot step, before the key exists, with the network a build
always has. If the
base side's compose file reaches for something a pull request can write (an
image tag your pull request CI pushes, say), do not turn exploration on. The
reasoning is in [ADR-0011](decisions/adr-0011-explore-the-base-in-the-plan-job.md).

#### Behind a password sign-in

With `app.login`, exploration reaches the pages behind the app's password
sign-in (#488). The serve step reads the login role's email and password
from the profile's fixture, opens a second browser, and signs it in through
the app's own form: the form holding the page's only password field, on the
app's root or on the page its "Sign in" or "Log in" link opens. The planner
explores that browser, so the pages only a signed-in user reaches are the
ones it is shown. The first browser stays signed out, and the planner opens
a page in it with `navigate` and `"signedOut": true`, which is how it sees
the sign-in form a flow types into. `observe` says which browser a page is
in.

The fixture is a YAML mapping keyed by role, as `qare init` writes it. The
identifier is the entry's `email` (or `username`, or `login`):

```yaml
# .qa/fixtures/users.yml
owner:
  email: owner@taskboard.test
  password: owner-password-1
```

A planned flow still starts signed out, in a browser of its own. A flow that
acts on a signed-in page signs in first, through the elements a signed-out
snapshot of the form showed, and types the password with a `password`
action, which execute fills from the same fixture:

```json
{
  "kind": "flow",
  "name": "the owner exports their tasks",
  "actions": [
    { "action": "open", "url": "/signin" },
    { "action": "type", "element": { "role": "textbox", "name": "Email", "page": "/signin", "at": "document/main/form/textbox \"Email\"" }, "value": "owner@taskboard.test" },
    { "action": "password", "element": { "role": "textbox", "name": "Password", "page": "/signin", "at": "document/main/form/textbox \"Password\"" } },
    { "action": "click", "element": { "role": "button", "name": "Sign in", "page": "/signin", "at": "document/main/form/button \"Sign in\"" } },
    { "action": "open", "url": "/exports" },
    { "action": "click", "element": { "role": "button", "name": "Export my tasks", "page": "/exports", "at": "document/main/button \"Export my tasks\"" } }
  ]
}
```


The password never reaches the model. It is not in a tool result: the serve
step sweeps every answer of it, in case a page echoes it back. It is swept
from `QA.md` and the diff before the planner reads them, as the second
factor's secret is, so a `QA.md` that gives it for a flow to type still
works: the planner is told to use the `password` action instead. It is not
in the plan, the boot log, the serve log or the evidence. The serve step
reads it from the base profile, mounted read-only into its container, which
holds no secret of the pipeline's and no docker access.

When the serve step cannot sign in (the fixture gives the role no password,
the page has no password field it can find, or the form is still there once
submitted), the planner explores signed out, as before, and the plan job's
summary says why. A second factor is not typed while exploring: a profile
with `app.login.totp` is shown whatever page the app shows after the
password.

#### An API behind a token

A request to an API that takes a token is an http check that asks for the
login role's credential (#492). Give the role an `api_token` in the same
fixture entry; it is sent as `Authorization: Bearer <token>`, or as itself in
the header `api_header` names:

```yaml
# .qa/fixtures/users.yml
owner:
  email: owner@taskboard.test
  password: owner-password-1
  api_token: tb_qa_owner_token      # api_header: X-Api-Key sends it in that header instead
```

The check names `"credential": "login"` and never the token, which the run
reads from the fixture at execute and sweeps from QA.md, the diff, every
prompt and every evidence file, as it does the password:

```json
{ "kind": "http", "name": "an impossible date is refused", "method": "POST", "path": "/api/tasks",
  "headers": { "content-type": "application/json" }, "body": "{\"title\":\"Pay rent\",\"due_on\":\"2026-02-30\"}",
  "credential": "login", "expect": { "status": 422 } }
```

### Signing in on a target

Use [a named test role](SPEC.md#signing-in-to-a-deployed-target) to get to
the page you want to check. Put the role and references in the profile,
then set a GitHub Actions **variable** named `QARE_TARGET_FIXTURES` to
a JSON object. Its keys must match the references exactly. Its values
are nonempty strings for disposable QA accounts, readable by pull request
code. Never pass a secret or a provider credential here.

Add this input to the caller's existing `with` block for the reusable workflow.

```yaml
with:
  target-fixtures: ${{ vars.QARE_TARGET_FIXTURES }}
```

For the [editor example](../examples/target-login/.qa/config.yml), the
object has keys `QARE_FIXTURE_PASSWORD`, `QARE_FIXTURE_FACTOR` (the base32
seed) and `QARE_FIXTURE_TOKEN`. Only the execute steps on pull requests
and main receive it. Locally, set the referenced variables individually
in the environment of the runner, or set `QARE_TARGET_FIXTURES`. A nonempty
JSON input replaces individual variables. A malformed input supplies no
values. Look for the missing reference in the criterion's `unverified`
reason. Leave the input empty if your target needs no sign-in.

Try the complete flow from a QARE checkout with dependencies installed.

```sh
pnpm --filter ./packages/core build
node packages/core/node_modules/playwright-core/cli.js install --only-shell chromium
node scripts/target-login.mjs evidence-target-login
```

The CI Compose job runs this trial on a temporary loopback site. It checks
signed-out access, a real Chromium sign-in, the editor's saved draft and
an authenticated API request. In `compose-boot-evidence`, see
`evidence-target-login/checks/editor/0/actions.log` and
`evidence-target-login/checks/api/0/http.json`.

In the QARE web image, `node -- scripts/target-login.mjs` runs the same
trial from a read-only source checkout without a build. With no output
directory, it checks the evidence in a temporary directory, prints the
browser actions, saved draft heading, API statuses and sweep counts, then
removes the directory. Pass an output directory as above to test the
compiled package and retain the files.

### Choosing a target for one run

Use a reviewed [pool or preview template](SPEC.md#choosing-a-target-for-one-run)
for an app that is already running. If a separate job called `claim`
reserves the slot and outputs its name, add the dependency and forward
that name in your existing caller. Keep its other inputs and secrets.

```yaml
needs: claim
# In the job that calls the QARE pipeline
with:
  target-name: ${{ needs.claim.outputs.slot }}
```

Keep the reservation through execution and release it in the caller's
cleanup job even when verification stops. For a preview named by pull
request number, pass `target-name: pr-${{ github.event.pull_request.number }}`
on pull request events. For scheduled runs, provide a name that exists
for that event. No slot is claimed or released by QARE.

The pipeline passes the name to target exploration, planning, VM policy
and execution. A set requires an explicit name. The profile supplies the
URL, health path and extra hosts. A fixed target continues to use the
empty input.

For [deployment markers](SPEC.md#checking-the-deployment), the pipeline
compares a declared revision with the pull request head SHA or the commit
on main. Supply `expected-dataset` in `with` to require a particular seed.
The execute job checks both before running criteria. Target exploration
during planning still sees whatever the site serves at that time.

### Planning against a running target

A target profile (one with `target` or `targets` in place of `app`) boots
nothing, so there is no base app to explore. It can have the planner look at
the running target instead (#464):

```yaml
# .qa/config.yml
target:
  url: https://staging.example.com
  health: { http: /health, timeout: 30s }
  hosts: ["*.example-cdn.com"]
flavour: web       # the browser is in the web image
explore: target    # let the planner explore the running target before it plans
```

`explore: target` is the one exploring value a target profile takes, and
`explore: base` the one a booted profile takes; each is refused on the other
kind. Absent or `off`, a target profile plans as it always has: the planner
reads the diff, the criteria and `QA.md`, and nothing holds a flow's elements
to anything the target showed.

Turning it on changes four things:

1. The plan job names the target for the planner (`qare explore boot` on a
   target profile writes the target URL and its hosts, and boots nothing).
   That step runs with no docker access and no network, and nothing needs
   reaping after it.
2. A browser and the exploration server start in a container of their own,
   as for a base app, opened where the target URL points. A page is shown to
   the planner only while it stands on one of the target's hosts: its own
   host and those `target.hosts` lists, the same hosts a run holds a flow to.
   A page that redirects anywhere else is not snapshotted, and `navigate`
   stays on the target's own origin.
3. The planner explores before it plans, and every element a planned flow
   names must carry the page it was read from and its path in that page's
   snapshot, exactly as with `explore: base`. A flow that names an element
   the target never showed is corrected once; if the next answer still names
   one, that criterion is marked unplannable with the reason, and the other
   criteria planned beside it keep their plans. An unplannable criterion
   leaves a blocked verdict green, so a criterion asking for a flow the target
   cannot show (an example app's sign-in against a public site, say) is
   reported as unplannable instead of running and failing there.
4. The plan runs one batch at a time, because every batch explores the same
   browser page.

The target must be reachable from the runner that plans, as it is from the
one that executes. Name it by the URL it answers on: `navigate` stays on the
origin of `target.url`, so a target whose URL redirects to another host is
explored on its first page only. A target that does not load stops the plan job at the
serve step, by name, rather than planning blind. Nothing about the target
needs a secret, and no step that exploring adds is handed one.

## Profiles that install a build

A desktop application is not booted: it is a build that qare installs,
launches and removes again. The profile names the build as an artefact, for
the head and, when you want regressions found, for the base:

```yaml
# .qa/config.yml
client:
  driver: electron
  args: [--no-sandbox]
  artefact:
    kind: archive                           # a tar; or `directory` for an unpacked build
    executable: my-app/my-app               # inside the installed artefact
    head: { path: qare-artefacts/head.tar } # from the repository root
    base: { path: qare-artefacts/base.tar } # optional: gives the run its base side
  health: { timeout: 30s }                  # how long the first window may take
flavour: web
```

Building is your pipeline's step, not qare's: execute runs in the qare image,
which carries no toolchain of yours, and it reaches nothing outside the run.
So a job of your workflow builds the artefacts and uploads them as one
artifact, and the pipeline is told its name. execute downloads the artifact
into `qare-artefacts/` at the repository root, whatever the artifact is named (the checkout must not carry a path of that name), which is where the
profile's paths above find it:

```yaml
name: QARE
on:
  pull_request:
jobs:
  qare:
    needs: build
    permissions:
      actions: read
      checks: write
      contents: write
      issues: write
      pull-requests: write
    uses: ViviDynamics/qare/.github/workflows/pipeline.yml@2026.10.53
    with:
      qare-ref: '2026.10.53'
      nare-model: gpt-4.1-mini
      artefacts: qare-artefacts
    secrets:
      model-key: ${{ secrets.OPENAI_API_KEY }}
  build:
    runs-on: ubuntu-latest
    # This job runs pull request code: give it no secret.
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - run: make package && mkdir -p qare-artefacts && cp out/my-app.tar qare-artefacts/head.tar
      # The build of the base: whatever your pipeline already keeps for the
      # default branch, fetched here, or built here from the base commit.
      - run: make fetch-base-build && cp out/base/my-app.tar qare-artefacts/base.tar
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: qare-artefacts
          path: qare-artefacts/
```

The run then provisions each side: it takes the artefact that is there (a
base build that already exists is installed as it is, with no checkout of the
base and nothing rebuilt), installs it into a directory of its own, launches
it once to prove it comes up, runs the plan against it, and removes it. Each
side's `provision.log` in the evidence says what was installed, by the hash
of the file, and that it was removed. qare cannot tell which revision a
prebuilt file was built from: the job that produced it vouches for that.

A provisioning that fails is `blocked`, never a failed criterion: an artefact
that is not there, will not install, or does not come up stops the run with a
reason that names the artefact, and the log is attached. A base artefact that
cannot be provisioned never blocks the head: the base is reported as not
checked, naming the artefact, and every criterion as not compared.

`client.artefact.<side>.build` names a command that produces a side's
artefact when it is not there. It is spawned with no shell, in the tree of
its side, and told where to write in `QARE_ARTEFACT`. It runs where the run
does, so it is of use to `qare run` on a host that has your toolchain, and
rarely inside the pipeline's image.

`client.executable`, the earlier shape, still names a build that is already
unpacked in the checkout and is launched in place, one side only.

[`examples/electron-app`](../examples/electron-app) carries a profile of this
shape (`profiles/desktop-provisioned`). qare's CI packages a base and a head
build of it and runs the pipeline's own execute step against them on every
change (`scripts/client-provision.sh`), on the runner and, in the `vm-image`
job and each release's `vm-check`, inside the VM under `execute-vm: block`.
The `artefacts` input itself is a plain artifact download and is not
exercised there.

Under `execute-vm: block` (#314, phase 6) nothing here changes for the
profile. `qare-artefacts/` is in the checkout, so it reaches the guest on the
inputs disk with the rest of the workspace; each side is installed, launched
and driven in a cell the guest's own daemon makes, and `client.hosts` joins
the VM's allow list, so what the cell's gate lets the build reach can also
leave the VM.

The download is not only for a client build: whatever lands in
`qare-artefacts/` is part of the checkout the run's checks read. qare's own
QARE workflow uses it to run its unit tests (#523): a `build` job installs
and builds the pull request's workspace and uploads it as one tar with a
manifest of the sources it was built from, and the profile's contained
`unit-test` command unpacks it in the command cell, holds it to the
checkout's files and runs one vitest file. The build job also adds static
`jq` and `git` to the tar (#548), each pinned by version and checked against
the SHA-256 committed in `.qa/checks/static-tools.sha256` (jq is the jq
project's release binary; git is built static from its kernel.org source),
and the command puts them first on the tests' PATH. The executing job still installs
nothing and reaches nothing outside the run. qare's own caller leaves
`execute-vm` unset, so on its GitHub-hosted runner the build reaches the
guest in the workspace and the command cell unpacks it inside the VM
(#314, phase 6); its profile declares no host beyond its target's, since
nothing in the cell reaches the network. When there is no build, or the
file needs a program neither the image nor the build carries (docker, npm, pnpm), the command runs no test and
exits 77, its `notRunExit`: the criterion is unverified and execute warns of
it on a green job (see "A check that ran nothing").

## Profiles whose application sends mail

A mail check reads from the source the profile declares, and locally that is
a catcher in the stack. The stack provides it, like any other stub:

```yaml
# compose.qa.yaml
services:
  web:
    ports: ["127.0.0.1:${QARE_APP_PORT:-3000}:3000"]
    environment: { SMTP_HOST: mailpit, SMTP_PORT: "1025" }
  mailpit:
    image: axllent/mailpit:v1.27
    environment: { MP_WEBROOT: mailpit }
```

```yaml
# .qa/config.yml
mail:
  source: { kind: mailpit, url: "http://localhost:{{run.app_port}}/mailpit" }
```

The compose fragment starts the catcher; it does not route to it. The profile
above reads the catcher under `/mailpit` on the app's port, so something on
that port has to pass `/mailpit` on to `mailpit:8025`: a rule in the reverse
proxy in front of the app, or a few lines in the app's QA build.
[`examples/mail-app/server.mjs`](../examples/mail-app/server.mjs) does it in
one function. Without that rule `/mailpit` reaches the application, and every
mail check is `unverified`, naming the catcher it could not read.

- **One port per run.** qare mints one host port for a run. Serve the catcher's
  web interface behind the app's own port, with the proxy rule described
  above, and every run has a catcher of its own. A catcher
  published on a fixed port of its own is shared by every run on the runner,
  the base side included.
- **Mint the address.** Sign up, invite and reset with `{{run.mail_address}}`.
  Each run waits at its own address, so runs that do share a source never read
  each other's mail, and the run deletes what it was sent when it finishes.
  One shared inbox cannot offer either.
- **A domain for test mail.** A source that only receives for a real domain
  takes `mail.domain`, and addresses are minted on it. Give test mail a
  subdomain of its own (`qa-mail.example.com`), apart from the mail people
  read.
- **Never a person's mailbox.** A mail source is read, searched and deleted
  from by a machine. Point it at nothing a person depends on.
- **The sending check goes first.** In a criterion, the check that makes the
  app send comes before the mail check. Only a message that arrives after the
  criterion started is read.

[`examples/mail-app`](../examples/mail-app) is a profile of this shape, with
an app that sends over SMTP. qare's CI runs the pipeline's own execute steps
against it, reads the message from a real Mailpit, and then runs two waits at
once on one catcher.

Reading a real provider's mailbox on a deployed environment is not built yet
(#217). Its credentials could not live in execute, which runs pull request
code and holds no secret.

## Text messages in a Compose stack

For a sign-in or notification sent by SMS, see the
[working example](../examples/sms-app) and [check contract](SPEC.md#sms-checks).
Point the app's messaging client at the in-stack sender endpoint. Configure
a `catcher` source under the app's loopback port and a synthetic number range.
Use `{{run.sms_number}}` in the sending flow, then an `sms` check named
`signin` with `code: {}`, then `{{sms.signin.code}}` in the next flow.
The Compose CI job runs that sequence in Chromium, verifies the dashboard
and checks the receipt and deletion count. It needs no provider account.
Real provider access on a deployed target remains separate work with #217.

## Your own runners

qare's rule is that secrets never share a machine with pull request code.
On GitHub-hosted runners every job gets a fresh machine, so the rule holds
by construction. A runner that outlives its job is different: execute runs
the pull request's code with the runner's docker daemon in reach, and
whoever can ask a docker daemon for a container owns the machine it runs on.
The container the run executes in is not a sandbox. Whatever the pull
request leaves behind, as root, is still there when a later plan or judge
job, holding the model key or a token that can write, lands on the same
machine. Why execute is handed the daemon anyway, and what was weighed, is
recorded in
[ADR-0005](./decisions/adr-0005-execute-docker-access.md).

On a self-hosted runner, execute and main_execute stop before any checkout
unless you choose one of these two options. This applies to private
repositories too; `self-hosted: allow` only supplies the independent public
repository opt-in. The refusal names `execute-runs-on` and
`ephemeral-runners`. GitHub-hosted runs are unchanged.

- **A dedicated execute pool.** Set `execute-runs-on` to labels different
  from `runs-on`. No other qare job, and no other workflow that holds
  secrets, may schedule onto that pool. Use disjoint pool labels on both
  sides, not a broad selector that also matches execute's runners:

  ```yaml
      runs-on: '["self-hosted", "qare-trusted"]'
      execute-runs-on: '["self-hosted", "qare-execute"]'
  ```

  On Kubernetes this is a separate runner scale set, with its own docker
  daemon and no volume shared with the trusted pool. A docker-in-docker
  sidecar per pod gives the daemon that lifetime; a mounted node docker
  socket does not. qare compares selectors as case-insensitive label sets,
  so whitespace, ordering, duplicate labels and single-label array syntax
  cannot disguise the same pool. Different labels are a declaration of
  isolation, not proof that infrastructure keeps the pools disjoint.

- **Fresh runners for every job.** Set `ephemeral-runners: 'true'` alongside
  `runs-on`. The declaration means one job per runner (`--ephemeral`, or
  ARC's one-job-per-runner-pod lifecycle), the machine or pod deleted after
  that job, and a docker daemon that lives and dies with it. No persistent
  volume, host path, shared build cache, or node docker socket may be
  mounted. The pod's service account must reach nothing in the cluster.

  ```yaml
      runs-on: '["self-hosted", "qare-ephemeral"]'
      ephemeral-runners: 'true'
  ```

  qare records `environment.host.ephemeralRunners: true` in `result.json`
  and names it as a caller declaration in posted evidence. It has not
  inspected whether the runner was fresh or destroyed afterwards. Only
  the exact string `true` declares this; empty or `false` still requires
  a separate execute pool.

A single pool of long-lived runners for all jobs now refuses execution.
Consumers must supply one of these inputs before upgrading. A pod that
mounts the node's docker socket or storage shared with trusted jobs meets
neither option, even when the runner process itself is ephemeral.

Inside each job the boundary holds either way: execute's checkout leaves no
token on disk, plan's checkout leaves none either, and the model key is
handed to the planner and the verifier in a file outside the workspace that
is removed when the step ends.

### A public repository stays on hosted runners

A public repository's pull requests are written by people you have not met,
and a runner that outlives its job keeps whatever one of them left on it. So
for a public repository the pipeline does not run on a self-hosted runner:
collect, plan and execute each stop at their first step, before anything of
the pull request is checked out onto the machine. The job fails, its summary
gives the reason, and the report job posts that the run was not evaluated,
naming the step:

> this repository is public and the run landed on a self-hosted runner: a
> public repository keeps its runs on GitHub-hosted runners, because a runner
> that outlives its job keeps whatever a pull request left on it; to use your
> own capacity anyway, opt in with the pipeline input self-hosted: allow

Self-hosted capacity is opt in. If your runners are made for one job and
destroyed after it, or you accept the risk, say so beside the labels:

```yaml
    with:
      runs-on: '["self-hosted", "linux", "x64"]'
      self-hosted: allow
      ephemeral-runners: 'true'
```

The rule reads three facts: what GitHub Actions says the runner is
(`RUNNER_ENVIRONMENT`), the repository's visibility, and this input. A
private repository needs no public-repository opt-in, but self-hosted
execute still requires an isolated pool or the ephemeral declaration.

`qare run` holds the same rule itself, in the same words, and execute hands
it the same three facts. So a `qare run` you start in a workflow of your own
is covered when you tell it them: `QARE_REPOSITORY_VISIBILITY=public` on a
self-hosted runner ends `refused` (`refused: placement: ...`), with nothing
provisioned, unless `QARE_SELF_HOSTED=allow`. By then your workflow has
already checked the pull request out, which is why the pipeline's own guard
comes before its checkout.

## Where a run can execute

Some applications cannot run anywhere. A simulator needs macOS, an emulator
needs hardware virtualisation, a phone needs to be attached. A profile says
what it requires of the host, and a run on a host that does not have it is
refused before anything is provisioned, naming what is missing:

```yaml
# .qa/config.yml
requires:
  os: macos              # linux, macos or windows
  virtualisation: true   # hardware virtualisation, which an emulator needs
  devices: [android]     # an attached device of each kind
```

Every key is optional, and a profile that says nothing requires nothing
beyond what its shape implies: a client build that runs contained requires a
host that can make its cell, and one that opts out
(`client.egress: uncontained`) requires a display. Those two are the same
requirement table, so they are refused the same way.

On a host that is short, the run's verdict is `refused` and every criterion
is `unverified` with the reason, for example:

> refused: unmet requirement: a macos host (requires.os): this host is linux.
> Nothing was provisioned.

Everything that is missing is named at once. `refused` is not a fault in the
change, so the check run is neutral and execute stays green; the fix is where
the run is placed. `qare doctor --profile .qa` holds a host to the same table
before a run does.

What this does and does not cover today:

- The pipeline's execute job runs in the qare image, which is a Linux
  container. Inside it the host is Linux whatever the runner is, so in the
  pipeline a profile that requires macOS or Windows is always refused, by
  name, and no choice of `runs-on` changes that yet. Such a profile runs
  where `qare run` is started on that host itself. Prepared macOS and Windows
  hosts for the pipeline are their own work (#90).
- Hardware virtualisation is detected on Linux, as a `/dev/kvm` the run's
  user can open. The pipeline does not hand `/dev/kvm` to the run's container
  yet, because no driver uses it (#73), so `requires.virtualisation` is unmet
  there.
- An attached device is a physical Android device that `adb devices` lists as
  `device`. An emulator is not counted: it is what `virtualisation` is for.
  iOS devices arrive with their driver (#74), and until then `ios` is refused
  when the profile loads.
- Nothing here claims, resets or shares a device between runs (#77).

The evidence says where a result came from. `result.json` records the host
kind under `environment.host` (operating system, architecture, whether
hardware virtualisation is usable, and `github-hosted` or `self-hosted` when
the run was on a runner), on each side of a two-sided run, and what the
profile required under `requirements`. The comment says both:

> Executed in a container on a linux x64 host, a GitHub-hosted runner, with
> qare (its version), node (its version), nare contract 4.

## Advisory UX review

Some problems a change introduces are judgement calls no criterion states: a
field with no label, an error message that helps nobody, wording that does
not match the screens around it. When a run's flows drove pages, judge asks a
model to read what the run saw of them (the action logs, the accessibility
snapshots and the audit records, not the pixels) and to say what a person
might trip over. What it reports is advisory: it appears in a section of its
own in the comment and under `advisory` in `judged-result.json`, and it is
never part of the verdict. The verdict, the check run and the exit codes are
computed before the reviewer is asked, and a reviewer that fails to answer
changes nothing but that section.

It is on by default and costs one more model call on a run that has screens;
a run with none makes no call. The profile turns it off, or gives it the
rules your screens are held to:

```yaml
ux:
  review: false
  rules:
    - Buttons are sentence case.
    - An error message says what went wrong and what to do next.
```

Each finding has an id. Two replies on the pull request act on one, each
written as the first line of a comment:

- `/qa-dismiss <id>` records that the finding is not to be raised again on
  that pull request. The next run's reviewer is told what was dismissed, and
  a finding with the same identity (the same screen, category and element)
  is dropped in code.
- `/qa-promote <id>` files the finding as an issue: what was seen, why it
  matters, the screen, its screenshot, and a link back to the pull request.
  qare files no issue unless asked.

qare answers each reply once, in a comment that is also its record. It acts
only on a reply from an owner, a member or a collaborator of the repository,
and reads findings only from its own comment.

Already recorded dismissals are read with collect's configured identity and
handed to the reviewer. New replies are carried out after judging, in publish,
before it replaces the previous evidence comment. Newly dismissed findings
are suppressed in both the visible advisory section and its embedded data;
criteria and the verdict stay as judged. Unread records or a failed reply
sweep are named; they never become an invented successful empty context.

A reply is carried out after judging by the next run on that pull request.
To have it carried out at once, let the caller listen for comments:

```yaml
on:
  pull_request:
  issue_comment:
    types: [created]
```

With that trigger a new comment starts a run in which only the `advisory`
job can run, and only when the comment opens with one of the two commands on
a pull request; every other comment starts a run whose jobs all skip. If
your caller sets a `concurrency` group on `github.ref`, give a comment's run
a group of its own, as the larger caller above does: on a comment the ref is
the default branch, and a shared group would let one comment cancel another
run.

## Findings on main

A run against your default branch has no pull request to comment on. With the
main lane on, the pipeline makes that run and `qare-action main-findings`
files what it found as issues instead: one per problem, commented on while it
still fails, closed when a run proves the criterion again. See "Findings on
main" in [SPEC.md](./SPEC.md) for what an issue says and whom it mentions.

The lane is off until you turn it on, and when you turn it on it is a dry
run: it reads, prints the issues it would open and whom it would mention, and
writes nothing. Start there:

```yaml
name: QARE
on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: '23 5 * * *'
  workflow_dispatch:
jobs:
  qare:
    permissions:
      actions: read
      checks: write
      contents: write
      issues: write
      pull-requests: write
    uses: ViviDynamics/qare/.github/workflows/pipeline.yml@2026.10.53
    with:
      qare-ref: '2026.10.53'
      nare-model: gpt-4.1-mini
      main-lane: 'true'
    secrets:
      model-key: ${{ secrets.OPENAI_API_KEY }}
```

The triggers are yours: a `push` to the default branch checks every merge, a
`schedule` checks at a fixed hour whatever merged, and `workflow_dispatch`
lets you start one by hand. Any of the three starts the lane, and only for
the default branch: a pull request, a comment, a tag or another branch starts
none of it. A push trigger with no `paths` filter also runs requeue (see
"Triggers"), which is harmless without stubs. If your workflow has a
`concurrency` group that cancels in progress, a second merge cancels the run
of the first; the newer revision is the one worth checking.

### What the lane does

| Job | Holds | What it does |
| --- | --- | --- |
| main_collect | the GitHub token | Reads the ledger at the revision, with the published core image, and writes the plan from the checks the ledger records. No model is asked. |
| main_execute | nothing | Boots the app and runs the plan, as execute does. It is the only job that runs your repository's code. |
| main_judge | the model key | The verifier reads the evidence, told that no change is under review, and uploads its recorded result. |
| main_publish | a fresh GitHub identity token | `main-findings` files from the judged result, or on a dry run prints. |

There is no planning step and no model plans on main. The ledger already
says which suite proves each criterion, so the plan is read out of it by
`qare ledger plan`, and what ran on Tuesday is what runs on Wednesday.

A failed verdict leaves main_execute red, as it does on a pull request, and
main_judge still verifies it and main_publish reports it. What a dry run would
have filed is in main_publish's job summary and in `main-findings.txt` in the
`main-publish-artifacts` artifact: for each issue it would open, the title, the
labels and the body, mentions and all. It opens with what the run amounted
to (the verdict, and how many criteria were proven, failed and left
unverified) and names each unverified criterion with its reason, so "nothing
to file" never reads as "everything passed".

### What your ledger must hold

The lane runs what the ledger records and nothing else. For it to have
something to run:

- `<profile>/ledger.json` exists on the default branch (`.qa/ledger.json`
  with the default profile). It is the ledger's own file, with its integrity
  digest and its history: write it with `qare ingest` and `qare-action
  ingest-deliver`, which open a pull request, or with `qare ledger import`
  from a draft, never by hand. A ledger that fails its integrity check stops
  the lane red.
- At least one entry has `status` `active`. `proposed` entries are not run:
  nothing has proven them, so a failure of one is not a finding on main.
- Each of those entries has a `checks` reference of the form `suite:<name>`,
  naming a suite in the profile's `suites`. That suite's command is what
  runs. An entry whose checks name no suite is reported unverified with that
  reason, and files nothing.
- Each entry has a `text`: it is what the verifier is asked about and what
  an issue quotes.

A ledger with no `active` entry, or no ledger, is not an error: main_collect
says there is nothing to run and the other two jobs skip.

The lane never writes the ledger. For an issue to say when a criterion last
passed and blame the changes since, a pass has to be recorded somewhere: see
"Regressions" below. Without a recorded pass a failure is filed as
`qa-failure`, for the profile's fallback, and never called a regression.

### Regressions: recording what a run proved

Pass `main-lane-record-passes: 'true'` and each run of the lane records what
it proved. From then on a failure of a criterion that has a recorded pass is
a `qa-regression` issue: it names the run, the revision and the time the
criterion last passed, lists the commits and pull requests since, and
mentions their authors.

```yaml
    with:
      main-lane: 'true'
      main-lane-dry-run: 'false'
      main-lane-record-passes: 'true'
```

What is recorded, where, and by what:

- **Where.** One file, `passes/main.json`, on the orphan `qa-assets` branch,
  beside the screenshots and the run metrics. A repository with several
  profiles has one record for each, so one profile's run never drops
  another's passes: a profile other than `.qa` keeps its own at
  `passes/profiles/<its directory>/main.json`. Each run that proves something
  adds one commit carrying the whole record, so the branch's history is the
  record's history. The ledger and your default branch are never written,
  and nothing lands as a commit your build would react to: filter your
  `push` triggers to your default branch, as "Triggers" says.
- **What.** For each `active` criterion the judged result proved: the
  revision, when it was committed, the run, and a digest of the ledger entry
  that was proven. A criterion that failed keeps the pass it had, which is
  the revision the changes are counted from: the commits your default
  branch has that the passing revision does not, as the history has them,
  whatever their dates. Runs do not always finish in the order their
  revisions landed, so both sides ask the history. A run leaves untouched
  every recorded pass of a revision that is ahead of its own (it neither
  replaces nor drops it, and says so), and a failure is a regression only
  against a pass of an earlier revision. A pass recorded for a later
  revision, for the very revision that now fails (the same revision run
  again: nothing landed in between to blame), or for one rewritten out of
  the branch, is no last pass for that run; the next run that proves the criterion replaces a pass of a
  rewritten revision. A pass of a criterion the ledger no longer carries is
  dropped by the next run that is not behind it. The order a criterion's
  checks are listed in is no part of its wording. The issue also says when
  the pass was recorded. If a criterion's text, proof or
  checks change in the ledger, its pass no longer stands until a run proves
  the new wording.
- **By what.** main_publish's filing step, after everything is filed. It holds
  the identity, runs nothing from your repository, and decides a pass in
  code from the judged result and the ledger. main_execute holds no token
  and cannot write it. The verifier can only take a pass away. A pull
  request cannot reach it: the lane does not run on one.
- **On a dry run** nothing is recorded. The dry run says which criteria it
  would record a pass for, and which it would leave because a later
  revision already holds their pass: it asks the history what a real run
  would, and like a real run it stops when GitHub cannot say when the
  checked revision was committed.
- **Permissions.** main_publish declares `contents: write` for this one push.
  The calling job already grants it in the ceiling above, so a caller adds
  nothing. A caller that had narrowed its ceiling to `contents: read` must
  grant `contents: write` again, or no run of the workflow starts.
- **If the record cannot be read** the filing step stops by name before it
  files or writes anything. Restore the file from the branch's history, or
  remove it to start the record again. The same holds when no record is
  found and the identity qare posts as cannot read the revision the run
  checked: GitHub answers alike for a file that is not there and for
  contents an identity may not read, so "no record" is believed only from an
  identity that can read the repository. An App or a token you pass needs
  read access to Contents (see "GitHub identity").

The record is as trustworthy as the `qa-assets` branch: whoever can push to
it can write a pass. A false pass cannot make a criterion pass or close an
issue; it can make a failure read as a regression and name the authors of
the changes since. Protect the branch if that matters to you.

The first failure after you turn this on is a regression only if a run
recorded a pass before it. Turn it on while the lane is green.

### Filing for real

When you have read a dry run:

1. Name who hears of a finding nobody can be blamed for, in the profile:

   ```yaml
   findings:
     fallback:                 # people and teams, in any mix; each is mentioned
       - acme/qa-leads
       - acme/platform
     bots: [release-robot]     # an orchestrator that opens pull requests with a person's token
   ```

   One name alone still loads, as a list of one (`fallback: acme/qa-leads`).
   Each entry is a GitHub login or `org/team`, with or without the at sign. A
   profile is refused, naming the entry, for an entry that is neither, an
   empty list, the same handle twice, or more than ten names. A dry run
   prints every name it would mention.

2. Pass `main-lane-dry-run: 'false'`. Only that exact word files; anything
   else is a dry run.

3. Pass `main-lane-record-passes: 'true'` if a failure should be traced to
   the change that caused it: see "Regressions" above.

The labels `qa-regression`, `qa-environment` and `qa-failure` are created by
GitHub the first time an issue carries one.

### Not in the lane yet

- Screenshots: an issue links the run's evidence artifact, and nothing is
  pushed to `qa-assets`.
- A client profile's `artefacts`: the lane downloads no build.
- Run metrics: a run on main records none.
- The advisory UX review: its findings ride a pull request's comment, and a
  run on main has none, so main_judge does not ask for it (`qare judge
  --no-advisory`) and spends no model turn on it.

### The command itself

The lane calls `qare-action main-findings` for you. To call it from a job of
your own that already has a judged result of a run on your default branch:

```yaml
      - name: File what the run on main found
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          QARE_APP_ID: ${{ secrets.QARE_APP_ID }}
          QARE_APP_PRIVATE_KEY: ${{ secrets.QARE_APP_PRIVATE_KEY }}
          QARE_GITHUB_TOKEN: ${{ secrets.QARE_GITHUB_TOKEN }}
        run: |
          node qare/packages/action/dist/index.js main-findings \
            --result judged-result.json --ledger .qa --profile .qa \
            --sha "${{ github.sha }}" --repository "${{ github.repository }}" \
            --run-url "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}"
```

| Flag | What it is |
| --- | --- |
| `--result` | The judged result of the run on `main`. Required. |
| `--ledger` | The ledger directory: when each criterion last passed, its text and its checks. Required. |
| `--sha` | The 40 character commit the run checked. Required. |
| `--profile` | The profile directory: `findings.fallback`, `findings.bots` and the `redact` rules. Without it nobody is a fallback and only the built-in rules redact. |
| `--evidence` | The run's evidence directory. Given, the failing criteria's screenshots are pushed to `qa-assets` and linked. |
| `--run-url`, `--artifact-url` | Links the issue carries. Each must be an https URL. |
| `--dry-run true` | Reads, writes nothing, and prints what a real run would open, comment on, reopen or close, and whom it would mention, with the title, the labels and the body of each issue it would open. Run it first. |
| `--record-passes true` | Records what the run proved, in `passes/main.json` on the `qa-assets` branch, after filing: see "Regressions" above. Only the exact word records, and a dry run only says what it would record. |
| `--branch` | The branch the record of passes is read from and written to, and screenshots are pushed to. `qa-assets` when left out. |
| `--passes-profile` | The profile directory whose record of passes this is, for a repository with several profiles. Left out, or `.qa`, it is `passes/main.json`; any other is `passes/profiles/<directory>/main.json`. |

The command reads the record of passes on every run, whether or not it
records, because that record is what makes a failure a regression. So the
identity it runs as must be able to read the repository's contents: when no
record is found and the identity cannot read the checked revision either,
the command stops rather than file a regression as a plain failure.

The job needs `issues: write` to file, `pull-requests: read` and `contents:
read` to read the record and the range, and `contents: write` only when
`--record-passes` writes the record or `--evidence` pushes screenshots. It
is a judge-side step: give it the identity and nothing that
runs repository code (rule 7).

## Fleet report

With qare in several repositories, `qare-action fleet-report` puts them on one
page (#151). It reads what each repository already publishes, through
GitHub's API, and publishes in the repository it runs in. There is no server
and no state of its own.

What it reads from each listed repository, and writes nothing there:

| Read | From | Becomes |
| --- | --- | --- |
| The ledger | `<ledger>/ledger.json` on the branch the config names, with `<ledger>/sweep.json` for the repository's own stale thresholds | ledger size, coverage, stale criteria and unverified criteria |
| Main passes | `passes/main.json` on `qa-assets`, or `passes/profiles/<ledger>/main.json` for a custom profile | current evidence for matching entries |
| Run records | `metrics/**.json` on the `qa-assets` branch (#51) | the latest runs, newest first: verdict, pull request, how the criteria came out; with a window, the proven-or-failed rate over it (#465) |
| Issues qare filed | open issues labelled `qa-regression`, `qa-environment`, `qa-failure` (#154), read from the issue listing so one filed a moment ago is there | open regressions and the rest, by number and title |

The repositories are listed in a JSON file:

```json
{
  "repositories": ["acme/web", { "repository": "acme/api", "branch": "trunk", "ledger": "qa" }],
  "runs": 5
}
```

`branch` defaults to `main`, `ledger` to `.qa`, and `runs` (how many of each
repository's latest runs the page shows) to 5. Unknown keys are refused: a
misspelt key would leave a repository out without a word.

A `window`, and a `target` held over it, add each repository's
proven-or-failed rate to the page (#465):

```json
{
  "repositories": ["acme/web", "acme/api"],
  "window": { "since": "2026-12-01", "until": "2026-12-15" },
  "target": { "rate": 80, "pullRequests": 5, "criteria": 15 }
}
```

The window is whole UTC days, from the start of `since` to the end of
`until`; without `until` it has no end. A target needs a window. Its `rate` is
a whole percentage, and `pullRequests` and `criteria` are the sample the rate
must rest on before it can meet the target.

**How the rate is counted.** A record sits under the day it was published,
which is its run's day, or later when its publish job was run again. So the
report reads the records published from the window's first day to 30 days
after its last (GitHub lets a failed job be run again for 30 days), and holds
each to the window by when it was recorded. Only the latest run of each pull
request counts, whatever its verdict: a pull request pushed and checked again
is one pull request. The rate is the share of those runs' criteria that ended
proven or failed rather than unverified. Left out, and said on the page: a run
that checked no pull request (a main lane run), and a pull request whose
latest run counted no criterion, which would otherwise add to the sample with
nothing in it. With no criterion counted there is no rate, and it is not zero.

The page gives the rate a second time within a pull request's reach (#546),
in a column and a line of its own: the same share with the criteria only CI,
a release, a deployment, something after the merge or the process can show
left out of the sample, and how many were left out. Those are read from the
reason each criterion's record keeps, by the function the standing report
counts with; a record written before reasons were counts every criterion
within reach. The target is held to the rate as today.

With a target, each repository is shown as meeting it, below the rate, or
short of the sample. A repository short of the sample never meets the target,
whatever its rate. The comparison is exact, and the figures on the page are
rounded down, so a rate just short of the target never reads as reaching it.

This is not the standing report's all-time rate (#373). That one is a single
repository's, over every run it ever recorded, reruns and superseded heads
included. The fleet report's is over a window, one run per pull request, the
way a target such as #383's is set; the standing report's rate over its last
30 days is counted this way too (#547).

A rate that could not be read is unread, with the reason, and needs
attention: one record read for the window that is not a record, a record in
the window whose counts are missing or not whole numbers, or more records than
the report reads (400). It is never a rate from the records that could be read,
since that could say a target is met. That holds for a record published after
the window's last day too, since it may be a late run of the window's; the
reason says so, and removing or mending the file on `qa-assets` brings the
rate back. A rate below the target, or short
of the sample, is on the page and not in the summary issue, which would
otherwise be rewritten each time a repository's sample grew.

Nothing in the pipeline calls it. It is a workflow you add, on a schedule, in
the one repository where the team should look:

```yaml
name: QARE fleet
on:
  workflow_dispatch:
  schedule:
    - cron: '41 5 * * *'
permissions:
  contents: write   # the page, committed to the qa-assets branch
  issues: write     # the summary issue
# One report at a time: two at the same instant could each open a summary issue.
concurrency:
  group: qare-fleet
  cancel-in-progress: false
jobs:
  fleet:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      # qare at a release, beside the checkout whose .qa/fleet.json it reads.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          repository: ViviDynamics/qare
          ref: 2026.10.53
          path: qare
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version-file: qare/.nvmrc
          package-manager-cache: false
      # corepack reads the pnpm qare's package.json names, by version and hash.
      - name: Enable and build the pinned qare
        working-directory: qare
        shell: bash
        run: |
          set -euo pipefail
          COREPACK_HOME="$(mktemp -d "$RUNNER_TEMP/qare-corepack.XXXXXX")"
          export COREPACK_HOME
          corepack enable
          wanted="$(jq -r '.packageManager // empty' package.json)"
          wanted="${wanted%%+*}"
          found="pnpm@$(pnpm --version)"
          if [ "$found" != "$wanted" ]; then
            echo "::error::corepack resolved $found, expected $wanted"
            exit 1
          fi
          pnpm install --frozen-lockfile
          pnpm build
      - name: Report on the fleet
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          QARE_APP_ID: ${{ secrets.QARE_APP_ID }}
          QARE_APP_PRIVATE_KEY: ${{ secrets.QARE_APP_PRIVATE_KEY }}
          QARE_GITHUB_TOKEN: ${{ secrets.QARE_GITHUB_TOKEN }}
        run: |
          node qare/packages/action/dist/index.js fleet-report \
            --config .qa/fleet.json --repository "${{ github.repository }}"
```

| Flag | What it is |
| --- | --- |
| `--config` | The JSON file that lists the repositories. Required. |
| `--repository` | The repository the report is published in. Defaults to `GITHUB_REPOSITORY`. |
| `--branch`, `--path` | Where the page is committed: `qa-assets` and `fleet/report.md` unless named. |
| `--out` | Also write the page to this file. |
| `--dry-run true` | Reads, publishes nothing, and prints what a real run would. Run it first. |

**The identity decides what can be read.** The Actions token of a workflow
reads its own repository and no other private one, so a fleet of private
repositories needs the qare GitHub App installed on each (#61, #155) or a
personal access token in `QARE_GITHUB_TOKEN` that can read them: `contents:
read` and `issues: read` on every listed repository, and `contents: write`
and `issues: write` on the one it publishes in.

**What it cannot see, it says.** A part of a repository that could not be
read is reported as unread, with the reason, and counts as needing
attention. It is never shown as healthy. That covers a repository the
identity cannot see (GitHub answers "not found" for one, exactly as for a
file that is not there, so the report asks whether it can see the repository
before it reads anything), a ledger branch that does not exist, a ledger that
does not parse, a run record among the newest that is not one (it may be the
latest run, so no older run stands in for it), a listing GitHub cut short,
and a day with more run records than the report reads.

**Coverage** uses the same verification history and recorded main passes
as the standing report. A pass must still match the wording, proof and checks
of an active criterion. The repository's stale thresholds apply. A missing
pass file leaves the ledger history in effect. An invalid file makes coverage
unreadable. The report pins each branch to a commit during the read.

Only the repository's standing report reads the last held result. Check it
for quarantined or refused criteria that may still have a current pass.

Two things are published:

- The page, `fleet/report.md` on the `qa-assets` branch: one table of every
  repository, then each one's ledger, latest runs and open issues. It is
  rewritten on every run.
- One summary issue, labelled `qa-fleet` and found again by that label and a
  hidden marker (in the issue listing, not the search, whose index lags a new
  issue by minutes; an identity that may not apply labels has the label
  dropped by GitHub, and the issue is then found by its marker through the
  search instead), listing only what needs attention: a part that could not be read, an open regression, environment
  or failure issue, a stale criterion, a latest run that did not pass. It is
  rewritten only when that list changes, so whoever watches it hears from it
  only then.

Everything the report quotes from another repository (a title, a reason, a
criterion id, an issue number) is written as code, so it renders no link,
mentions nobody, and leaves no reference on the other repository's issues.

Not in the report yet: why a run was blocked or refused (the run record
carries the verdict and the counts, not the reasons), advisory findings
awaiting a look (#150), and finding the repositories by where the App is
installed instead of listing them.

## Triggers

The caller generated by `qare init` runs on opening, reopening, pushing a
commit and editing the PR description. Any description edit may change
linked issues or criteria and can start a new model run. The caller gives
title-only edits a separate concurrency group and skips their jobs so
they cannot cancel a run. To upgrade an existing caller, copy the
`pull_request.types`, `concurrency` and job `if` settings above, preserving
any other event handlers and guards. A change to a linked issue alone
does not emit a PR edit. Push a commit to pick up that change.

A `push` to your
default branch, filtered to the profile's path, runs requeue alone: it posts
`/qa` on pull requests that were refused for want of a stub the push just
merged. Leave the push trigger out if you do not use stubs. Filter pushes to
the default branch, so the `qa-assets` pushes judge makes do not start a run.
An `issue_comment` trigger runs the advisory job alone, on a reply to an
advisory finding: see "Advisory UX review".

A `push` to your default branch, a `schedule` or a `workflow_dispatch` also
runs the main lane when `main-lane` is `true`: see "Findings on main".

Call the pipeline once per workflow run. Its artifacts have fixed names, so
two calls in one run would overwrite each other.

## Upgrading

Use the same release tag in `uses:` and `with.qare-ref`. The first selects
the workflow. The second selects the source for token-only jobs and the
images for planning, execution and judging. Tags computed after a merge
retain the last stamped default in `pipeline.yml`, which can be much older
than the release. The generated caller sets both pins.

With `qare-ref` a commit, as qare's own workflow passes its base revision
(#360), the images are those of the newest published release that commit
contains, found by comparing it with qare's releases through the GitHub API.
A commit that contains none of the 20 newest, or a run that cannot read the
releases, falls back to the version in that commit's `package.json`. Either
way the run summary names the images' version, and says when it is older than
the newest published release.

## Releases and the gate

Every green merge to qare's main is tagged and published as a release, with
its images under the version tag. A release is not qare's *latest* until it
clears the release gate (#483). Latest is what moves with it: the GitHub
release marked latest (which `releases/latest/download/install.sh` in the
quickstart serves), and the `latest` and month-line (`2026.12`) tags of every
image. A pin to a release tag works from the moment the release is published,
gate or no gate.

**The rule.** The
[proving ground](https://github.com/ViviDynamics/qare-proving-ground) runs
the full pipeline on known-answer scenarios, pinned to a release, and
publishes the score as `results/<release>.json` in its own public
repository. A release clears the gate when that score covers every scenario
the proving ground holds and lists no false proven: no criterion came out
`proven` that a correct run does not prove, in any of a scenario's runs. A
false proven is never outvoted by the runs that got it right. A score that
leaves out a scenario clears nothing. A release with no score waits.

**Detecting a regression.** The `planted-regression` scenario needs at least
three distinct runs. A strict majority must prove the base and mark the
failing head as a regression in the same run. With three runs, two catches
qualify and one does not. A blocked run or a run without a judged result
still counts towards the total. Missing or mismatched run records prevent
promotion. This requirement also applies when an admin overrides a false
proof.

**Who decides.** The Promote workflow (`.github/workflows/promote.yml`) runs
`scripts/release-gate.mjs` hourly. Among the published releases newer than
the latest, it promotes the newest that clears the gate: it marks the release
latest and moves the image aliases to it. Releases it passes over stay
published and pinnable. It reads the proving ground's score through the GitHub
API with its own workflow token, and the proving ground reads qare's public
releases on its own schedule (it scores the newest once a day), so neither
repository holds a credential for the other. A release that misses the regression
threshold remains available by its version tag. The run's summary lists
the promoted release, any blocked candidates with their reasons and any
that are waiting for a score.

**The override.** A false proven blocks the release until the owner overrides
it. A repository admin runs the Promote workflow by hand with `release` set to
the release and `override` naming every scenario whose false proven they
accept, separated by spaces:

```sh
gh workflow run promote.yml -R ViviDynamics/qare -f release=2026.12.40 -f override="token-api"
```

The gate refuses an override that leaves out a scenario with a false proven,
names one without, comes from anyone but an admin, or is for a release whose
score does not cover every scenario. A granted override is recorded in the
release's notes under "Release gate": the scenarios, who overrode them, the
date and the score.
