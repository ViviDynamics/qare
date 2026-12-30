#!/usr/bin/env bash
# Run the pipeline's execute steps against qare's examples twice, on the
# runner and inside the VM (execute-vm: block), and hold the two to the same
# verdict, the same criterion outcomes and the same egress record (#314,
# phases 2 to 6). The steps are the ones .github/workflows/pipeline.yml
# ships, run as the scripts they are, as scripts/compose-boot.sh runs them.
#
#   scripts/vm-run.sh local <qare-vm image> <qare image> <qare web image>
#   scripts/vm-run.sh published <version>
#
# The examples: command-app boots from a start command; compose-app builds
# its image and runs a suite through `docker compose exec` in the booted
# service; pinned-app builds, pins addresses, seeds through `docker compose
# exec` and answers a vendor with a stub; egress-app is refused for the
# vendor no stub declares, by the stack's own record, on both sides;
# outbound-app builds on a base pinned by digest and fetches from the host its
# outbound.hosts declares; target-site checks a public site and fetches from
# the one other host it declares. Inside the VM every lookup and connection
# leaves through the runner's allow list, every connection on ports 80 and
# 443 through the name proxy, for the declared name it asked for, and each
# run's boundary.json says what left.
#
# Then, inside the VM only: internet-build-app, whose build fetches from a
# host it does not declare, is refused naming the host; boundary-app's suite,
# root in the guest, reaches its declared host and tries an undeclared name,
# a stub's host, a literal address, the metadata and platform addresses, the
# runner's own address, UDP and IPv6, and the run is refused naming each;
# names-app's suite reaches its declared target by name on 80 and 443 and a
# declared bare address over TLS with no server name, and asks the target's
# own address for another name, over TLS and HTTP, and for no name at all,
# and the run is refused naming each of those four.
#
# Last, the default (phase 5's flip): the job's QARE_EXECUTE_VM is empty, as
# the pipeline's execute job has it for a caller who leaves execute-vm unset,
# and the workflow runs the pipeline's own step that chooses for that caller
# before this script, on this GitHub-hosted runner. This script takes the
# choice from its environment and requires block. bare-target-app, whose
# target is a bare address, runs under it: the target is reached over TLS with
# no server name and over HTTP with no Host header, and the run is refused,
# naming TLS with no server name at a declared name's address and at an
# address no profile names.
#
# Then phase 6, inside the VM: the main lane's run (main_execute's own step)
# writes compose-app's build cache from the guest, on a disk of its own, and a
# pull request's run is handed it on the inputs disk and writes none
# (scripts/build-cache-boot.sh); and the desktop example's prebuilt
# artefacts reach the guest in the workspace, where a client profile's cell
# installs, launches and drives each build, a defect is named a regression
# and a failed install blocks the run (scripts/client-provision.sh, in the
# web image).
#
# local: images built from this tree (CI). An image built here has no
# provenance attestation, so the one step that checks it, "Prepare the VM
# boundary", is stood in for: the guest's files are taken out of the local
# image and held to its VM.json, as that step does after it verifies. Then it
# proves the two ways the boundary fails closed: a runner with /dev/kvm
# withheld is refused by name by the pipeline's own prepare step, and a guest
# that does not report ready within its budget is blocked with its console;
# neither runs anything on the runner. Then the network boundary's own: a
# resolver that dies mid-run, and a firewall record that reaches its bound,
# each leave the run blocked; the resolver's death takes the name proxy in
# its process with it, and the reason names both.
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
# What the pipeline's own step chose for a caller who leaves execute-vm
# unset, on this runner, read before anything here sets it for a step.
default_choice="${QARE_EXECUTE_VM:-}"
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
    usage='usage: scripts/vm-run.sh local <qare-vm image> <qare image> <qare web image>'
    vm_image="${2:?$usage}"
    image="${3:?$usage}"
    web="${4:?$usage}"
    image_tag="$image"
    image_digest="${image}@local"
    web_tag="$web"
    ;;
  published)
    version="${2:?usage: scripts/vm-run.sh published <version>}"
    : > "$GITHUB_OUTPUT"
    QARE_VERSION="$version" FLAVOUR=core step 'Pull the flavour image'
    image="$(sed -n 's/^digest=//p' "$GITHUB_OUTPUT" | tail -1)"
    image_tag="$(sed -n 's/^ref=//p' "$GITHUB_OUTPUT" | tail -1)"
    image_digest="$image"
    [ -n "$image" ] && [ -n "$image_tag" ] || fail "the pipeline's pull step named no image for $version"
    # The web flavour, for the client profile's cell (phase 6).
    : > "$GITHUB_OUTPUT"
    QARE_VERSION="$version" FLAVOUR=web step 'Pull the flavour image'
    web="$(sed -n 's/^digest=//p' "$GITHUB_OUTPUT" | tail -1)"
    web_tag="$(sed -n 's/^ref=//p' "$GITHUB_OUTPUT" | tail -1)"
    [ -n "$web" ] && [ -n "$web_tag" ] || fail "the pipeline's pull step named no web image for $version"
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
    QARE_EXECUTE_VM=block QARE_VERSION="$version" FLAVOUR=core step 'Prepare the VM boundary'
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
  TARGET_NAME= \
  EXPECTED_DATASET= \
  COMPANION_PRS= \
  QARE_TARGET_FIXTURES= \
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
compared=(examples/command-app examples/compose-app examples/pinned-app examples/egress-app examples/outbound-app examples/target-site)
for example in "${compared[@]}" examples/internet-build-app examples/boundary-app examples/names-app examples/bare-target-app; do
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
  if [ "$name" = target-site ]; then
    jq -e '.verdict == "passed" and ([.criteria[] | .outcome == "proven"] | all) and .target.url != null' "vm-run/$name-vm/result.json" > /dev/null || fail "target-site did not pass in the VM"
  elif [ "$name" = egress-app ]; then
    jq -e '.verdict == "refused" and ([.criteria[] | .outcome == "proven"] | all) and .egress.containment == "contained" and .egress.undeclared == ["api.undeclared-vendor.example"]' \
      "vm-run/$name-vm/result.json" > /dev/null || fail "egress-app in the VM was not refused for its undeclared vendor alone by the stack's record"
  else
    jq -e '.verdict == "passed" and ([.criteria[] | .outcome == "proven"] | all)' "vm-run/$name-vm/result.json" > /dev/null || fail "$name did not pass in the VM"
  fi
  # The evidence says where it ran, and the runner, not the guest, said it,
  # with every image it handed in by the digest its pull resolved.
  # The network boundary (phase 4): the runner, not the guest, wrote the
  # record, the allow list was the profile's, and nothing was refused.
  jq -e '.environment.boundary.mode == "block" and .environment.boundary.boundary == "vm" and .environment.boundary.network == "allow-list" and .environment.boundary.monitor.name == "firecracker" and .environment.boundary.refused == null and .environment.boundary.incomplete == null' \
    "vm-run/$name-vm/result.json" > /dev/null || fail "$name's VM result does not record a whole boundary that refused nothing: $(jq -c '.environment.boundary' "vm-run/$name-vm/result.json")"
  jq -e '.boundary == "vm" and .network == "allow-list" and .complete == true and ([.lookups[] | .allowed] | all) and ([.connections[] | .allowed] | all) and ([.proxied[] | .allowed] | all) and .ipv6Packets == 0 and ([.images[] | .handedIn and (.digest | test("^sha256:[0-9a-f]{64}$"))] | all)' \
    "vm-run/$name-vm/boundary.json" > /dev/null || fail "$name's VM run has no whole boundary.json from the runner with only allowed traffic and the images by digest: $(jq -c '{lookups, connections, images}' "vm-run/$name-vm/boundary.json" 2> /dev/null)"
  [ -f "vm-run/$name-vm/policy.json" ] || fail "$name's VM run has no policy.json in its evidence"
  if [ "$name" != target-site ]; then
    jq -e --arg pinned "$pinned_db" '[.images[].ref] | index("busybox:1.36") != null or index($pinned) != null' "vm-run/$name-vm/boundary.json" > /dev/null || fail "$name's VM run did not hand in the busybox its stack names"
  fi
  # What each declared host came to: looked up, allowed, and connected to.
  case "$name" in
    outbound-app) declared=(example.com) ;;
    target-site) declared=(example.com example.org) ;;
    *) declared=() ;;
  esac
  for host in "${declared[@]}"; do
    jq -e --arg host "$host" '([.lookups[] | select(.name == $host and .type == "A" and .allowed and ((.addresses // []) | length) > 0)] | length) == 1 and ([.connections[] | select(.allowed and (.names | index($host)) != null)] | length) > 0' \
      "vm-run/$name-vm/boundary.json" > /dev/null || fail "$name's declared host $host was not looked up and reached through the boundary: $(jq -c '{lookups, connections}' "vm-run/$name-vm/boundary.json")"
    # Phase 5: the connection went through the name proxy, asking for the declared name.
    jq -e --arg host "$host" '[.proxied[] | select(.allowed and .name == $host)] | length > 0' "vm-run/$name-vm/boundary.json" > /dev/null \
      || fail "$name's declared host $host was not reached through the name proxy by its name: $(jq -c '.proxied' "vm-run/$name-vm/boundary.json")"
  done
  # pinned-app's database and outbound-app's base are pinned by digest: each
  # ran or built in the VM from the copy handed in under that reference, at
  # that digest (outbound-app's through the layout the build read it from).
  if [ "$name" = pinned-app ] || [ "$name" = outbound-app ]; then
    jq -e --arg ref "$pinned_db" '[.images[] | select(.ref == $ref and .handedIn and .digest == ($ref | sub("^.*@"; "")))] | length == 1' "vm-run/$name-vm/boundary.json" > /dev/null \
      || fail "pinned-app's database image, pinned by digest, was not handed in at its digest: $(jq -c '.images' "vm-run/$name-vm/boundary.json")"
  fi
  jq -e '.environment.boundary == null' "vm-run/$name-runner/result.json" > /dev/null || fail "$name on the runner recorded a boundary it did not have"
  grep -aq 'QARE-VM net eth0' "vm-run/$name-vm.console.log" || fail "the guest that ran $name did not report the one interface the runner attached"
  if [ -f "vm-run/$name-runner/quarantine.json" ]; then
    jq -e '.schemaVersion == "1"' "vm-run/$name-vm/quarantine.json" > /dev/null || fail "$name's quarantine store did not come back with its evidence"
  fi
  rows+=("| $name | $(jq -r .verdict "vm-run/$name-runner/result.json") | $(jq -r .verdict "vm-run/$name-vm/result.json") | ${runner_wall} s | ${vm_wall} s | $(awk -v a="$runner_wall" -v b="$vm_wall" 'BEGIN { printf "%.1f", b - a }') s | \`$(jq -c . "vm-run/$name-vm.timings.json")\` |")
  echo "vm-run: $name gave the same verdict, outcomes and egress record in the VM as on the runner ($(jq -r .verdict "vm-run/$name-vm/result.json")); runner ${runner_wall}s, VM ${vm_wall}s"
