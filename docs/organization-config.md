# Organization settings

Use one operator-controlled catalog to choose how much model capacity a
repository uses. The catalog is optional. Without `--org-config`, QARE keeps
its existing model settings and environment readers.

## Inspect a repository offline

From the QARE checkout, try the [example catalog](../examples/organizations.yaml).

```sh
qare config show --org-config examples/organizations.yaml --repository Example-Org/WEB
```

This reads the specified settings and prints JSON. It needs no app checkout,
credentials, MCP server or model. Look at `settings` for the values, `sources`
for the winning layer of each value, `ceilings` for the effective limits and
`digest` for the identity of the selected inputs.

With five criteria, `example-org/web` plans in batches of 2, 2 and 1, with
up to two batches in flight. Verification groups the five proven criteria
into batches of 3 and 2. Each model turn can produce up to 8,192 tokens.
`example-org/worker` inherits the same values except that it plans one batch
at a time. `second-org/web` has its own defaults.

## Choose values and limits

| Catalog key and CLI flag without the leading `--` | Environment variable | Built-in | Controls |
| --- | --- | ---: | --- |
| `plan-batch-size` | `QARE_PLAN_BATCH_SIZE` | 1 | Criteria per planning request |
| `plan-concurrency` | `QARE_PLAN_CONCURRENCY` | 1 | Simultaneous planning batches |
| `verify-batch-size` | `QARE_VERIFY_BATCH_SIZE` | 1 | Criteria per verifier request |
| `max-output-tokens` | `QARE_MAX_OUTPUT_TOKENS` | 16384 | Output tokens per planning, verification or advisory UX turn |

QARE starts with the built-ins and applies these layers in order. Each
supplied value replaces the previous value for that key.

1. The catalog's `defaults`.
2. The selected organization's `defaults`.
3. Its exact entry under `repositories`. An empty mapping (`{}`) inherits everything.
4. An optional trusted file passed with `--project-config`.
5. Explicit environment values from the table.
6. Explicit CLI values such as `--verify-batch-size 2`.

Use `product: qare` and `version: 1`. Each organization must declare
`repositories`. Owner and repository names match exactly, ignoring ASCII
case. Duplicate keys, case collisions, wildcards, unlisted repositories and
unknown fields are errors. The project file is a plain mapping of the same
four keys. For example, this file overrides only verification batching.

```yaml
verify-batch-size: 2
```

Both the catalog and each organization may specify `policy.ceilings` using
the same keys. QARE checks the final value against both sets of limits. The
stricter limit always applies. Use positive decimal integers up to
9,007,199,254,740,991. Invalid input, including an empty environment value,
is an error even when a later layer would replace it. Catalog settings must
be YAML integers. Strings, booleans, nulls, anchors and aliases are rejected.
A bad policy exits with code 4 before starting the app, a tool or a model.

## Run with a trusted identity

The launcher controls both files, the flags and the environment. Keep the
files outside any untrusted checkout. Supply `GITHUB_REPOSITORY` from the
trusted runner or set `QARE_TRUSTED_REPOSITORY` locally. When both are
present they must agree. On `check`, `plan` and `judge`, an optional
`--repository` can only confirm that identity. `--repo` is a filesystem path.

```sh
export QARE_TRUSTED_REPOSITORY=example-org/web
catalog=/trusted/organizations.yaml
qare check "The saved draft appears in the drafts list" \
  --repo ./web --org-config "$catalog" --evidence ./evidence/run-1
```

One invocation resolves the settings once. For separate planning and
judgment, pin the digest printed by `config show` using the same files,
environment and overrides in each command. If the selected inputs change,
`--expect-config-digest` stops the command. Here `result.json` comes from
the usual execution step between the two commands.

```sh
digest=$(qare config show --org-config "$catalog" --repository "$QARE_TRUSTED_REPOSITORY" | jq -er .digest)
qare plan --criteria criteria.json --diff change.diff --profile ./web/.qa \
  --out plan.json --org-config "$catalog" --expect-config-digest "$digest"
# Run the planned checks with the existing execution setup.
qare judge --result result.json --plan plan.json --diff change.diff \
  --org-config "$catalog" --expect-config-digest "$digest"
```

`plan` writes a settings record next to its output, for example
`plan.json.settings.json`. `check` and `judge` write
`judged-result.json.settings.json` next to the judgment. The record includes
the inspected settings and a SHA-256 digest of the exact output bytes in
`outputDigest`. When planning runs, `concurrency.requested` and
`concurrency.usable` show how many workers were requested and how many could
run. Exploration and MCP sessions use a single worker. For a new run use a
fresh output path or evidence directory. Even a standalone command refuses
to reuse an output that already has a settings record. If two planners
target the same path, a completed plan with a settings record keeps that
path. A failed settings write leaves no partial record, so you can retry
at the same path after fixing the write error.

