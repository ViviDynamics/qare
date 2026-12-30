#!/usr/bin/env bash
# Run the pipeline's execute steps against an example profile that boots its
# app (examples/compose-app by default), and hold the result to a real boot
# (#209). The steps are the ones .github/workflows/pipeline.yml ships, run as
# the scripts they are: a caller's pipeline and this check cannot drift apart.
#
#   scripts/compose-boot.sh <image> [example]
#
# <image> is the qare image the run executes in. CI passes the core image it
# built from this tree. [example] is the example directory, holding .qa/ and
# plan.json: examples/compose-app boots from a compose file, and
# examples/command-app from a start command (#379), which the run turns into
# a compose project of its own. The base side is the commit before HEAD,
# which the checkout must carry (fetch-depth: 2 in a workflow).
set -euo pipefail

image="${1:?usage: scripts/compose-boot.sh <image> [example]}"
example="${2:-examples/compose-app}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

RUNNER_TEMP="${RUNNER_TEMP:-$(mktemp -d)}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-$RUNNER_TEMP/compose-boot-summary.md}"
export RUNNER_TEMP GITHUB_STEP_SUMMARY
mkdir -p "$RUNNER_TEMP"

rm -rf evidence
cp "$example/plan.json" plan.json
criteria="$(jq '.criteria | length' "$example/plan.json")"
# A base worktree an earlier run left behind would refuse the new one.
git worktree remove --force "$RUNNER_TEMP/qare-base" 2>/dev/null || true
cleanup() {
  rm -f plan.json
  git worktree remove --force "$RUNNER_TEMP/qare-base" 2>/dev/null || true
}
trap cleanup EXIT

step() {
  node scripts/run-pipeline-step.mjs execute "$1"
}

step "Find the runner's docker"
code=0
IMAGE_REF="$image" \
IMAGE_TAG_REF="$image" \
IMAGE_DIGEST="${image}@local" \
BASE_SHA="$(git rev-parse 'HEAD^1')" \
HEAD_SHA="$(git rev-parse HEAD)" \
PR_NUMBER=0 \
PROFILE="$example/.qa" \
TARGET_NAME= \
EXPECTED_DATASET= \
COMPANION_PRS= \
QARE_TARGET_FIXTURES= \
FLAKE_ATTEMPTS=2 \
QUARANTINE=.qa \
BUILD_CACHE= \
  step 'Run the plan' || code=$?

# Every project the run named: the head's, and the base's when the base
# commit carries the example too. A run that crashed may have left no
# evidence at all, and the teardown still runs first, as it does in the
# workflow, so nothing it booted outlives a failure here.
project=""
if [ -d evidence ]; then
  project="$(find evidence -name 'isolation*.json' -exec jq -r '.project // empty' {} + | sort -u | tr '\n' ' ')"
fi
running() {
  local name
  for name in $project; do
    docker ps -q --filter "label=com.docker.compose.project=$name"
  done
}
# The head's stack outlives the run: taking it down is the pipeline's step.
up_after_run="$(running)"
IMAGE_REF="$image" step 'Tear down what the run booted'

if [ ! -f evidence/result.json ]; then
  echo "the execute step exited $code and recorded no evidence/result.json" >&2
  exit 1
fi

jq '{verdict, egress, base: .base.status, criteria: [.criteria[] | {id, outcome, reason}]}' evidence/result.json
# Passed, with every criterion proven by a check that really ran: a blocked
# boot leaves them unverified, and that is the failure this exists to catch.
# The stack ran contained (#382), on internal networks with the run's
# resolver, and looked up nothing no stub declares.
if [ "$code" -ne 0 ] || ! jq -e --argjson criteria "$criteria" '
  .verdict == "passed" and
  (.criteria | length) == $criteria and
  ([.criteria[] | .outcome == "proven"] | all) and
  .egress.containment == "contained" and
  .egress.undeclared == []
' evidence/result.json > /dev/null; then
  echo "the execute step exited $code: the $example app did not boot contained, or a check against it did not pass" >&2
  exit 1