done

# 3. A build that fetches from a host its profile does not declare, inside the
# VM only: the runner's resolver refuses the lookup, the build fails at the
# step that fetched, and the run is refused, naming the host.
before="$(compose_containers)"
run_plan block examples/internet-build-app vm-run/internet-build-app-vm
internet_wall="$wall"
[ "$code" -eq 0 ] || fail "internet-build-app in the VM left the run step exiting $code, not 0 (a refusal it recorded)"
jq -e '.verdict == "refused" and (.environment.boundary.refused | index("example.com (dns)") != null) and ([.criteria[] | .outcome == "unverified" and ((.reason // "") | contains("compose build exited") and contains("process \"/bin/sh -c wget") and (contains("failed to resolve source metadata") | not))] | all)' \
  vm-run/internet-build-app-vm/result.json > /dev/null || fail "internet-build-app was not refused naming example.com, with its build failed at the step that fetched: $(jq -c '{verdict, boundary: .environment.boundary, criteria: [.criteria[] | {outcome, reason}]}' vm-run/internet-build-app-vm/result.json)"
[ "$(compose_containers)" = "$before" ] || fail "internet-build-app in the VM left a compose container on the runner's daemon"
echo "vm-run: internet-build-app's lookup of example.com was refused at the runner, its build failed, and the run was refused naming the host"