The settings digest covers the normalized repository, product, version,
selected layers and both sets of ceilings. It excludes paths, unrelated
repositories and credentials. A digest identifies the inputs. The launcher
remains responsible for trusting them.

## Scope

The catalog controls model capacity only. The token limit applies to each
turn and does not cap total spend. Named profiles share one repository
policy and keep their existing path selection. `QA.md`, `.qa/config.yml`,
approved criteria, model routes, credentials, app isolation, accessibility,
redaction and verdict rules remain separate. A first profile supplied via
`--pr-profile` stays data only, with exploration and registered MCP servers
disabled during planning.

The execution command `qare run` takes no catalog. These settings do not
change what a plan executes, the profile fingerprint, cache keys, baseline
comparisons or active nightly checks.

## Enroll a hosted repository

Keep the catalog in the operator's private workspace. Export just the
repository being enrolled. Review the numeric layers and both sets of
ceilings before publishing. Anyone who can read the repository can read its
projection. Use this synthetic example offline.

```sh
qare config export --org-config examples/organizations.yaml \
  --repository example-org/web > selected.json
jq -rj .projection selected.json > capacity.json
jq -r .lock selected.json > qare-policy.lock
git hash-object capacity.json
```

Export accepts an optional `--project-config`. It ignores the environment's
model settings and rejects runtime overrides. The selected file contains no
owner or repository names, credentials, routes, other projects or profiles.
The lock has three fields on one line, followed by a newline. The first is
`qare-v1`, the second is the Git blob ID printed above and the third is a
SHA-256 digest of the schema, normalized repository identity and exact file.

1. Save `capacity.json` byte for byte under a new path on the repository's
   existing `qa-assets` branch, for example `capacity/<blob-id>.json`.
   Verify the Git blob ID against the lock. Retain previous blobs for rollback.
   The workflow fetches by blob ID with read access to its own repository.
2. In a reviewed PR, add the regular file `.github/qare-policy.lock` and
   pin the pipeline and `qare-ref` to the same supporting release in
   `.github/workflows/qare.yml`. Keep the chosen model, runner and
   existing capacity inputs for a reversible migration. Omitted inputs
   inherit. An explicit, nonempty input wins only within both ceilings.
   Keep any reviewed dynamic budget expression. Never take values from a PR
   description, PR-controlled job output, checkout or application profile.
3. Collection reads the lock at the PR base or the default-branch commit.
   A PR introducing the lock still runs against the previous policy.
   A branch that predates the caller uses the base policy if it leaves the
   caller untouched. With a lock, a PR can update the two release pins in
   the standard caller. The value of `qare-ref` can be single-quoted,
   double-quoted or unquoted. Keep any trailing comments on both pins
   unchanged. Other caller edits are refused before using its inputs.
   For a different caller change, follow the staged rollback below, then
   re-enroll with the new caller.
4. After merge, run the main lane and check the collection summary against
   the intended effective settings, sources, limits and selected-input
   digest. Confirm judgment and publication on the same commit. Check the
   next PR's planning and judgment before expanding a canary.

Collection resolves the four numbers once. It seals separate snapshots
for planning and judgment. Each job checks its artifact against an
independent digest from collection, the repository name and ID, run,
attempt, event, workflow and code revisions, stage and exact core image
before model access. Main uses the ledger and needs only the judge
snapshot. Execution downloads neither. Missing or damaged inputs stop the
run. Re-run **all jobs** for an enrolled caller so the new attempt collects
fresh snapshots. An absent lock on the trusted commit keeps legacy inputs.

### Rollback

For a previous policy on a supporting release, restore its lock and the
two release pins by reviewed PR. To unenroll, first remove **only the lock**
by reviewed PR. That PR uses the old lock and the unchanged caller. After
merge, verify the legacy values on the default branch before changing the
caller or reverting the release in a second PR. Editing capacity inputs in
the removal PR would fail the base caller check.

If a previous migration removed explicit inputs, omitted values fall back
to built-ins between these two merges. Compare those values before
unenrolling. If this would change capacity, retain enrollment and restore
a known-good policy until an operator approves the transition. Keeping
the original inputs and matching the defaults for omissions avoids that
interval. Changing a catalog or publishing a blob alone cannot activate it.
