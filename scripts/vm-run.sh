#!/usr/bin/env bash
# Run the pipeline's execute steps against examples/command-app twice, on the
# runner and inside the VM (execute-vm: block), and hold the two to the same
# verdict and the same criterion outcomes (#314, phase 2). The steps are the
# ones .github/workflows/pipeline.yml ships, run as the scripts they are, as
# scripts/compose-boot.sh runs them.
#
#   scripts/vm-run.sh local <qare-vm image> <qare image>
#   scripts/vm-run.sh published <version>
#
# local: images built from this tree (CI). An image built here has no
# provenance attestation, so the one step that checks it, "Prepare the VM
# boundary", is stood in for: the guest's files are taken out of the local
# image and held to its VM.json, as that step does after it verifies. Then it
# proves the two ways the boundary fails closed: a runner with /dev/kvm
# withheld is refused by name by the pipeline's own prepare step, and a guest
# that does not report ready within its budget is blocked with its console;
# neither runs anything on the runner.
#
# published: the release's images (the release's vm-check), resolved and
# pulled by the pipeline's own "Pull the flavour image" step and its own
# "Prepare the VM boundary" step, which verifies the guest's provenance
# attestation against this repository's release workflow.
#
# Needs Linux on x86_64, /dev/kvm, docker and passwordless sudo: a
# GitHub-hosted runner. The checkout must be two commits deep, for the base
# side. Timings go to vm-run/timings.md and the step summary.
set -euo pipefail

mode="${1:?usage: scripts/vm-run.sh local <qare-vm image> <qare image> | published <version>}"
example=examples/command-app
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

RUNNER_TEMP="${RUNNER_TEMP:-$(mktemp -d)}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-$RUNNER_TEMP/vm-run-summary.md}"
# The steps' outputs are read from a file of this script's, not the job's.
GITHUB_OUTPUT="$RUNNER_TEMP/vm-run-output"
export RUNNER_TEMP GITHUB_STEP_SUMMARY GITHUB_OUTPUT
mkdir -p "$RUNNER_TEMP" vm-run
: > vm-run/timings.md

step() { node scripts/run-pipeline-step.mjs execute "$1"; }
now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN { printf "%.1f", b - a }'; }
fail() { echo "vm-run: $*" >&2; exit 1; }

case "$mode" in
  local)
    vm_image="${2:?usage: scripts/vm-run.sh local <qare-vm image> <qare image>}"
    image="${3:?usage: scripts/vm-run.sh local <qare-vm image> <qare image>}"
    image_tag="$image"
    image_digest="${image}@local"
    ;;
  published)
    version="${2:?usage: scripts/vm-run.sh published <version>}"
    : > "$GITHUB_OUTPUT"
    QARE_VERSION="$version" FLAVOUR=core step 'Pull the flavour image'
    image="$(sed -n 's/^digest=//p' "$GITHUB_OUTPUT" | tail -1)"
    image_tag="$(sed -n 's/^ref=//p' "$GITHUB_OUTPUT" | tail -1)"
    image_digest="$image"
    [ -n "$image" ] && [ -n "$image_tag" ] || fail "the pipeline's pull step named no image for $version"
    ;;
  *) fail "unknown mode $mode" ;;
esac

# What the prepare step leaves for the run step, from a local image.
stand_in_prepare() {
  local state="$RUNNER_TEMP/qare-vm" cid f
  rm -rf "$state"
  mkdir -p "$state/files"
  cid="$(docker create --platform linux/amd64 "$vm_image" /none)"
  for f in VM.json vmlinux kernel.config rootfs.img firecracker jailer qare-vm-run; do docker cp -q "$cid:/$f" "$state/files/$f"; done
  docker rm "$cid" > /dev/null
  (cd "$state/files" && jq -r '.files | to_entries[] | "\(.value)  \(.key)"' VM.json | sha256sum -c --quiet -) || fail "a file of $vm_image does not match its VM.json"
  printf '%s\n' "$vm_image" > "$state/image"
}

compose_containers() { docker ps -aq --filter label=com.docker.compose.project | sort; }