# 4. Root in the guest tries everything the boundary must stop, and the one
# host it must let through. The suite passes when each probe ends as it
# should; the run is refused all the same, naming every destination, in
# boundary.json, result.json and the job summary.
before="$(compose_containers)"
run_plan block examples/boundary-app vm-run/boundary-app-vm
boundary_wall="$wall"
[ "$code" -eq 0 ] || fail "boundary-app in the VM left the run step exiting $code, not 0 (a refusal it recorded)"
jq -e '.verdict == "refused" and ([.criteria[] | .outcome == "proven"] | all)' vm-run/boundary-app-vm/result.json > /dev/null \
  || fail "boundary-app's probes did not all end as they should, or the run was not refused: $(jq -c '{verdict, criteria: [.criteria[] | {id, outcome, reason}]}' vm-run/boundary-app-vm/result.json)"
for destination in "www.iana.org (dns)" "api.billing-vendor.example (dns, a stub's host, looked up outside the stack)" "9.9.9.9:443 (tcp, literal address)" \
  "169.254.169.254:80 (tcp, literal address)" "168.63.129.16:80 (tcp, literal address)" "198.18.250.1:22 (tcp, literal address)" "1.1.1.1:53 (udp, literal address)"; do
  jq -e --arg item "$destination" '.environment.boundary.refused | index($item) != null' vm-run/boundary-app-vm/result.json > /dev/null \
    || fail "boundary-app's run did not name $destination as refused: $(jq -c '.environment.boundary.refused' vm-run/boundary-app-vm/result.json)"
  jq -e --arg item "$destination" '.refused | index($item) != null' vm-run/boundary-app-vm/boundary.json > /dev/null || fail "boundary-app's boundary.json does not name $destination"
