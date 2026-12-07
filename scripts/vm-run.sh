#!/usr/bin/env bash
# Run the pipeline's execute steps against qare's booted examples twice, on
# the runner and inside the VM (execute-vm: block), and hold the two to the
# same verdict, the same criterion outcomes and the same egress record
# (#314, phases 2 and 3). The steps are the ones .github/workflows/pipeline.yml
# ships, run as the scripts they are, as scripts/compose-boot.sh runs them.
#
#   scripts/vm-run.sh local <qare-vm image> <qare image>
#   scripts/vm-run.sh published <version>
#
# The examples: command-app boots from a start command; compose-app builds
# its image and runs a suite through `docker compose exec` in the booted
# service; pinned-app builds, pins addresses, seeds through `docker compose
# exec` and answers a vendor with a stub; egress-app is refused for the
# vendor no stub declares, by the stack's own record, on both sides. Then
# internet-build-app, inside the VM only: its build fetches from the internet,
# and the VM has no network, so the run is blocked naming the build.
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

# The guest, prepared once: the prepare step's work does not change between runs.
prepare() {
  if [ "$mode" = local ]; then
    stand_in_prepare
  else
    QARE_EXECUTE_VM=block QARE_VERSION="$version" step 'Prepare the VM boundary'
    [ -f "$RUNNER_TEMP/qare-vm/image" ] || fail "the pipeline's prepare step did not prepare the published guest: $(cat "$RUNNER_TEMP/qare-vm/reason" 2> /dev/null)"
  fi
}

compose_containers() { docker ps -aq --filter label=com.docker.compose.project | sort; }

# One run of an example's plan through the pipeline's step, its evidence kept
# in $3. Sets code and wall.
run_plan() {
  local vm="$1" example="$2" kept="$3" start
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
  if [ "$vm" = block ] && [ -d "$RUNNER_TEMP/qare-vm/out" ]; then
    cp "$RUNNER_TEMP/qare-vm/out/console.log" "$kept.console.log" 2> /dev/null || true
    cp "$RUNNER_TEMP/qare-vm/out/timings.json" "$kept.timings.json" 2> /dev/null || true
  fi
}

# What the two sides must agree on: the verdict, each criterion's outcome, and
# what the stack's own record of its egress says.
outcomes() { jq -S '{verdict, criteria: [.criteria[] | {id, outcome}], egress: (.egress // {} | {containment, undeclared})}' "$1/result.json"; }

step "Find the runner's docker"
# The images the examples name, pulled before any run, so no run's wall clock
# carries a registry pull: every run starts from what the runner has. The
# list is the one the run step itself hands into the VM.
list_images() {
  local example="$1"
  docker run --rm --network none -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:$PWD:ro" -w "$PWD" \
    -v "$RUNNER_TEMP/qare-docker-client/docker:/usr/bin/docker:ro" \
    -v "$RUNNER_TEMP/qare-docker-client/docker-compose:/usr/local/lib/docker/cli-plugins/docker-compose:ro" \
    "$image" qare boundary images --plan "$example/plan.json" --id pr-0 --repo "$PWD" --base "$(git rev-parse 'HEAD^1')" \
    --head "$(git rev-parse HEAD)" --profile "$example/.qa" --evidence evidence
}

pinned_db=busybox:1.36@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
compared=(examples/command-app examples/compose-app examples/pinned-app examples/egress-app)
for example in "${compared[@]}" examples/internet-build-app; do
  while IFS= read -r ref; do
    [ -n "$ref" ] && docker pull -q --platform linux/amd64 "$ref" > /dev/null
  done < <(list_images "$example" | jq -r '.images[].ref')
done

