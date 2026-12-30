#!/usr/bin/env bash
# Run the pipeline's own steps for the opt-in build cache (#381) against
# examples/compose-app, for real: the main lane's run writes the cache, and a
# pull request's run reads it and writes none. The steps are the ones
# .github/workflows/pipeline.yml ships, run as the scripts they are, as
# scripts/compose-boot.sh runs execute's.
#
#   scripts/build-cache-boot.sh <image> [<tag ref>]
#
# <image> is the qare image the run executes in. CI passes the core image it
# built from this tree; the release's vm-check passes the published one by
# its digest, with its release tag as <tag ref>. actions/cache is not run
# here: between the two runs this script moves the directory main_execute
# saves to where execute restores it, which is what the save and the restore
# do between two runs.
#
# With QARE_EXECUTE_VM=block in its environment (#314, phase 6), both runs
# execute inside the VM, from the guest the caller prepared in
# $RUNNER_TEMP/qare-vm (scripts/vm-run.sh does): no builder is made on the
# runner, the guest's own daemon reads the cache handed in on the inputs disk,
# and main_execute's guest writes the next one to a disk of its own, which
# qare's extractor lays out where the save step reads it. Each VM boots a
# daemon with nothing built, so the pull request's run has only the restored
# cache to go on.
set -euo pipefail

image="${1:?usage: scripts/build-cache-boot.sh <image> [<tag ref>]}"
image_tag="${2:-$image}"
case "$image" in
  *@sha256:*) image_digest="$image" ;;
  *) image_digest="${image}@local" ;;
esac
vm="${QARE_EXECUTE_VM:-off}"
export QARE_EXECUTE_VM="$vm"
example=examples/compose-app
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

RUNNER_TEMP="${RUNNER_TEMP:-$(mktemp -d)}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-$RUNNER_TEMP/build-cache-summary.md}"
export RUNNER_TEMP GITHUB_STEP_SUMMARY
export GITHUB_RUN_ID="${GITHUB_RUN_ID:-0}" GITHUB_RUN_ATTEMPT="${GITHUB_RUN_ATTEMPT:-1}"
mkdir -p "$RUNNER_TEMP"
cache="$RUNNER_TEMP/qare-build-cache"
written="$RUNNER_TEMP/qare-build-cache-new"
rm -rf "$cache" "$written" evidence

cleanup() {
  rm -f plan.json
  git worktree remove --force "$RUNNER_TEMP/qare-base" 2>/dev/null || true
  GITHUB_JOB=main_execute step main_execute "Remove the build cache's builder" > /dev/null 2>&1 || true
}
trap cleanup EXIT

step() {
  node scripts/run-pipeline-step.mjs "$1" "$2"
}

passed() {
  jq -e '.verdict == "passed" and ([.criteria[] | .outcome == "proven"] | all)' evidence/result.json > /dev/null
}

# Where the run executed, as its evidence says: inside the VM under block,
# with a whole boundary that refused nothing, and on the runner otherwise.
where() {
  if [ "$vm" = block ]; then
    jq -e '.environment.boundary.mode == "block" and .environment.boundary.boundary == "vm" and .environment.boundary.refused == null and .environment.boundary.incomplete == null' evidence/result.json > /dev/null \
      && jq -e '.complete == true and ([.lookups[] | .allowed] | all) and ([.connections[] | .allowed] | all)' evidence/boundary.json > /dev/null
  else
    jq -e '.environment.boundary == null' evidence/result.json > /dev/null
  fi
}

if [ "$vm" = block ] && [ ! -f "$RUNNER_TEMP/qare-vm/image" ]; then
  echo "QARE_EXECUTE_VM is block and no guest is prepared in $RUNNER_TEMP/qare-vm: scripts/vm-run.sh prepares one" >&2
  exit 1
fi

# The main lane's run: the builder, then the run, which exports the layers
# of every service that builds. Inside the VM the guest's daemon is the
# builder, and the step makes none on the runner.
export GITHUB_JOB=main_execute
step main_execute "Find the runner's docker"
step main_execute "Make the build cache's builder"
if [ "$vm" = block ]; then
  if [ -f "$RUNNER_TEMP/qare-buildx-builder" ]; then
    echo "the builder step made a builder on the runner for a run that executes inside the VM" >&2
    exit 1
  fi