done
jq -e '(.environment.boundary.refused | map(select(test("^IPv6 \\([0-9]+ packets\\)$"))) | length) == 1' vm-run/boundary-app-vm/result.json > /dev/null \
  || fail "boundary-app's run did not name the IPv6 it tried: $(jq -c '.environment.boundary.refused' vm-run/boundary-app-vm/result.json)"
jq -e '[.lookups[] | select(.name == "example.com" and .allowed)] | length > 0' vm-run/boundary-app-vm/boundary.json > /dev/null || fail "boundary-app's declared host was not looked up through the boundary"
grep -q 'refused: undeclared destination from the VM: 169.254.169.254:80 (tcp, literal address)' "$GITHUB_STEP_SUMMARY" || fail "the job summary does not name the refused metadata address"
[ "$(compose_containers)" = "$before" ] || fail "boundary-app in the VM left a compose container on the runner's daemon"
echo "vm-run: boundary-app reached its declared host, and its run was refused naming: $(jq -r '.environment.boundary.refused | join("; ")' vm-run/boundary-app-vm/result.json)"

# 5. Names on ports 80 and 443 (phase 5), inside the VM only. The target
# may be reached at more than one of its addresses (the health check and the
# suite each look it up), so each port is held to having been reached once at
# least, at whichever address. The suite
# reaches the declared target by name over TLS and HTTP, and the declared
# bare address over TLS with no server name, and asks the target's own
# address for another name the same provider serves there, over TLS and
# HTTP, and for no name at all: by address alone, each of those would have
# reached it. The suite passes when each probe ends as it should; the run is
# refused all the same, naming the four the name proxy refused, and nothing
# else.
run_plan block examples/names-app vm-run/names-app-vm
names_wall="$wall"
[ "$code" -eq 0 ] || fail "names-app in the VM left the run step exiting $code, not 0 (a refusal it recorded)"
jq -e '.verdict == "refused" and ([.criteria[] | .outcome == "proven"] | all)' vm-run/names-app-vm/result.json > /dev/null \
  || fail "names-app's probes did not all end as they should, or the run was not refused: $(jq -c '{verdict, criteria: [.criteria[] | {id, outcome, reason}]}' vm-run/names-app-vm/result.json)"
