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

## 2. Finish the profile and set the model key

Fill in each `TODO(qare init)` from the readiness report, including the QA
account, health path and seed command. In a trusted checkout without credentials,
[rehearse a suite](rehearsal.md) with `qare rehearse --suite NAME`.
The generated workflow defaults to `gpt-4.1-mini`. Set its secret privately.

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

For [agent help](writing-criteria.md#draft-with-a-coding-agent), add `--author-skill` to setup.
Commit the profile and workflow. Give each behavior one bullet in the PR description.

```markdown
## Acceptance criteria

- [ ] The sign-in page shows "Wrong password" after a wrong password is submitted
```

Use `Closes #123` to link an issue. QARE reads the linked issues' criteria
first and falls back to the PR description.

Keep the list outside code blocks and HTML comments. An empty section
or text on the label's line stops collection. Saving an edit to the PR description starts a fresh run
with the generated workflow. If you only edited an issue or your workflow
does not subscribe to PR edits, push a commit to start a fresh run.

## 4. Read the evidence comment

The PR comment shows each criterion's verdict (proven, failed or unverified),
reason, evidence links and the run's token usage. With no criteria, the
workflow can finish green without checking the change. The summary explains
the skip. On writable PRs, review the draft in the comment and add your
approved wording to the PR description to request a check.

## Next

- [writing-criteria.md](writing-criteria.md): wording criteria a check can carry.
- [pipeline.md](pipeline.md): every input and secret, the GitHub identity qare
  posts as, your own runners, stubs, and upgrading.