# One run of the plan through the pipeline's step, its evidence kept in $2.
# Sets code and wall.
run_plan() {
  local vm="$1" kept="$2" start
  rm -rf evidence
  cp "$example/plan.json" plan.json
  git worktree remove --force "$RUNNER_TEMP/qare-base" 2> /dev/null || true
  start="$(now)"
  code=0
  QARE_EXECUTE_VM="${vm:-off}" \
  IMAGE_REF="$image" \
  IMAGE_TAG_REF="${image_tag:-$image}" \
  IMAGE_DIGEST="${image_digest:-$image@local}" \
  BASE_SHA="$(git rev-parse 'HEAD^1')" \
  HEAD_SHA="$(git rev-parse HEAD)" \
  PR_NUMBER=0 \
  PROFILE="$example/.qa" \
  FLAKE_ATTEMPTS=2 \
  QUARANTINE=.qa \
  BUILD_CACHE= \
    step 'Run the plan' || code=$?
  wall="$(since "$start")"
  QARE_EXECUTE_VM="$vm" IMAGE_REF="$image" step 'Tear down what the run booted'
  rm -f plan.json
  git worktree remove --force "$RUNNER_TEMP/qare-base" 2> /dev/null || true
  rm -rf "$kept"
  if [ -d evidence ]; then mv evidence "$kept"; fi
}

outcomes() { jq -S '{verdict, criteria: [.criteria[] | {id, outcome}]}' "$1/result.json"; }

step "Find the runner's docker"
# The images the profile names, pulled before either run, so neither run's
# wall clock carries a registry pull: both start from what the runner has.
while IFS= read -r ref; do
  [ -n "$ref" ] && docker pull -q "$ref" > /dev/null
done < <(docker run --rm --network none -v "$PWD:$PWD:ro" -w "$PWD" "$image" qare boundary images --profile "$example/.qa")

# 1. On the runner, as every caller runs today.
run_plan off vm-run/evidence-runner
runner_code="$code" runner_wall="$wall"
[ -f vm-run/evidence-runner/result.json ] || fail "the run on the runner exited $runner_code and recorded no result.json"

# 2. Inside the VM.
if [ "$mode" = local ]; then
  stand_in_prepare
else
  QARE_EXECUTE_VM=block QARE_VERSION="$version" step 'Prepare the VM boundary'
  [ -f "$RUNNER_TEMP/qare-vm/image" ] || fail "the pipeline's prepare step did not prepare the published guest: $(cat "$RUNNER_TEMP/qare-vm/reason" 2> /dev/null)"
fi
before="$(compose_containers)"
run_plan block vm-run/evidence-vm
vm_code="$code" vm_wall="$wall"
[ -f vm-run/evidence-vm/result.json ] || fail "the run in the VM exited $vm_code and recorded no result.json"
[ "$(compose_containers)" = "$before" ] || fail "the run in the VM left a compose container on the runner's daemon"

echo "On the runner:"; outcomes vm-run/evidence-runner
echo "In the VM:"; outcomes vm-run/evidence-vm
if [ "$(outcomes vm-run/evidence-runner)" != "$(outcomes vm-run/evidence-vm)" ] || [ "$runner_code" != "$vm_code" ]; then
  jq '{verdict, criteria: [.criteria[] | {id, outcome, reason}]}' vm-run/evidence-vm/result.json >&2
  fail "the run in the VM (exit $vm_code) did not give the verdict and outcomes the run on the runner gave (exit $runner_code)"
fi
jq -e '.verdict == "passed" and ([.criteria[] | .outcome == "proven"] | all)' vm-run/evidence-vm/result.json > /dev/null \
  || fail "command-app did not pass in the VM"
# The evidence says where it ran, and the runner, not the guest, said it.
jq -e '.environment.boundary.mode == "block" and .environment.boundary.boundary == "vm" and .environment.boundary.network == "none" and .environment.boundary.monitor.name == "firecracker"' \
  vm-run/evidence-vm/result.json > /dev/null || fail "the VM run's result does not record its boundary: $(jq -c '.environment.boundary' vm-run/evidence-vm/result.json)"
jq -e '.boundary == "vm" and .network == "none" and .complete == true' vm-run/evidence-vm/boundary.json > /dev/null \
  || fail "the VM run has no boundary.json from the runner"
jq -e '.environment.boundary == null' vm-run/evidence-runner/result.json > /dev/null || fail "the run on the runner recorded a boundary it did not have"
grep -aq 'QARE-VM net none' "$RUNNER_TEMP/qare-vm/out/console.log" || fail "the guest did not report that it had no network interface"
jq -e '.schemaVersion == "1"' vm-run/evidence-vm/quarantine.json > /dev/null || fail "the VM run's quarantine store did not come back with its evidence"
cp "$RUNNER_TEMP/qare-vm/out/console.log" vm-run/vm-console.log
cp "$RUNNER_TEMP/qare-vm/out/timings.json" vm-run/vm-timings.json

