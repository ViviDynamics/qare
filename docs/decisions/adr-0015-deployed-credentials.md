# ADR-0015. Who holds credentials for a deployed target?

Date 2026-12-29
Status accepted for disposable QA fixtures. Real provider access remains open.

## Context

QARE needs a way to sign in to a deployed app (#607), read and delete
provider mail (#217), and later read and delete provider text messages
(#611). The in-stack mail and SMS catchers use disposable test data and
need no deployment credentials.

[Rule 7](../../CONSTITUTION.md#7-secrets-never-share-a-machine-with-pull-request-code)
keeps secrets off machines that run pull request code. A job can contain
commands, suites and browser actions influenced by an untrusted revision.
A browser can run scripts served by that revision. Removing shell commands
alone does not make a page trustworthy. An authenticated session, a login
link and a one-time code can each confer access even after the password
itself has been hidden.

## Options

1. **Separate credential service.** A trusted process on another machine
   reads the references and owns the authenticated client. Execute can ask
   for specific operations such as signing in as a reviewed role or waiting
   for a message addressed to this run. The service enforces the selected
   target, role, message destination and time window. It performs protected
   follow-up actions itself and returns bounded, redacted observations or
   run-scoped handles. Commands and protected steps can alternate. This
   needs an authenticated channel, lifecycle management and a policy that
   prevents arbitrary requests or export of sessions.
2. **Restricted target run.** A trusted job reads references and runs a
   closed set of browser, HTTP and message operations. Refuse commands,
   suites, builds, repository hooks and arbitrary scripts before starting.
   There is no general execute job for this mode. Isolate the browser
   from the credential store and limit where a login can be sent. This
   reduces infrastructure but excludes mixed plans. A deployment must be
   trusted to receive its own test login. A page from an untrusted revision
   still needs isolation even here.
3. **Later credentialed job.** Ordinary execute finishes with no secrets.
   A separate trusted job performs sign-in, provider reads and every step
   that depends on them. Only validated, bounded observations cross jobs.
   Refuse plans requiring a return to ordinary execute with authenticated
   state. This preserves commands before the protected flow, at the cost
   of splitting execution and joining evidence across jobs.
4. **Explicit exception for a scoped test account.** Allow a disposable,
   environment-only role in execute, with rotation, immediate revocation
   and a visible evidence warning. Pull request code could read and use
   that credential during the run. This would require a separate, explicit
   amendment to rule 7. It would not cover a shared provider key or mailbox.
   Those still need an isolated option above.

## Conditions for acceptance

- Resolve references from reviewed configuration only. Bind use to the
  selected target and role. Reject unauthorized operations before any
  check. No general token, password or provider secret travels in a plan,
  command, browser trace, model input, report, screenshot or log.
- Test the allowed case using disposable accounts, compromised or redirected
  pages, missing references, forbidden steps, cross-run message access and
  cleanup after interruption. Missing access leaves dependent criteria
  unverified and names only the reference. It cannot establish a defect.
- Test that an unavailable trusted component cannot fall back to a less
  isolated path. Document which plans can mix sign-in, messages and commands.

## Decision

This decision covers disposable QA environments recreated with synthetic
data and ordinary test logins. On those targets a login is a fixture,
just as it is in a stack QARE boots. The purpose of
sign-in is to reach the user experience under test. Signing in establishes
no claim about authentication unless a criterion actually asks for one.

For #607, only execute may read the values behind `QARE_FIXTURE_` references.
The [editor profile](../../examples/target-login/.qa/config.yml) names
`QARE_FIXTURE_PASSWORD`, `QARE_FIXTURE_FACTOR` (the TOTP seed) and
`QARE_FIXTURE_TOKEN`. The values live in the runner's environment.
Locally, set those variables individually. In GitHub Actions, store them
as a JSON object in the `QARE_TARGET_FIXTURES` variable and pass it through
[`target-fixtures`](../pipeline.md#signing-in-on-a-target). Only execute
receives that input. A nonempty input replaces the individual variables.

Anyone running the pull request can read these disposable fixtures. Keep
values out of the committed profile and reuse the existing evidence sweep.
A missing value leaves the dependent check unverified. References cannot
read unrelated environment variables, repository secrets, model keys or
GitHub tokens. No separate credential service, rotation step or change to
rule 7 is needed for disposable data.

The [reply on #217](https://github.com/ViviDynamics/qare/issues/217#issuecomment-8209915882) links to ADR-0015 and confirms the same limit for execute.
Local mail and SMS catchers use disposable fixtures. Reading a real
mailbox or SMS provider (#217 and the deployment follow-up to #611)
requires a decision on a trusted reader before implementation.