elif [ ! -f "$RUNNER_TEMP/qare-buildx-builder" ]; then
  echo "the builder step made no builder, so the cache was never exercised" >&2
  exit 1
fi
cp "$example/plan.json" plan.json
code=0
IMAGE_REF="$image" IMAGE_TAG_REF="$image_tag" IMAGE_DIGEST="$image_digest" \
HEAD_SHA="$(git rev-parse HEAD)" RUN_ID=0 RUN_ATTEMPT=1 PROFILE="$example/.qa" \
TARGET_NAME= \
EXPECTED_DATASET= \
COMPANION_PRS= \
QARE_TARGET_FIXTURES= \
FLAKE_ATTEMPTS=1 QUARANTINE= BUILD_CACHE=true \
  step main_execute 'Run the plan on main' || code=$?
IMAGE_REF="$image" step main_execute 'Tear down what the run booted'
if [ "$code" -ne 0 ] || ! passed; then
  echo "the main lane's run with the build cache exited $code and did not pass" >&2
  [ -f evidence/result.json ] && jq '{verdict, criteria: [.criteria[] | {id, outcome, reason}]}' evidence/result.json >&2
  exit 1
fi
if ! where; then
  echo "the main lane's run did not execute where QARE_EXECUTE_VM ($vm) says: $(jq -c '.environment.boundary' evidence/result.json)" >&2
  exit 1
fi
if [ ! -f "$written/web/index.json" ]; then
  echo "the main lane's run passed but wrote no cache for the web service in $written" >&2
  ls -R "$written" >&2 || true
  exit 1
fi
echo "build cache: the main lane's run ($vm) wrote the web service's layers ($(du -sh "$written/web" | cut -f1))"

# What the save and the next restore do: the written cache becomes the one
# restored, in place of whatever the directory held. On the runner the
# builder's own cache and the built image are cleared, so the next build has
# only the restored cache to go on; a VM starts with neither.
rm -rf "$cache"
mv "$written" "$cache"
[ -f "$cache/web/index.json" ] || { echo "the written cache is not where the next run restores it" >&2; exit 1; }
if [ "$vm" != block ]; then
  BUILDX_CONFIG="$RUNNER_TEMP/qare-buildx" docker buildx prune --builder "$(cat "$RUNNER_TEMP/qare-buildx-builder")" --all --force > /dev/null
fi
rm -rf evidence

# A pull request's run: it reads the cache and writes none.
export GITHUB_JOB=execute
code=0
cp "$example/plan.json" plan.json
IMAGE_REF="$image" IMAGE_TAG_REF="$image_tag" IMAGE_DIGEST="$image_digest" \
BASE_SHA="$(git rev-parse 'HEAD^1')" HEAD_SHA="$(git rev-parse HEAD)" PR_NUMBER=0 PROFILE="$example/.qa" \
TARGET_NAME= \
EXPECTED_DATASET= \
COMPANION_PRS= \
QARE_TARGET_FIXTURES= \
FLAKE_ATTEMPTS=1 QUARANTINE= BUILD_CACHE=true \
  step execute 'Run the plan' || code=$?
IMAGE_REF="$image" step execute 'Tear down what the run booted'
if [ "$code" -ne 0 ] || ! passed; then
  echo "the pull request's run with the build cache exited $code and did not pass" >&2
  [ -f evidence/result.json ] && jq '{verdict, criteria: [.criteria[] | {id, outcome, reason}]}' evidence/result.json >&2
  exit 1
fi
if ! where; then
  echo "the pull request's run did not execute where QARE_EXECUTE_VM ($vm) says: $(jq -c '.environment.boundary' evidence/result.json)" >&2
  exit 1
fi
if [ -d "$written" ] && [ -n "$(ls -A "$written")" ]; then
  echo "the pull request's run wrote a cache to $written: only the main lane may write one" >&2
  exit 1
fi
echo "build cache: the pull request's run ($vm) was handed the cache, passed, and wrote none"