{
  echo "### command-app, on the runner and inside the VM ($mode images)"
  echo
  echo "| | On the runner | Inside the VM |"
  echo "| --- | --- | --- |"
  echo "| Verdict | $(jq -r .verdict vm-run/evidence-runner/result.json) | $(jq -r .verdict vm-run/evidence-vm/result.json) |"
  echo "| Criteria proven | $(jq '[.criteria[] | select(.outcome == "proven")] | length' vm-run/evidence-runner/result.json) of $(jq '.criteria | length' vm-run/evidence-runner/result.json) | $(jq '[.criteria[] | select(.outcome == "proven")] | length' vm-run/evidence-vm/result.json) of $(jq '.criteria | length' vm-run/evidence-vm/result.json) |"
  echo "| \"Run the plan\" step, wall clock | ${runner_wall} s | ${vm_wall} s |"
  echo
  echo "Overhead of the VM: $(awk -v a="$runner_wall" -v b="$vm_wall" 'BEGIN { printf "%.1f", b - a }') s. Inside the VM step, in seconds (guest_ values are the guest's uptime): \`$(jq -c . vm-run/vm-timings.json)\`"
} | tee -a vm-run/timings.md >> "$GITHUB_STEP_SUMMARY"
echo "vm-run: command-app gave the same verdict and outcomes in the VM as on the runner ($(jq -r .verdict vm-run/evidence-vm/result.json)); runner ${runner_wall}s, VM ${vm_wall}s"

[ "$mode" = local ] || exit 0

# 3. /dev/kvm withheld: the pipeline's own prepare step refuses the run by
# name before it touches the registry, and the run step writes the refusal.
sudo mv /dev/kvm /dev/kvm.withheld
restore() { [ -e /dev/kvm.withheld ] && sudo mv /dev/kvm.withheld /dev/kvm; return 0; }
trap restore EXIT
QARE_EXECUTE_VM=block QARE_VERSION=0.0.0-not-published step 'Prepare the VM boundary'
before="$(compose_containers)"
run_plan block vm-run/evidence-no-kvm
restore
kvm='refused: unmet requirement: a VM boundary (execute-vm: block): /dev/kvm is not there on this runner. Nothing was provisioned.'
[ "$code" -eq 0 ] || fail "the run step exited $code on a refusal; a refusal it recorded exits 0"
[ "$(ls -A vm-run/evidence-no-kvm | tr '\n' ' ')" = "result.json " ] || fail "a refused run left more than its result: $(ls -A vm-run/evidence-no-kvm)"
jq -e --arg reason "$kvm" '.verdict == "refused" and ([.criteria[] | .outcome == "unverified" and .reason == $reason] | all) and .environment.boundary == {mode: "block", boundary: "none"}' \
  vm-run/evidence-no-kvm/result.json > /dev/null || fail "withholding /dev/kvm did not refuse the run by name: $(jq -c '{verdict, reason: .criteria[0].reason}' vm-run/evidence-no-kvm/result.json)"
[ "$(compose_containers)" = "$before" ] || fail "a run refused for /dev/kvm started something on the runner"
echo "vm-run: with /dev/kvm withheld the run was refused by name, and nothing ran on the runner"

# 4. A guest that never reports ready within its budget is stopped, and the
# run is blocked with the guest's console in the evidence.
stand_in_prepare
before="$(compose_containers)"
QARE_VM_READY_BUDGET_S=1 run_plan block vm-run/evidence-not-ready
[ "$code" -eq 2 ] || fail "a guest that never reported ready left the run step exiting $code, not 2 (blocked)"
jq -e '.verdict == "blocked" and ([.criteria[] | .outcome == "unverified" and (.reason | startswith("the VM boundary (execute-vm: block) did not start: the guest did not report ready within 1 seconds"))] | all)' \
  vm-run/evidence-not-ready/result.json > /dev/null || fail "a guest that never reported ready did not block the run by name: $(jq -c '{verdict, reason: .criteria[0].reason}' vm-run/evidence-not-ready/result.json)"
[ -s vm-run/evidence-not-ready/vm-console.log ] || fail "a blocked boot left no console in the evidence"
[ "$(compose_containers)" = "$before" ] || fail "a run whose guest never reported ready started something on the runner"
if pgrep -f 'firecracker.*--id qare-vm-' > /dev/null; then fail "a monitor outlived the run it was stopped for"; fi
echo "vm-run: a guest that never reported ready was stopped and the run blocked with its console, and nothing ran on the runner"
