# plan.json and result.json schemas

These two documents are the machine contracts between the QARE jobs, and
between QARE and any other harness. Both are validated by loaders in
`@qare/core` (`packages/core`): `loadPlan`/`parsePlan` for plan.json and
`loadResult`/`parseResult` for result.json. The `load*` functions take raw
JSON text; the `parse*` functions take an already-parsed value. Anything that
violates the schema throws a named error — `PlanValidationError` or
`ResultValidationError` — whose `field` property carries the exact offending
path (for example `criteria[0].checks[0].kind`), and whose message names what
was expected. Both loaders fail closed: when in doubt they reject, never guess.

Unknown extra keys are ignored for forward compatibility; known keys are
validated strictly, as documented below.

## schemaVersion policy

Both documents carry `schemaVersion: "1"`. The exported constants
`PLAN_SCHEMA_VERSION` and `RESULT_SCHEMA_VERSION` are the single knobs: a
loader understands exactly the version it declares. A missing or unknown
version fails closed — the loader never guesses or widens. If a schema needs a
breaking change, it bumps the version, ships the new loader, and lets the old
loader reject the new documents rather than silently accepting a mix.

## plan.json (schemaVersion "1")

The plan step's output: every acceptance criterion, mapped either to the checks
that can settle it or to a reason it cannot be planned.

```json
{
  "schemaVersion": "1",
  "usage": { "inputTokens": 900, "outputTokens": 120 },
  "criteria": [
    { "id": "...", "text": "...", "checks": [ { "kind": "command", "name": "...", "...": "..." } ] },
    { "id": "...", "text": "...", "unplannable": "why this criterion cannot be planned", "unplannableClass": "release" }
  ]
}
```