fi
if [ -z "${project// /}" ] || [ -z "$up_after_run" ]; then
  echo "the run named no compose project that was up when it finished, so the teardown step had nothing to prove" >&2
  exit 1
fi
left="$(running)"
if [ -n "$left" ]; then
  echo "the teardown step left a compose project of the run ($project) running: $left" >&2
  exit 1
fi
echo "compose boot: the execute step booted $example, all $criteria checks reached it, and the teardown step took the stack down"

# The pipeline's defaults ran (#380): one retry and a quarantine store. Every
# check passed its first attempt, so the store the run wrote, uploaded with
# the evidence, holds nothing.
if ! jq -e '.schemaVersion == "1" and (.records | length) == 0' evidence/quarantine.json > /dev/null; then
  echo "the run with the pipeline's default quarantine left no empty store in evidence/quarantine.json" >&2
  exit 1
fi

# The evidence names the kind of host that produced the result (#76): the
# run's container is Linux, and on a GitHub Actions runner the step hands in
# what the runner says it is.
if ! jq -e --arg runner "${RUNNER_ENVIRONMENT:-}" '
  .environment.host.os == "linux" and
  (.environment.host.arch | type) == "string" and
  (.environment.host.virtualisation | type) == "boolean" and
  (if $runner == "" then (.environment.host | has("runner") | not) else .environment.host.runner == $runner end)
' evidence/result.json > /dev/null; then
  echo "the result does not name the host that produced it: $(jq -c '.environment.host' evidence/result.json)" >&2
  exit 1
fi
echo "compose boot: the evidence names the host kind: $(jq -c '.environment.host' evidence/result.json)"

# An example with no profile that requires macOS is done here.
[ -d "$example/needs-macos" ] || exit 0

# The same app under a profile that requires macOS (#76), on this Linux
# runner: the run is refused by name before anything is provisioned. The
# step treats a refusal as the outcome it is and exits 0; what it leaves is
# a result and nothing a boot would have left.
booted="$RUNNER_TEMP/qare-compose-boot-evidence"
rm -rf "$booted"
mv evidence "$booted"
cp "$example/plan.json" plan.json
git worktree remove --force "$RUNNER_TEMP/qare-base" 2>/dev/null || true
code=0
IMAGE_REF="$image" \
IMAGE_TAG_REF="$image" \
IMAGE_DIGEST="${image}@local" \
BASE_SHA="$(git rev-parse 'HEAD^1')" \
HEAD_SHA="$(git rev-parse HEAD)" \
PR_NUMBER=0 \
PROFILE="$example/needs-macos" \
TARGET_NAME= \
EXPECTED_DATASET= \
COMPANION_PRS= \
QARE_TARGET_FIXTURES= \
FLAKE_ATTEMPTS=1 \
QUARANTINE= \
BUILD_CACHE= \
  step 'Run the plan' || code=$?
refusal='refused: unmet requirement: a macos host (requires.os): this host is linux. Nothing was provisioned.'
left_by_refusal="$(ls -A evidence 2>/dev/null | tr '\n' ' ')"
if [ "$code" -ne 0 ] || [ "$left_by_refusal" != "result.json " ] || ! jq -e --arg reason "$refusal" '
  .verdict == "refused" and
  .requirements == {os: "macos"} and
  .environment.host.os == "linux" and
  (has("base") | not) and
  (.criteria | length) == 2 and
  ([.criteria[] | .outcome == "unverified" and .reason == $reason] | all)
' evidence/result.json > /dev/null; then
  echo "the execute step exited $code and left [$left_by_refusal]: a run that requires macOS was not refused by name before provisioning on this host" >&2
  [ -f evidence/result.json ] && jq '{verdict, requirements, host: .environment.host, criteria: [.criteria[] | {id, outcome, reason}]}' evidence/result.json >&2
  exit 1
fi
jq '{verdict, requirements, host: .environment.host, reason: .criteria[0].reason}' evidence/result.json
# Both runs' evidence is kept: the refusal beside the boot it did not make.
mv evidence "$booted/requires-macos"
mv "$booted" evidence
echo "placement: a run that requires macOS was refused on this Linux host before anything was provisioned"
