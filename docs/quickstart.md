# Quickstart

From your app's Git checkout to the first evidence comment on a pull request.
You need Docker running locally. Set the model key privately in GitHub before
the first PR run; local setup works without credentials.

## 1. Set up the checkout

```sh
bootstrap=$(curl -fsSL https://github.com/ViviDynamics/qare/releases/latest/download/install.sh) && sh -c "$bootstrap" qare-install
```

The download selects one release. Its installer runs `qare init` and then
`qare readiness` using that release's Docker image. Init detects a Compose
service or a package.json start script and writes the following files:

- `.qa/config.yml` with the boot settings, health check, seed and recognised suites.
- `.qa/QA.md` for what the app does and what matters to QA.
- `.github/workflows/qare.yml` pinned to the concrete release in the image.

Repeat setup to see what still needs attention. Init keeps existing profiles
and caller workflows. Append `--service <name>` to the setup command to select
a Compose service, `--health <path>` to specify its health path, or
`--target <url>` to check an already running app when there is no boot recipe.

**Setup prompt for a coding agent**

> In my app checkout, download https://github.com/ViviDynamics/qare/releases/latest/download/install.sh
> and run the downloaded file with `sh` and standard input closed (`</dev/null`).
> Keep existing QA files, summarize any app-specific decisions from readiness,
> and tell me how to set the model key privately and get the first PR evidence comment.

**Direct Docker setup**

From the checkout root, this pulls the current image and starts the same init:

```sh
docker run --pull=always --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" ghcr.io/vividynamics/qare-web:latest qare init
```

To reproduce a run, use the tag after `pipeline.yml@` in its generated workflow
in place of `latest`, for example `ghcr.io/vividynamics/qare-web:2026.11.33`.
Run that same image with `qare readiness` to review open items. To repeat a
specific bootstrap, use `releases/download/<tag>/install.sh` in the setup URL.

Both commands check the workflow trigger, release pin and model key wiring.
For Compose projects they also flag likely browser and driver omissions and
background update traffic from Chromium and RustFS. These are static hints.
Verify the image contents and use test stubs for service calls.

## 2. Finish the profile and rehearse

Fill in each `TODO(qare init)` from the readiness report, including the QA
account, health path or seed command where needed. Before enabling issue
reporting, try one suite from `.qa/config.yml` in a trusted, disposable
checkout with no credentials. Use a local QARE CLI with the project's
test tools and Docker available where required. Replace `smoke` below
with the name of a suite that runs without a filter.

```sh
qare rehearse --suite smoke
```

After people have approved the ledger, run `qare rehearse` with no suite
to exercise every active criterion. The command runs the checkout's own
code. Local suite commands have the host's network access, even when
the Compose stack is contained. Use synthetic accounts and test services.
The CLI rejects common token and model key variables. It cannot detect
all credentials or reproduce the hosted VM boundary.

Review the printed local evidence directory. It contains `plan.json`,
`result.json` and the suite records. Use `--evidence <new-directory>` to
choose a fresh directory. A failed, refused, unverified or empty run exits
nonzero. Rehearsal calls no model, posts no findings and records no ledger
pass. Confirm the hosted run on the default branch before going live.

The generated workflow
defaults to `gpt-4.1-mini`. Set its repository secret privately at the prompt:

```sh
gh secret set OPENAI_API_KEY
```

Pass `--model <name>` to setup to select another model. The model is reached
through [nare](https://github.com/ViviDynamics/nare). Chat Completions services
use `nare-base-url`, and Anthropic's API uses `nare-provider: anthropic` and
`model-key-env: ANTHROPIC_API_KEY`. See [Inputs](pipeline.md#inputs).

On a GitHub-hosted runner the code runs in a VM that reaches only declared
hosts (`execute-vm: block`): list every other host your build or tests fetch
from, every package index included, under `outbound.hosts` in
`.qa/config.yml`, or an undeclared one refuses the run, naming it. Set
`execute-vm: 'off'` to run on the runner ([details](pipeline.md#the-vm-boundary)).

## 3. Tell qare what to verify

Commit `.qa/` and the workflow. In the pull request description, give
each observable behavior its own bullet under this heading.

```markdown
## Acceptance criteria

- [ ] The sign-in page shows "Wrong password" after a wrong password is submitted
```

Already wrote criteria in an issue? Put `Closes #123` in the description
with its number. qare uses the linked issues' criteria first. If there
are none, it reads the PR description.

Keep the list outside code blocks and HTML comments. An empty section
or text on the label's line stops collection. Saving an edit to the PR description starts a fresh run
with the generated workflow. If you only edited an issue or your workflow
does not subscribe to PR edits, push a commit to start a fresh run.

## 4. Read the evidence comment

The PR comment shows each criterion's verdict (proven, failed or unverified),
reason, evidence links and the run's token usage. With no criteria, the
workflow can finish green without checking the change. The run summary and, on writable PRs, the
QARE comment explain the skip and show how to request a check. The comment
suggests a draft based on the kinds of files changed. Review the wording,
then add the intended behavior to the issue or PR. A draft alone never
runs a check or approves a criterion.

## Next

- [writing-criteria.md](writing-criteria.md): wording criteria a check can carry.
- [pipeline.md](pipeline.md): every input and secret, the GitHub identity qare
  posts as, your own runners, stubs, and upgrading.