address="$(jq -r '[.lookups[] | select(.name == "example.com" and .type == "A") | .addresses[]] | first // empty' vm-run/names-app-vm/boundary.json)"
[ -n "$address" ] || fail "names-app's target was not looked up through the boundary: $(jq -c '.lookups' vm-run/names-app-vm/boundary.json)"
refused_names="$(jq -c --arg a "$address" '[.refused[] | select(startswith($a + ":") | not)]' vm-run/names-app-vm/boundary.json)"
# Another address of example.com's may have carried a probe: each refusal names whichever it was sent to.
expected_names='["https, asked for example.org, which the allow list does not declare","http, asked for example.org, which the allow list does not declare","https, no server name","http, no Host header"]'
jq -e --argjson want "$expected_names" '(.environment.boundary.refused | map(capture("^(?<a>[0-9.]+):(?<p>80|443) \\((?<why>.*)\\)$").why) | sort) == ($want | sort)' vm-run/names-app-vm/result.json > /dev/null \
  || fail "names-app's run was not refused for exactly the other name over TLS and HTTP and the missing name over each: $(jq -c '.environment.boundary.refused' vm-run/names-app-vm/result.json) (not at the first address: $refused_names)"
jq -e '[.proxied[] | select(.allowed and .name == "example.com")] | (map(.port) | unique) == [80, 443]' vm-run/names-app-vm/boundary.json > /dev/null \
  || fail "names-app did not reach example.com by name on 80 and 443 through the proxy: $(jq -c '.proxied' vm-run/names-app-vm/boundary.json)"
jq -e '[.proxied[] | select(.allowed and .address == "1.1.1.1" and .port == 443 and .name == null)] | length == 1' vm-run/names-app-vm/boundary.json > /dev/null \
  || fail "names-app's TLS with no server name to the declared 1.1.1.1 was not carried: $(jq -c '.proxied' vm-run/names-app-vm/boundary.json)"
jq -e '.complete == true' vm-run/names-app-vm/boundary.json > /dev/null || fail "names-app's boundary record is not whole: $(jq -c '.incomplete' vm-run/names-app-vm/result.json)"
grep -q 'refused: undeclared destination from the VM: [0-9.]*:443 (https, asked for example.org, which the allow list does not declare)' "$GITHUB_STEP_SUMMARY" || fail "the job summary does not name the other name names-app asked for"
echo "vm-run: names-app reached its declared names and bare address, and its run was refused naming: $(jq -r '.environment.boundary.refused | join("; ")' vm-run/names-app-vm/result.json)"

# 6. The default on a GitHub-hosted runner (phase 5's flip), and a target
# given as a bare address (the owner's answer of 2026-12-09). The workflow ran
# the pipeline's step "Choose where execute runs when execute-vm is not set"
# with the job's QARE_EXECUTE_VM empty, as a caller who leaves execute-vm
# unset has it; what it chose reached this script through the job's
# environment, and the example runs under that, whatever it is. The target's
# address is declared by the target alone: the health check, the command
# check and the suite reach it with no server name and with no Host header.
# The suite's TLS with no server name at example.com's address (declared by
# name, in outbound.hosts) and at 1.0.0.1 (named nowhere) must each be
# refused, and the run refused naming exactly those two.
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || fail "the default is proven on a GitHub-hosted runner, and this one is '${RUNNER_ENVIRONMENT:-unset}'"
[ "$default_choice" = block ] \
  || fail "the pipeline chose '${default_choice}' for a caller who leaves execute-vm unset on this GitHub-hosted runner, not block: the workflow runs its step \"Choose where execute runs when execute-vm is not set\" before this script, with the job's QARE_EXECUTE_VM empty"
run_plan "$default_choice" examples/bare-target-app vm-run/bare-target-app-vm
bare_wall="$wall"
[ "$code" -eq 0 ] || fail "bare-target-app under the default left the run step exiting $code, not 0 (a refusal it recorded)"
jq -e '.verdict == "refused" and ([.criteria[] | .outcome == "proven"] | all) and .environment.boundary.mode == "block" and .environment.boundary.boundary == "vm" and .environment.boundary.network == "allow-list"' vm-run/bare-target-app-vm/result.json > /dev/null \
  || fail "bare-target-app under the default did not run in the VM under block with its probes ending as they should and the run refused: $(jq -c '{verdict, boundary: .environment.boundary, criteria: [.criteria[] | {id, outcome, reason}]}' vm-run/bare-target-app-vm/result.json)"
