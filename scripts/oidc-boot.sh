#!/usr/bin/env bash
# Run the pipeline's execute steps against examples/oidc-app (#454), and hold
# the result to a sign-in through an identity provider running in a
# contained stack: the app signs in only through OpenID Connect, its stub
# provider publishes no port, and a flow follows the browser to the provider
# by the issuer's host name, through the stack's relay, and back to the app
# signed in. The app reaches the same provider by the same name through the
# stack's resolver. The steps are the ones .github/workflows/pipeline.yml
# ships, run as the scripts they are.
#
#   scripts/oidc-boot.sh <web image>
#
# <web image> is the qare web image the run executes in, since the flow
# needs a browser. CI passes the one it built from this tree. The base side
# is the commit before HEAD, which the checkout must carry (fetch-depth: 2 in
# a workflow).
set -euo pipefail

image="${1:?usage: scripts/oidc-boot.sh <web image>}"
example=examples/oidc-app
issuer_host=idp.qa.test
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

RUNNER_TEMP="${RUNNER_TEMP:-$(mktemp -d)}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-$RUNNER_TEMP/oidc-boot-summary.md}"
export RUNNER_TEMP GITHUB_STEP_SUMMARY
mkdir -p "$RUNNER_TEMP"

rm -rf evidence
cp "$example/plan.json" plan.json
criteria="$(jq '.criteria | length' "$example/plan.json")"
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
FLAKE_ATTEMPTS=1 \
QUARANTINE= \
BUILD_CACHE= \
  step 'Run the plan' || code=$?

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
networks() {
  local name
  for name in $project; do
    docker network ls -q --filter "label=com.docker.compose.project=$name"
  done
}
container() {
  local name
  for name in $project; do
    docker ps -q --filter "label=com.docker.compose.project=$name" --filter "label=com.docker.compose.service=$1" || true
  done | sed -n 1p
}
up_after_run="$(running)"

# The provider publishes nothing of its own; the relay publishes its port,
# on loopback alone, beside the app's.
problems=""
idp="$(container idp)"
relay="$(container qare-egress-relay)"
idp_published="$( [ -n "$idp" ] && docker inspect -f '{{json .NetworkSettings.Ports}}' "$idp" | jq -c '[to_entries[] | .value // [] | .[]]' || echo 'null')"
relay_published="$( [ -n "$relay" ] && docker inspect -f '{{json .NetworkSettings.Ports}}' "$relay" | jq -c '[to_entries[] | .value // [] | .[] | .HostIp]' || echo 'null')"
echo "the provider publishes: $idp_published"
echo "the relay publishes on: $relay_published"
[ "$idp_published" = "[]" ] || problems="$problems the provider service publishes a port of its own;"
jq -e 'length == 2 and all(. == "127.0.0.1")' <<< "$relay_published" > /dev/null || problems="$problems the relay does not publish the app's port and the provider's, on loopback alone;"

IMAGE_REF="$image" step 'Tear down what the run booted'

if [ ! -f evidence/result.json ]; then
  echo "the execute step exited $code and recorded no evidence/result.json" >&2
  exit 1
fi
jq '{verdict, egress, base: .base.status, criteria: [.criteria[] | {id, outcome, reason}]}' evidence/result.json

# Both flows passed: the browser reached the provider's page by the
# issuer's host name and came back signed in, and the dashboard turned a
# signed-out visitor away. The stack ran contained, and the provider's host
# is in the record as the declared stub the app dialed.
if [ "$code" -ne 0 ] || ! jq -e --argjson criteria "$criteria" --arg host "$issuer_host" '
  .verdict == "passed" and
  (.criteria | length) == $criteria and
  ([.criteria[] | .outcome == "proven"] | all) and
  .egress.containment == "contained" and
  .egress.undeclared == [] and
  (.egress.declared | index($host)) != null
' evidence/result.json > /dev/null; then
  echo "the execute step exited $code: the $example stack did not boot contained, or a flow did not sign in through $issuer_host" >&2
  exit 1
fi
if [ -n "$problems" ]; then
  echo "the $example run passed, but not the way the relay should carry it:$problems" >&2
  exit 1
fi

if [ -z "${project// /}" ] || [ -z "$up_after_run" ]; then
  echo "the run named no compose project that was up when it finished, so the teardown step had nothing to prove" >&2
  exit 1
fi
left="$(running)$(networks)"
if [ -n "$left" ]; then
  echo "the teardown step left a container or network of the run ($project) behind: $left" >&2
  exit 1
fi
echo "oidc boot: $example booted contained, a flow signed in through the provider at $issuer_host by the relay and landed on the dashboard, and the teardown took everything down"