prepare
rows=()
for example in "${compared[@]}"; do
  name="$(basename "$example")"
  # 1. On the runner, as every caller runs today.
  run_plan off "$example" "vm-run/$name-runner"
  runner_code="$code" runner_wall="$wall"
  [ -f "vm-run/$name-runner/result.json" ] || fail "$name on the runner exited $runner_code and recorded no result.json"
  # 2. Inside the VM.
  before="$(compose_containers)"
  run_plan block "$example" "vm-run/$name-vm"
  vm_code="$code" vm_wall="$wall"
  [ -f "vm-run/$name-vm/result.json" ] || fail "$name in the VM exited $vm_code and recorded no result.json"
  [ "$(compose_containers)" = "$before" ] || fail "$name in the VM left a compose container on the runner's daemon"

  echo "$name on the runner:"; outcomes "vm-run/$name-runner"
  echo "$name in the VM:"; outcomes "vm-run/$name-vm"
  if [ "$(outcomes "vm-run/$name-runner")" != "$(outcomes "vm-run/$name-vm")" ] || [ "$runner_code" != "$vm_code" ]; then
    jq '{verdict, egress, criteria: [.criteria[] | {id, outcome, reason}]}' "vm-run/$name-vm/result.json" >&2
    fail "$name in the VM (exit $vm_code) did not give the verdict, outcomes and egress record the run on the runner gave (exit $runner_code)"
  fi
  # What each example must come to, whichever side it ran on.
  if [ "$name" = egress-app ]; then
    jq -e '.verdict == "refused" and ([.criteria[] | .outcome == "proven"] | all) and .egress.containment == "contained" and .egress.undeclared == ["api.undeclared-vendor.example"]' \
      "vm-run/$name-vm/result.json" > /dev/null || fail "egress-app in the VM was not refused for its undeclared vendor alone by the stack's record"
  else
    jq -e '.verdict == "passed" and ([.criteria[] | .outcome == "proven"] | all)' "vm-run/$name-vm/result.json" > /dev/null || fail "$name did not pass in the VM"
  fi
  # The evidence says where it ran, and the runner, not the guest, said it,
  # with every image it handed in by the digest its pull resolved.
  jq -e '.environment.boundary.mode == "block" and .environment.boundary.boundary == "vm" and .environment.boundary.network == "none" and .environment.boundary.monitor.name == "firecracker"' \
    "vm-run/$name-vm/result.json" > /dev/null || fail "$name's VM result does not record its boundary: $(jq -c '.environment.boundary' "vm-run/$name-vm/result.json")"
  jq -e '.boundary == "vm" and .network == "none" and .complete == true and ([.images[] | .handedIn and (.digest | test("^sha256:[0-9a-f]{64}$"))] | all)' \
    "vm-run/$name-vm/boundary.json" > /dev/null || fail "$name's VM run has no boundary.json from the runner naming the images it handed in by digest: $(jq -c '.images' "vm-run/$name-vm/boundary.json" 2> /dev/null)"
  jq -e '[.images[].ref] | index("busybox:1.36") != null' "vm-run/$name-vm/boundary.json" > /dev/null || fail "$name's VM run did not hand in busybox:1.36, which its stack names"
  # pinned-app's database is pinned by digest: it ran in the VM from the copy
  # handed in under that reference, at that digest.
  if [ "$name" = pinned-app ]; then
    jq -e --arg ref "$pinned_db" '[.images[] | select(.ref == $ref and .handedIn and .digest == ($ref | sub("^.*@"; "")))] | length == 1' "vm-run/$name-vm/boundary.json" > /dev/null \
      || fail "pinned-app's database image, pinned by digest, was not handed in at its digest: $(jq -c '.images' "vm-run/$name-vm/boundary.json")"
  fi
  jq -e '.environment.boundary == null' "vm-run/$name-runner/result.json" > /dev/null || fail "$name on the runner recorded a boundary it did not have"
  grep -aq 'QARE-VM net none' "vm-run/$name-vm.console.log" || fail "the guest that ran $name did not report that it had no network interface"
  jq -e '.schemaVersion == "1"' "vm-run/$name-vm/quarantine.json" > /dev/null || fail "$name's quarantine store did not come back with its evidence"
  rows+=("| $name | $(jq -r .verdict "vm-run/$name-runner/result.json") | $(jq -r .verdict "vm-run/$name-vm/result.json") | ${runner_wall} s | ${vm_wall} s | $(awk -v a="$runner_wall" -v b="$vm_wall" 'BEGIN { printf "%.1f", b - a }') s | \`$(jq -c . "vm-run/$name-vm.timings.json")\` |")
  echo "vm-run: $name gave the same verdict, outcomes and egress record in the VM as on the runner ($(jq -r .verdict "vm-run/$name-vm/result.json")); runner ${runner_wall}s, VM ${vm_wall}s"
done

# 3. A build that fetches from the internet, inside the VM only: the VM has no
# network, so the build fails, and the run is blocked naming the build and
# the step that fetched.
before="$(compose_containers)"
run_plan block examples/internet-build-app vm-run/internet-build-app-vm
internet_wall="$wall"
[ "$code" -eq 2 ] || fail "internet-build-app in the VM left the run step exiting $code, not 2 (blocked)"
# The build got past its pinned FROM, in the guest, and failed at the step
# that fetched: not at a base image it had to ask a registry for.
jq -e '.verdict == "blocked" and ([.criteria[] | .outcome == "unverified" and ((.reason // "") | contains("compose build exited") and contains("process \"/bin/sh -c wget") and contains("did not complete successfully") and (contains("failed to resolve source metadata") | not))] | all)' \
  vm-run/internet-build-app-vm/result.json > /dev/null || fail "internet-build-app was not blocked naming its build and the step that fetched: $(jq -c '[.criteria[] | {outcome, reason}]' vm-run/internet-build-app-vm/result.json)"