jq -e '[.addresses[] | select(.address == "1.1.1.1" and any(.from[]; startswith("target.url ")))] | length == 1' vm-run/bare-target-app-vm/policy.json > /dev/null \
  || fail "bare-target-app's allow list does not name 1.1.1.1 as the target's own address: $(jq -c '.addresses' vm-run/bare-target-app-vm/policy.json)"
jq -e '[.proxied[] | select(.allowed and .address == "1.1.1.1" and .name == null) | .port] | unique == [80, 443]' vm-run/bare-target-app-vm/boundary.json > /dev/null \
  || fail "bare-target-app's bare target was not reached with no name on both 80 and 443 through the proxy: $(jq -c '.proxied' vm-run/bare-target-app-vm/boundary.json)"
bare_address="$(jq -r '[.lookups[] | select(.name == "example.com" and .type == "A") | .addresses[]] | first // empty' vm-run/bare-target-app-vm/boundary.json)"
[ -n "$bare_address" ] || fail "bare-target-app's declared name was not looked up through the boundary: $(jq -c '.lookups' vm-run/bare-target-app-vm/boundary.json)"
jq -e '(.environment.boundary.refused | map(capture("^(?<a>[0-9.]+):443 \\((?<why>.*)\\)$")) | map(select(.a == "1.0.0.1" and .why == "tcp, literal address")) | length) == 1
    and (.environment.boundary.refused | map(capture("^(?<a>[0-9.]+):443 \\((?<why>.*)\\)$")) | map(select(.a != "1.0.0.1" and .why == "https, no server name")) | length) == 1
    and (.environment.boundary.refused | length) == 2' vm-run/bare-target-app-vm/result.json > /dev/null \
  || fail "bare-target-app's run was not refused for exactly TLS with no server name at example.com's address and at 1.0.0.1: $(jq -c '.environment.boundary.refused' vm-run/bare-target-app-vm/result.json) (example.com looked up as $bare_address)"
jq -e '.complete == true' vm-run/bare-target-app-vm/boundary.json > /dev/null || fail "bare-target-app's boundary record is not whole: $(jq -c '.incomplete' vm-run/bare-target-app-vm/result.json)"
echo "vm-run: the default on this GitHub-hosted runner was block; bare-target-app reached its bare target with no name on 80 and 443, and its run was refused naming: $(jq -r '.environment.boundary.refused | join("; ")' vm-run/bare-target-app-vm/result.json)"

# 7. Phase 6, inside the VM: the main lane and the build cache, then a
# client profile's cell. Each script runs the pipeline's own steps under
# block, from the guest prepared above, and fails unless its runs come to
# the ends they come to on the runner with a whole boundary.
start="$(now)"
QARE_EXECUTE_VM=block scripts/build-cache-boot.sh "$image" "$image_tag"
cache_wall="$(since "$start")"
rm -rf vm-run/build-cache-vm
[ ! -d evidence ] || mv evidence vm-run/build-cache-vm
start="$(now)"
QARE_EXECUTE_VM=block scripts/client-provision.sh "$web" "$web_tag"
client_wall="$(since "$start")"
rm -rf vm-run/client-provision-vm
[ ! -d evidence ] || mv evidence vm-run/client-provision-vm
echo "vm-run: main_execute wrote the build cache from inside the VM and a pull request's run was handed it, and a client profile's cell installed, drove and removed the desktop builds inside the VM"