| Field | Where | Rules |
| --- | --- | --- |
| `schemaVersion` | document | required, must be `"1"` |
| `usage` | document | optional object with `inputTokens` and `outputTokens` (numbers, at least 0): what the planning model spent planning (#51) |
| `timing` | document | optional (#418): where planning time went, one entry per batch in the order asked: `criteria` (the batch's criterion ids), `outcome` (`"planned"` or `"failed"`), `durationMs` (how long its turns took, the correction round included) and `turns` (how many model turns they were: nare's own count, tool rounds included, or one a run when the runner gives none). Batches planned at once overlap, so the times add up to more than planning took. Nothing that judges a run reads it |
| `exploreSkipped` | document | optional (#413): `true` when the plan read the pull request's own profile (`profileSource: "pull-request"`) and that profile says `explore: base` or `explore: target` (#464). The base revision has no profile, so nothing was booted or served to explore. Absent otherwise |
| `profileSource` | document | optional (#431): which profile the plan read. `"checkout"` for `--profile` (in the pipeline, the base revision's), `"pull-request"` for `--pr-profile` (the pull request's own, read as data because the base revision has none), `"none"` when the profile named could not be read. Absent when no profile was named |
| `criteria` | document | required array; must be non-empty (an empty plan passes nothing, so it fails closed) |
| `id` | criterion | required, non-empty string |
| `text` | criterion | required, non-empty string |
| `checks` | planned criterion | required array, at least one check; mutually exclusive with `unplannable` |
| `unplannable` | criterion | non-empty reason string; mutually exclusive with `checks` |
| `unplannableClass` | unplannable criterion | optional (#546): `"ci"`, `"release"`, `"deployment"`, `"after-merge"`, `"process"` or `"gap"`; anything else is refused, and so is a class on a criterion with checks. Absent is `"gap"`. The first five are outside a pull request's reach: the criterion stays unverified, and is counted apart |
| `kind` | check | required: `"command"`, `"flow"`, `"visual"`, `"mail"`, `"tool"` or `"a11y"` |
| `name` | check | required, non-empty string |
| `inferred` | check | optional boolean; `true` marks a check the model derived without the criterion naming it |

Per-kind required fields (all values are non-empty strings):

| Kind | Field | Rules |
| --- | --- | --- |
| `command` | `command` | the shell command the harness runs |
| `flow` | `suite` or `actions` | exactly one: an existing suite name, or a fixed action set of typed actions |
| `visual` | `screenshot` | what the screenshot is called in the evidence |
| `visual` | `url` | optional: the page to capture, a path on the app or a URL; the app's root when omitted (#143) |
| `visual` | `widths`, `themes` | optional arrays of whole pixel widths (1 to 10000) / of strings; the profile's `visual` section applies when omitted. Themes become evidence file names, so they carry no path separators |
| `a11y` | `url` or `actions` | optional, at most one (#149): the page to audit (a path on the app or a URL), or the typed flow actions that reach the pages to audit; the app's root when both are omitted |
| `a11y` | `widths`, `themes` | optional, as for `visual`: the viewports and colour schemes each page is audited at |

A flow action is a typed object, such as `{"action": "open", "url": "..."}`, `{"action": "type", "element": ..., "value": "..."}`, `{"action": "click", "element": ...}`, `{"action": "assertText", "text": "..."}` and `{"action": "assertUrl", "path": "/...", "query": {"name": "value"}}` (`query` optional; the path starts with `/` and carries no query or fragment) and `{"action": "assertOrder", "role": "row", "names": ["...", "..."], "within": {"role": "table", "name": "..."}, "position": 1}` (`within` and `position` optional; two names at least, or one with a position). `{"action": "assertAbsent", "text": "...", "role": "button"}` (`role` optional) asserts no node of the page holds the text, and follows a positive assertion with nothing that acts on the page between them (#503). An element may carry `"renamedFrom": "..."`, the label the explored base showed for a control the change renames (#504), or `"added": true`, with no `at`, for a control the change adds (#503). The whole vocabulary is in [SPEC.md](./SPEC.md#clients). An element reference is `{"role": "...", "name": "..."}` or `{"testId": "..."}` — semantic, never a selector. Free-form strings are rejected when the plan loads.

## result.json (schemaVersion "1")

The run's output and the machine contract other harnesses consume.

`judged-result.json`, which the judge step writes and the comment, the check
run and the stub issue step read, has the same shape. Judging decides the
verdict, each criterion's `outcome`, `reason` and `regression`, and each
app's verdict in `profiles`; every other field the run recorded is carried
as it was written, the head side's `egress` and `boot` included (#487). The
plan's fields (`planUsage`, `planProfile`, `planExploreSkipped`) and
`advisory` are added by the judge step itself.

```json
{
  "schemaVersion": "1",
  "verdict": "passed",
  "environment": {
    "execution": "native",
    "versions": { "qare": "2026.9.0", "node": "24.5.0", "nareContract": 1 }
  },
  "criteria": [
    { "id": "...", "outcome": "proven", "evidence": ["evidence/..."] },
    { "id": "...", "outcome": "failed", "evidence": ["evidence/..."] },
    { "id": "...", "outcome": "unverified", "reason": "why no check ran", "evidence": ["evidence/..."] }
  ]
}
```

| Field | Where | Rules |
| --- | --- | --- |
| `schemaVersion` | document | required, must be `"1"` |
| `verdict` | document | required: `"passed"`, `"failed"`, `"blocked"`, `"refused"` or `"waived"` |
| `criteria` | document | required array (may be empty: a `refused` or `waived` run legitimately carries zero per-criterion outcomes) |
| `id` | criterion result | required, non-empty string |
| `outcome` | criterion result | required: `"proven"`, `"failed"` or `"unverified"` |
| `evidence` | proven / failed | required, non-empty array of relative paths — a criterion is proven or failed only by evidence |
| `reason` | unverified | required, non-empty string — why no check ran. A model call that failed (the planner's or the verifier's) is named by a fixed failure class, never by the harness's or the provider's own words, which go to the run's log only (#469) |
| `reason` | failed | optional, non-empty string — present when judge failed a criterion its check proved (the verifier), saying why, and when an accessibility audit failed it (#149), naming the rule and the element |
| `a11y` | criterion result | optional (#149): what the accessibility audits of the criterion's checks counted. `new`, `existing`, `accepted`, `reported` and `uncompared`, each a whole number of at least 0, and `advisory` (#419) only when an inferred audit found violations with no base profile to compare with. Absent when nothing was audited |
| `a11yAdvisory` | criterion result | optional (#419): why the criterion's advisory violations decided nothing, naming the missing base profile. Absent when none was advisory |
| `mail` | criterion result | optional (#65): the messages the criterion's mail checks read, each `{ check, from, subject, excerpt, links }`: the mail check's name (or its position), the sender, the subject, an excerpt of the body and the links in it, all strings; and, when the check asserted how the message was delivered (#218), `delivery`, one line with the receiving provider's results and the placement. Mail addresses and one-time codes are already swept from the subject, the excerpt and the links. Absent when no mail check read a message |
| `evidence` | unverified | optional array of relative paths |
| `job` | document | optional; when present `job.id` is required non-empty — the caller's job id, echoed back |
| `waived` | document | optional non-empty array of `{ criterionId, by }` — the human waiver record a `waived` run carries |
| `target` | document | optional; present when the run checked an app qare did not boot. `target.url` is required non-empty and `target.comparison` must be `"none"`: nothing ran at a base revision, so no regression was looked for |
| `client` | document | optional (#72); present when the run launched a build through a client driver. `client.driver` and `client.executable` are required non-empty (the executable as the profile names it). `client.comparison` is `"none"` when the run had one side (nothing ran at a base revision, so no regression was looked for) and `"base"` when a build of the base was provisioned and checked too (#75). `client.artefact` is optional: what the head side was installed from, `{ path, kind, source, sha256 }`, with `path` and `kind` non-empty, `source` `"prebuilt"` (the file was already there) or `"built"` (this run's build command produced it), and `sha256` the optional 64 hex characters of the file that was installed (a directory has none). An artefact whose install could not be removed carries `leftover`, the non-empty reason: state a teardown left behind is part of the record. `client.base` is the same document for the base side. The comparison and the record agree, or the result is rejected: `"base"` requires `client.base` and a top-level `base.status` of `"executed"`, and `"none"` carries no `client.base`. A build launched in place (`client.executable`) carries neither artefact. `client.egress` (#223) is `"contained"` when the build ran in a cell with no network of its own, `"uncontained"` when its profile opted out; absent in a result written before builds were contained |
| `evidence` | unverified criterion | a criterion nothing could check because provisioning failed (#75) lists the provisioning log: `provision.log`, `head/provision.log` in a two-sided run, `provision-<app>.log` in a several-app run, or `checks/<criterion id>/provision.log` for a criterion whose own app did not build or boot (#241). It is written only when the failed step said something. A criterion nothing could check because the profile's seed command did not succeed (#240) lists the seed log the same way: `seed.log`, `head/seed.log`, `seed-<app>.log`, or `checks/<criterion id>/seed.log` for a criterion that boots an app of its own |
| `base` | document | optional (#147); present when the run was asked to check the base revision too. `base.ref` is the job's base ref, `base.status` is `"executed"` or `"not-executed"`, and a base that did not execute carries a non-empty `base.reason` (no checkout, no profile, a boot that never came up, a profile that runs nothing there). `base.images` (#381) is optional: one `{ ref, used, digest?, revision?, reason? }` per prebuilt image a profile named for the base side, `ref` the reference pulled, `used` whether the base side ran it in place of building, `digest` the registry digest it resolved to, `revision` the commit its revision label names, and a non-empty `reason` on an image that was not used |
| `base` | criterion result | optional (#147): what the base showed for this criterion. `base.outcome` is `"proven"`, `"failed"` or `"not-compared"`; `not-compared` carries a non-empty `base.reason` (a base proof judging did not uphold, #493, is `not-compared` with why); `base.evidence` is an optional array of relative paths under `base/`. Not compared is never passed |
| `regression` | criterion result | optional boolean (#147), decided in code from the executed outcomes of both sides. `true`: the base proved the criterion and the head did not (rejected unless `base.outcome` is `"proven"` and the criterion is not `proven`). `false`: it failed at the base too, so it is behaviour that does not work yet (rejected unless `base.outcome` is `"failed"`). Absent: nothing was compared, or nothing failed |
| `egress` | document | optional (#382); present when the run booted a stack. `egress.containment` is `"contained"` or `"uncontained"`. An uncontained stack carries a non-empty `egress.reason` and no names. A contained one carries `declared`, the stub hosts it looked up, and `undeclared`, every name it looked up that no stub declares (each refused the run, as `refused: missing stub: <host>:unknown (dns)`), both arrays of host names; `capped: true` when the record was cut at its bound, and `unread`, a non-empty string, when the record could not be read, which keeps the run from passing. The same record is `base.egress` for the base side's stack and `profiles[].egress` for each app of a several-app run |
| `boot` | document | optional (#407); present when the run's booted stack did not come up (its `compose up` exited, its health check never passed, its containment blocked the boot, or its seed failed) and compose could list its services. `boot.services` is an array, one entry per service: `service` and `state` (as `compose ps` says: `exited`, `running`, `restarting`, ...) are required non-empty, `exitCode` is an optional integer, `health` an optional non-empty string, `log` the optional path of the service's last 200 log lines in the side's evidence (`services/<service>.log`, never absolute and never through `..`), and `tail` the optional last lines of that log, redacted, at most 20, kept for each service that failed (or for the service the boot waited on when none failed). The same record is `base.boot` for the base side's stack |
| `environment` | document | optional; when present `environment.execution` is `"native"` or `"containerised"`, and `environment.versions` carries `qare`, `node` (non-empty strings) and `nareContract` (number): where the run executed and with which versions. `environment.host` is optional (#76; absent in a result written before it): the kind of host that produced the result, `{ os, arch, virtualisation, runner }`. `os` and `arch` are plain names (`os` is `linux`, `macos` or `windows`, or the platform's own name when it is none of them), `virtualisation` is a boolean (whether hardware virtualisation is usable there), and `runner`, present only when the run was placed on one, is `"github-hosted"` or `"self-hosted"`. Each side of a two-sided run records its own. `environment.boundary` is optional (#314): the runner's record, outside the VM, of the boundary the run asked for, written only under `execute-vm: block`. `mode` is `"block"`; `boundary` is `"vm"` when the run executed inside the VM and `"none"` when it never started there (then every criterion is unverified, naming why); `network` is `"none"` when the VM had no network interface; `monitor` is `{ name, version }` and `image` the guest image by digest, both non-empty. Any other value is rejected. The run inside the VM never writes it: the runner records it after reading the guest's evidence |
| `requirements` | document | optional (#76); what the profile required of the host, recorded whether the host met it or the run was refused for it: `os` (`"linux"`, `"macos"` or `"windows"`), `virtualisation`, `cell` and `display` (each `true` when required and absent otherwise), and `devices` (an array of kinds; `"android"`). `os`, `virtualisation` and `devices` are what the profile declares in `requires`; `cell` is what a client profile implies, or any named command that runs contained; `display` is what a client profile implies. Any other key or value is rejected. Absent when the profile required nothing, and in a several-app run, where each entry of `profiles` carries its own `requirements` |
| `startedAt` / `finishedAt` | document | optional ISO 8601 timestamps (#51): when the run started and when its result was written. Written together by the run step; a result that carries one without the other is rejected |
| `planExploreSkipped` | document | optional (#413): the plan's `exploreSkipped`, copied onto `judged-result.json` by the judge step so the comment can say exploration did not run and why. Nothing that computes an outcome or a verdict reads it |
| `planProfile` | document | optional (#431): the plan's `profileSource`, copied onto `judged-result.json` by the judge step so the comment can say which profile the planner read. Nothing that computes an outcome or a verdict reads it |
| `judgeUsage` | document | optional `{ inputTokens, outputTokens }` (numbers, at least 0) (#51): what the verifier model spent judging the run. Written by the judge step onto `judged-result.json`, and carried through a re-judge |
| `advisory` | document | optional (#150): what the advisory UX review reported, written by the judge step onto `judged-result.json` after the verdict is computed. Nothing that computes an outcome or a verdict reads it, and judging a result that carries it drops it. `advisory.status` is `"reviewed"` or `"unavailable"`; `unavailable` carries a non-empty `advisory.reason`, which names a fixed failure class for a model call that failed and never the call's own words (#469). `advisory.screens` is the array of evidence directories the reviewer was asked about (relative paths). `advisory.dismissed` is an optional array of the ids left out because a person dismissed them, and `advisory.usage` an optional `{ inputTokens, outputTokens }`, the reviewer model's spend |
| `findings` | `advisory` | required array, at most 12, the most severe first. Each finding carries `id` (8 lowercase hex characters: its screen, category and element, hashed), `screen` (a relative path, one of `advisory.screens`), `criterionId` (the criterion whose check drove the screen; context, never a judgement of it), `category` (`"label"`, `"error-message"`, `"consistency"`, `"flow"`, `"copy"`, `"layout"`, `"feedback"` or `"other"`), `severity` (`"high"`, `"medium"` or `"low"`), `saw` and `why` (non-empty strings, redacted), and optionally `element` and `screenshot` (a relative path to a screenshot the run saved). A finding has no field that names an outcome |

### Named targets

When a job specifies `targetName`, the target record also includes `name`
and `hosts`. The first host belongs to `url`. The rest are the selected
target's additional hosts. Both fields appear together in the result and
in the redacted `target.json` evidence file. A single fixed target retains
its existing `url` and `comparison` fields.

```json
{ "name": "blue", "url": "https://blue.example.test", "hosts": ["blue.example.test", "blue-static.example.test"], "comparison": "none", "revisionChecked": false }
```

### Companion builds

`companions` is optional. Each entry identifies the service, its side,
the resolved commit in the source repository, the rendered tag and the
registry digest selected for Compose. A multi-profile run also names
`profile`. Only a paired head carries `pullRequest`. The same default
build can appear once for each side. Inspect `base.status` to tell
whether a comparison ran. A selected build alone proves no criterion.

For example, a head run paired with catalogue PR 13 carries this array.

```json
[
  {
    "side": "head",
    "service": "api",
    "repository": "acme/api",
    "pullRequest": 13,
    "revision": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "image": "ghcr.io/acme/api:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "digest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  }
]
```

### Deployment markers

New target results carry `revisionChecked`. The other fields below
are optional single-line, non-empty strings with no outer whitespace.
The same redacted values appear in the comment and in `target.json`
for a named target or a target with observed or expected markers.

```json
{
  "url": "https://blue.example.test/shop",
  "comparison": "none",
  "revisionChecked": true,
  "revision": "b12c4f3",
  "expectedRevision": "b12c4f3",
  "dataset": "shop-v3",
  "expectedDataset": "shop-v3"
}
```

| Field in `target` | Meaning |
| --- | --- |
| `revisionChecked` | Boolean. True exactly when QARE compared an observed revision with an expected revision. A mismatch counts as a comparison. False when there was no comparison. Older records can omit this flag if they carry none of the four marker fields. |
| `revision` | Revision reported by the target. A one-off check can record it without an expected revision. |
| `expectedRevision` | The job's `headRef` when checking a declared revision source. |
| `dataset` | Seed identifier reported by the target. |
| `expectedDataset` | Dataset required by the caller, if any. |

The loaders reject a pass with a missing or mismatched expected value.
A rollout that times out produces `blocked` with the last observation
available from a single attempt. Each criterion remains `unverified`.
See [Checking the deployment](SPEC.md#checking-the-deployment) for the
profile and job options.

### boundary.json (schemaVersion "1")

Written beside `result.json` by the runner, outside the VM, when a run under
`execute-vm: block` handed its evidence back (#314). The guest cannot supply
it: a `boundary.json` or `policy.json` in the guest's stream is dropped, and
the runner writes its own after extraction. It carries `boundary` (`"vm"`),
`mode` (`"block"`), `network` (`"allow-list"` under the network boundary of
phase 4; `"none"` when the VM had no network interface),
`monitor` (`{ name, version }`), `image` (the guest image by digest),
`guestExit` (the exit code the guest reported for its run, a number from 0
to 255, which decides nothing: the verdict is the result's), and `complete`
(`true`). `images` (phase 3) lists what the runner pulled for the guest:
each `{ ref, for, handedIn }`, with `digest` (the digest the pull resolved)
when it was handed in and `reason` when it was not; `for` names what in the
run needs it (`app.boot.image`, `base.image`, `<side> service <name>
(image)`, or a build's `FROM`, `COPY --from`, `RUN --mount from=` or
`syntax` directive). `unresolvedImages` lists `{ for, reason }` for what
named an image qare could not know before the build ran.

Under the network boundary (phase 4) it also carries `allowed` (the allow
list as the run held to it: names, `*.` entries and declared addresses);
`lookups`, each `{ name, type, allowed, count }` with `stub: true` for a
stub's host, `entry` (the list entry that allowed it), `addresses` (what was
handed out) and `withheld` (what it resolved to in a never range, never
handed out); `connections`, each `{ address, protocol, port, names, allowed,
packets }`, where `names` are the allowed names whose answers handed the
address out (none is a literal address), `declared: true` marks an address a
profile names as itself, and `packets` counts the packets that opened or
tried to open a connection; `proxied` (phase 5), each connection on ports 80
and 443 as the name proxy read it, `{ address, port, protocol, allowed,
count }` with `name` (the `Host` header or TLS server name it asked for,
absent when it named none) and, when refused, `reason`; on those two ports a
connection the firewall let through went to the proxy, and only those
`proxied` marks allowed left the VM; `silent`, the connections on 80 and 443
that ended having sent nothing; `ipv6Packets` and `otherFrames`; `refused`, each
undeclared destination as the refusal names it; and `incomplete`, why the
record is not whole, with `complete` then `false`. `result.json` carries
`environment.boundary.network`, `refused` and `incomplete` too.

### policy.json (schemaVersion "1")

The allow list a run under `execute-vm: block` held to (#314, phase 4),
written by `qare boundary policy` from the profiles the job executes before
the VM boots, and beside the evidence by the runner (a guest's copy is
dropped). `allowed` lists `{ host, from }`, where `from` names each place in
the profiles that declared it (`target.url (<profile>)`, `target.hosts`,
`client.hosts`, `mail.source.url`, `mail.inbox`, `outbound.hosts`);
`addresses` lists IPv4 literals a profile declares as themselves;
`unreachable` lists `{ entry, from, reason }` for what a profile names that
the VM never reaches; `stubs` lists the stubs' hosts, which are never
allowed; `never` lists the IPv4 ranges no address the VM reaches may be in;
`unread` names a profile that could not be read; and `refuse`, when present,
says why the run cannot have the VM at all.

## The metrics store (schemaVersion "qare.metrics.v1")

What the runs amount to over time (#51), stored as data in the repository: one
JSON line per run in `metrics/runs.jsonl`, and one per human note in
`metrics/notes.jsonl`, both under the ledger directory. Written by
`qare metrics record` (which joins a judged result's wall clock and verdict
with the plan's and verifier's model spend) and `qare metrics note` (which
records what the runs cannot see: a defect that escaped to production, a
block that was wrong, the minutes a person spent on QA that QARE did not).
The sweep joins every record the pipeline pushed to the `qa-assets` branch
and reports the totals in the standing issue.

A run record line:

```json
{
  "schemaVersion": "qare.metrics.v1",
  "runId": "...",
  "recordedAt": "2026-09-29T00:00:00.000Z",
  "startedAt": "2026-09-29T00:00:00.000Z",
  "finishedAt": "2026-09-29T00:00:00.000Z",
  "wallMs": 0,
  "verdict": "passed",
  "criteria": { "selected": [{ "id": "...", "outcome": "proven" }], "counts": { "proven": 1 } },
  "model": { "plan": { "inputTokens": 0, "outputTokens": 0 }, "judge": { "inputTokens": 0, "outputTokens": 0 } },
  "context": { "pr": 1, "base": "...", "head": "..." },
  "jobs": [{ "name": "execute (no secrets)", "startedAt": "2026-09-29T00:00:00Z", "completedAt": "2026-09-29T00:00:51Z", "wallMs": 51000 }]
}
```

| Field | Where | Rules |
| --- | --- | --- |
| `schemaVersion` | document | required, must be `"qare.metrics.v1"` |
| `runId` | document | required non-empty: the job id the pipeline gave the run |
| `recordedAt`, `startedAt`, `finishedAt` | document | required ISO 8601 timestamps |
| `wallMs` | document | required non-negative number: the run's wall clock, finished minus started |
| `verdict` | document | required, one of the run verdicts |
| `criteria.selected` | document | required array of `{ id, outcome }`: what the run checked and how each came out |
| `criteria.counts` | document | required object: the same outcomes, counted |
| `model` | document | optional `{ plan?, judge? }`; each side optional `{ inputTokens, outputTokens }` numbers. Absent when a step ran without a model |
| `context` | document | optional `{ pr?, base?, head? }`: where the run happened, when the caller says |
| `jobs` | document | optional array of `{ name, startedAt, completedAt, wallMs }` (#381): each job of the run that had finished when publish wrote the record, by its name without the caller's prefix. An entry that is not that shape counts for nothing, and the record is still a run |

A note line carries `schemaVersion`, `recordedAt`, a `kind` of `"escape"`,
`"false-block"` or `"qa-minutes"`, and per kind: `text` (what the note says),
`minutes` (a positive number, only for `"qa-minutes"`), `criterion` and
`runId` (what the note belongs to, when it names one). A reader that finds a
store line it cannot parse skips it and names the count, never fails: metrics
describe runs, they do not gate them.

## Fail-closed rules shared by both loaders

- The document must be a JSON object; non-JSON text is rejected with a named
  error, never silently treated as empty.
- `schemaVersion` must be present and known.
- Every violation names its field: the error's `field` is the exact path (for
  example `criteria[1].checks[0].kind`), so the producing job can point at the
  offending line.
- Evidence paths must be relative and stay inside the evidence directory:
  absolute paths (`/...`, drive letters), UNC paths (`\\host\share`,
  `//host/share`) and any `..` segment are rejected.