[ "$(compose_containers)" = "$before" ] || fail "internet-build-app in the VM left a compose container on the runner's daemon"
echo "vm-run: internet-build-app's build could not fetch inside the VM, and the run was blocked naming the build: $(jq -r '.criteria[0].reason' vm-run/internet-build-app-vm/result.json | head -c 400)"

{
  echo "### qare's booted examples, on the runner and inside the VM ($mode images)"
  echo
  echo "| Example | On the runner | Inside the VM | \"Run the plan\" on the runner | Inside the VM | Overhead | Inside the VM step, in seconds (guest_ values are the guest's uptime) |"
  echo "| --- | --- | --- | --- | --- | --- | --- |"
  printf '%s\n' "${rows[@]}"
  echo "| internet-build-app | not run | $(jq -r .verdict vm-run/internet-build-app-vm/result.json), naming the build | | ${internet_wall} s | | \`$(jq -c . vm-run/internet-build-app-vm.timings.json)\` |"
} | tee -a vm-run/timings.md >> "$GITHUB_STEP_SUMMARY"

[ "$mode" = local ] || exit 0

# 4. /dev/kvm withheld: the pipeline's own prepare step refuses the run by
# name before it touches the registry, and the run step writes the refusal.
example=examples/command-app
sudo mv /dev/kvm /dev/kvm.withheld
restore() { [ -e /dev/kvm.withheld ] && sudo mv /dev/kvm.withheld /dev/kvm; return 0; }
trap restore EXIT
QARE_EXECUTE_VM=block QARE_VERSION=0.0.0-not-published step 'Prepare the VM boundary'
before="$(compose_containers)"
run_plan block "$example" vm-run/evidence-no-kvm
restore
kvm='refused: unmet requirement: a VM boundary (execute-vm: block): /dev/kvm is not there on this runner. Nothing was provisioned.'
[ "$code" -eq 0 ] || fail "the run step exited $code on a refusal; a refusal it recorded exits 0"
[ "$(ls -A vm-run/evidence-no-kvm | tr '\n' ' ')" = "result.json " ] || fail "a refused run left more than its result: $(ls -A vm-run/evidence-no-kvm)"
jq -e --arg reason "$kvm" '.verdict == "refused" and ([.criteria[] | .outcome == "unverified" and .reason == $reason] | all) and .environment.boundary == {mode: "block", boundary: "none"}' \
  vm-run/evidence-no-kvm/result.json > /dev/null || fail "withholding /dev/kvm did not refuse the run by name: $(jq -c '{verdict, reason: .criteria[0].reason}' vm-run/evidence-no-kvm/result.json)"
[ "$(compose_containers)" = "$before" ] || fail "a run refused for /dev/kvm started something on the runner"
echo "vm-run: with /dev/kvm withheld the run was refused by name, and nothing ran on the runner"

# 5. A guest that never reports ready within its budget is stopped, and the
# run is blocked with the guest's console in the evidence.
stand_in_prepare
before="$(compose_containers)"
QARE_VM_READY_BUDGET_S=1 run_plan block "$example" vm-run/evidence-not-ready
[ "$code" -eq 2 ] || fail "a guest that never reported ready left the run step exiting $code, not 2 (blocked)"
jq -e '.verdict == "blocked" and ([.criteria[] | .outcome == "unverified" and (.reason | startswith("the VM boundary (execute-vm: block) did not start: the guest did not report ready within 1 seconds"))] | all)' \
  vm-run/evidence-not-ready/result.json > /dev/null || fail "a guest that never reported ready did not block the run by name: $(jq -c '{verdict, reason: .criteria[0].reason}' vm-run/evidence-not-ready/result.json)"
[ -s vm-run/evidence-not-ready/vm-console.log ] || fail "a blocked boot left no console in the evidence"
[ "$(compose_containers)" = "$before" ] || fail "a run whose guest never reported ready started something on the runner"
if pgrep -f 'firecracker.*--id qare-vm-' > /dev/null; then fail "a monitor outlived the run it was stopped for"; fi
echo "vm-run: a guest that never reported ready was stopped and the run blocked with its console, and nothing ran on the runner"