{
  echo "### qare's booted examples, on the runner and inside the VM ($mode images)"
  echo
  echo "| Example | On the runner | Inside the VM | \"Run the plan\" on the runner | Inside the VM | Overhead | Inside the VM step, in seconds (guest_ values are the guest's uptime) |"
  echo "| --- | --- | --- | --- | --- | --- | --- |"
  printf '%s\n' "${rows[@]}"
  echo "| internet-build-app | not run | $(jq -r .verdict vm-run/internet-build-app-vm/result.json), naming example.com | | ${internet_wall} s | | \`$(jq -c . vm-run/internet-build-app-vm.timings.json)\` |"
  echo "| boundary-app | not run | $(jq -r .verdict vm-run/boundary-app-vm/result.json), naming $(jq -r '.environment.boundary.refused | length' vm-run/boundary-app-vm/result.json) destinations | | ${boundary_wall} s | | \`$(jq -c . vm-run/boundary-app-vm.timings.json)\` |"
  echo "| names-app | not run | $(jq -r .verdict vm-run/names-app-vm/result.json), naming $(jq -r '.environment.boundary.refused | length' vm-run/names-app-vm/result.json) connections by name | | ${names_wall} s | | \`$(jq -c . vm-run/names-app-vm.timings.json)\` |"
  echo "| bare-target-app (execute-vm unset, chosen: $default_choice) | not run | $(jq -r .verdict vm-run/bare-target-app-vm/result.json), naming $(jq -r '.environment.boundary.refused | length' vm-run/bare-target-app-vm/result.json) connections | | ${bare_wall} s | | \`$(jq -c . vm-run/bare-target-app-vm.timings.json)\` |"
  echo "| compose-app, main_execute then execute with the build cache | not run | passed twice, the cache written from the guest and handed back in | | ${cache_wall} s (both runs) | | |"
  echo "| electron-app, desktop-provisioned (web image) | not run | passed, a regression named, a failed install blocked | | ${client_wall} s (three runs) | | |"
} | tee -a vm-run/timings.md >> "$GITHUB_STEP_SUMMARY"

[ "$mode" = local ] || exit 0

# 6. /dev/kvm withheld: the pipeline's own prepare step refuses the run by
# name before it touches the registry, and the run step writes the refusal.
example=examples/command-app
sudo mv /dev/kvm /dev/kvm.withheld
restore() { [ -e /dev/kvm.withheld ] && sudo mv /dev/kvm.withheld /dev/kvm; return 0; }
trap restore EXIT
QARE_EXECUTE_VM=block QARE_VERSION=0.0.0-not-published FLAVOUR=core step 'Prepare the VM boundary'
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

# 7. A guest that never reports ready within its budget is stopped, and the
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

# 8. The resolver dies while the VM runs: its record ends where it died, so
# the run cannot say what left the VM, and does not pass. The name proxy is
# in its process and dies with it: connections on 80 and 443 then reach
# nothing, and the reason names it.
stand_in_prepare
( for _ in $(seq 1 600); do
    id="$(docker ps -q --filter name='^qare-vm-dns-')"
    if [ -n "$id" ]; then sleep 3; docker kill "$id" > /dev/null 2>&1; exit 0; fi
    sleep 0.2
  done ) &
killer=$!
run_plan block "$example" vm-run/evidence-dead-resolver
wait "$killer" || true
[ "$code" -eq 2 ] || fail "a run whose resolver died left the run step exiting $code, not 2 (blocked)"
jq -e '.verdict == "blocked" and ([.criteria[] | .outcome == "unverified" and (.reason | startswith("the VM boundary\u0027s record is not whole (the resolver") and contains("name proxy"))] | all) and (.environment.boundary.incomplete | length) > 0' \
  vm-run/evidence-dead-resolver/result.json > /dev/null || fail "a run whose resolver died was not blocked by name: $(jq -c '{verdict, reason: .criteria[0].reason, boundary: .environment.boundary}' vm-run/evidence-dead-resolver/result.json)"
echo "vm-run: a resolver killed mid-run left the run blocked: $(jq -r '.criteria[0].reason' vm-run/evidence-dead-resolver/result.json)"

# 9. A firewall record that reaches its bound is not whole: outbound-app's
# one connection fills a record of one.
QARE_VM_RECORD_SIZE=1 run_plan block examples/outbound-app vm-run/evidence-full-record
[ "$code" -eq 2 ] || fail "a run whose firewall record reached its bound left the run step exiting $code, not 2 (blocked)"
jq -e '.verdict == "blocked" and ([.criteria[] | .outcome == "unverified" and (.reason | contains("the firewall\u0027s record of passed reached its bound of 1"))] | all)' \
  vm-run/evidence-full-record/result.json > /dev/null || fail "a run whose firewall record reached its bound was not blocked by name: $(jq -c '{verdict, reason: .criteria[0].reason}' vm-run/evidence-full-record/result.json)"
echo "vm-run: a firewall record at its bound left the run blocked: $(jq -r '.criteria[0].reason' vm-run/evidence-full-record/result.json)"
