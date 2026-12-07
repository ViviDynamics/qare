#!/usr/bin/env bash
# qare-vm-run: the runner's side of one run inside the VM (#314, ADR-0014,
# phases 2 and 3). Shipped in the qare-vm image as /qare-vm-run, beside the kernel,
# the root filesystem and the monitor it boots, and checked against VM.json
# like them, so the pipeline runs the copy the release attested.
#
#   qare-vm-run --files <dir> --vm-image <ref> --image <ref> --workspace <dir>
#               [--input <dir>]... [--extra <file>]... [--images <file>]
#               --out <dir> -- <docker run arguments>
#
# --files      a directory holding VM.json and the files it names, taken out
#              of the qare-vm image
# --vm-image   that image, by digest, for the evidence
# --image      the flavour image the run executes in, as the guest will know
#              it after loading it: a tag, since a digest is a registry's
# --workspace  the checkout: its evidence/ is what comes back
# --input      each directory the run reads besides the workspace (the base
#              worktree, the quarantine store), laid out at its own path
# --extra      a file the guest copies into evidence/ after the run
# --images     what `qare boundary images` printed: the images the guest needs
#              beside the flavour image (what the stack starts and builds
#              from), each pulled here, on the runner, and handed in on the
#              image disk; the digest each pull resolved goes in boundary.json
# --out        where the console, the timings and the guest's facts go
# After --: the arguments `docker run` takes, exactly as the pipeline's run
# step hands them to the runner's docker, without the docker access, which
# the guest supplies from its own daemon.
#
# The VM has no network interface. Pull request code is root inside it and
# nowhere else: the monitor runs under Firecracker's jailer, as a user of its
# own, in a chroot holding only the VM's disks. Inputs arrive on disks the
# runner makes; the evidence leaves as a tar stream on an output disk, read
# after the VM has stopped by qare's extractor in the flavour image, with no
# network and no docker socket. The runner never mounts a disk the guest
# wrote.
#
# It always leaves evidence/result.json, and exits as `qare run` would for the
# verdict: the run's own, or, when the run never started inside the VM or did
# not hand its evidence back, `refused` (3) or `blocked` (2), naming why, with
# the guest's console in the evidence when the VM did not finish cleanly.
# Nothing is ever run on the runner instead.
set -uo pipefail

files="" vm_image="" image="" workspace="" out=""
inputs=() extras=() images_file=
while [ $# -gt 0 ]; do
  case "$1" in
    --files) files="$2"; shift 2 ;;
    --vm-image) vm_image="$2"; shift 2 ;;
    --image) image="$2"; shift 2 ;;
    --workspace) workspace="$2"; shift 2 ;;
    --input) inputs+=("$2"); shift 2 ;;
    --extra) extras+=("$2"); shift 2 ;;
    --images) images_file="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --) shift; break ;;
    *) echo "qare-vm-run: unknown argument $1" >&2; exit 4 ;;
  esac
done
args=("$@")
if [ -z "$files" ] || [ -z "$vm_image" ] || [ -z "$image" ] || [ -z "$workspace" ] || [ -z "$out" ] || [ "${#args[@]}" -eq 0 ]; then
  echo "usage: qare-vm-run --files <dir> --vm-image <ref> --image <ref> --workspace <dir> [--input <dir>]... [--extra <file>]... [--images <file>] --out <dir> -- <docker run arguments>" >&2
  exit 4
fi

# The docker run arguments split at the image: the options before it, and
# `qare run ...` after it. The host-side commands reuse both.
at=-1
for i in "${!args[@]}"; do
  if [ "${args[$i]}" = "$image" ]; then at=$i; break; fi
done
if [ "$at" -lt 0 ] || [ "${args[$((at + 1))]:-}" != qare ] || [ "${args[$((at + 2))]:-}" != run ]; then
  echo "qare-vm-run: the docker run arguments must name $image and then qare run" >&2
  exit 4
fi
options=("${args[@]:0:$at}")
run_args=("${args[@]:$((at + 3))}")

# The jailer's user: no account, no sudo, no group of the runner's.
jail_uid=61539
jail_gid=61539
ready_budget_s="${QARE_VM_READY_BUDGET_S:-30}"
run_budget_s="${QARE_VM_RUN_BUDGET_S:-18000}"
output_bytes="${QARE_VM_OUTPUT_BYTES:-4294967296}"
console_cap=$((8 * 1024 * 1024))
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
id="qare-vm-$$"
mkdir -p "$out"
temp="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
base="$(mktemp -d "$temp/qare-vm-jail.XXXXXX")"
work="$(mktemp -d "$temp/qare-vm-work.XXXXXX")"
console="$out/console.log"
: > "$console"
started=""
# The monitor's processes, by the id the jailer was given: written as a
# pattern pkill's own command line does not match.
cleanup() {
  if [ -n "$started" ]; then sudo pkill -KILL -f -- "--id[ ]$id" 2> /dev/null || true; fi
  sudo rm -rf "$base" 2> /dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN { printf "%.2f", b - a }'; }
value() { grep -a "QARE-VM $1 " "$console" | tail -1 | sed "s/^[0-9.]* QARE-VM $1 //" | tr -d '\r'; }
t0="$(now)"
timings=()
mark() { timings+=("$1=$2"); }

host_run() {
  docker run --rm --network none "${options[@]}" "$@"
}

# The run never started inside the VM, or never handed its evidence back:
# the result says so, for every criterion, and the run is not tried here.
end() {
  local verdict="$1" reason="$2" with_console="${3:-}" code
  # Whatever the guest left in the workspace's place on the runner is gone;
  # the result and, when it explains the failure, the console are what stays.
  if [ -d "$workspace/evidence" ] || [ -L "$workspace/evidence" ]; then rm -rf "$workspace/evidence"; fi
  host_run "$image" qare boundary refuse --verdict "$verdict" --reason "$reason" --vm-image "$vm_image" "${run_args[@]}"
  code=$?
  if [ -n "$with_console" ] && [ -d "$workspace/evidence" ] && [ -s "$console" ]; then
    tail -c 1048576 "$console" > "$workspace/evidence/vm-console.log"
  fi
  write_timings
  exit "$code"
}
refused() { end refused "refused: unmet requirement: a VM boundary (execute-vm: block): $1. Nothing was provisioned."; }
blocked() { end blocked "the VM boundary (execute-vm: block) $1" "${2:-}"; }

write_timings() {
  mark total_s "$(since "$t0")"
  {
    printf '{'
    local sep="" pair
    for pair in "${timings[@]}"; do printf '%s"%s":%s' "$sep" "${pair%%=*}" "${pair#*=}"; sep=,; done
    printf '}\n'
  } > "$out/timings.json"
}

# What the runner must be, before anything is provisioned.
[ "$(uname -s)" = Linux ] || refused "the VM boots on Linux, and this runner is $(uname -s)"
[ "$(uname -m)" = x86_64 ] || refused "the VM boots on x86_64, and this runner is $(uname -m)"
[ -c /dev/kvm ] || refused "/dev/kvm is not there on this runner"
sudo -n true 2> /dev/null || blocked "could not start: the jailer runs as root, and this runner gives no passwordless sudo"

# The files, each held to VM.json before any of them runs.
if ! (cd "$files" && jq -r '.files | to_entries[] | "\(.value)  \(.key)"' VM.json | sha256sum -c --quiet - > /dev/null 2>&1); then
  blocked "could not start: a file of $vm_image does not match the SHA-256 its VM.json names"
fi
monitor_version="$(jq -r '.versions.firecracker // empty' "$files/VM.json")"
[ -n "$monitor_version" ] || blocked "could not start: $vm_image names no Firecracker version in its VM.json"
cp "$files/VM.json" "$out/VM.json"

# The inputs lie at their own paths on the runner, under a top-level directory
# the guest binds over its own empty one.
for path in "$workspace" "${inputs[@]}"; do
  case "$path" in
    /home/* | /opt/* | /srv/* | /media/*) ;;
    *) blocked "could not start: $path is outside /home, /opt, /srv and /media, where the guest lays out the run's inputs" ;;
  esac
done
for arg in "${args[@]}"; do
  case "$arg" in *$'\n'*) blocked "could not start: a docker run argument carries a newline, which run.args cannot hold" ;; esac
done

# The images the guest needs, pulled here, on the runner, where a registry is
# reachable: the VM has none. Each is pulled whatever this daemon already
# holds, so what goes in is what the registry serves for that reference, and
# its digest is recorded. One the run cannot do without that will not pull
# stops the run, naming it and what needs it; an optional one (base.image,
# which the base side builds in place of) is left out, and the record says
# why.
step="$(now)"
hand_in=()
record="$out/images.json"
echo '{"images":[],"unresolved":[]}' > "$record"
if [ -n "$images_file" ]; then
  jq -e '(.images | type == "array") and (.unresolved | type == "array")' "$images_file" > /dev/null 2>&1 \
    || blocked "could not start: the image list $images_file is not what qare boundary images prints"
  jq '{images: [], unresolved: .unresolved}' "$images_file" > "$record"
  while IFS=$'\t' read -r ref optional needer; do
    if docker pull -q --platform linux/amd64 "$ref" > /dev/null 2> "$work/pull.err"; then
      case "$ref" in
        *@sha256:*) digest="${ref##*@}" ;;
        # The listed reference always carries its tag, so the repository is
        # what comes before the last colon; an image known by several names
        # has a digest for each, and the one recorded is this repository's.
        *) digest="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$ref" 2> /dev/null \
          | awk -v repo="${ref%:*}" '{ at = index($0, "@"); name = substr($0, 1, at - 1); sub("^docker.io/(library/)?", "", name); want = repo; sub("^docker.io/(library/)?", "", want); if (name == want) { print substr($0, at + 1); exit } }')" ;;
      esac
      hand_in+=("$ref")
      jq --arg ref "$ref" --arg digest "$digest" --slurpfile all "$images_file" \
        '.images += [($all[0].images[] | select(.ref == $ref) | {ref, for}) + (if $digest == "" then {} else {digest: $digest} end) + {handedIn: true}]' \
        "$record" > "$record.new" && mv "$record.new" "$record"
    else
      said="$(tr '\n' ' ' < "$work/pull.err" | head -c 300)"
      if [ "$optional" != true ]; then
        blocked "could not start: the image $ref, which $needer needs, could not be pulled on the runner, and the VM has no registry to pull it from: ${said:-docker pull failed}"
      fi
      jq --arg ref "$ref" --arg reason "docker pull failed on the runner: $said" --slurpfile all "$images_file" \
        '.images += [($all[0].images[] | select(.ref == $ref) | {ref, for}) + {handedIn: false, reason: $reason}]' \
        "$record" > "$record.new" && mv "$record.new" "$record"
    fi
  done < <(jq -r '.images[] | [.ref, (.optional // false | tostring), .for[0]] | @tsv' "$images_file")
fi
mark pull_s "$(since "$step")"

# The image disk: the flavour image and the images handed in, one docker save
# stream, made on the runner, where they were pulled.
#
# An image pinned by digest (`busybox:1.36@sha256:...`) must be in the guest
# under that digest, or a build that names it asks a registry for it. Saved
# for one platform, a multi-platform image keeps only that platform's
# manifest and loses the name. So it is saved under a tag of the run's own,
# for its blobs, and the archive's index then names the pinned reference at
# the pinned digest: the registry's own index, read here and held to that
# digest, is added beside the platform's manifest it lists. The guest's
# daemon (containerd's image store) loads it under the pinned reference, with
# the content of this runner's platform.
full_name() {
  local first="${1%%/*}"
  if [ "$first" = "$1" ]; then echo "docker.io/library/$1"
  elif [[ "$first" == *.* || "$first" == *:* || "$first" == localhost ]]; then echo "$1"
  else echo "docker.io/$1"; fi
}
step="$(now)"
save_refs=() pinned_tags=() pinned_refs=()
for ref in "${hand_in[@]}"; do
  case "$ref" in
    *@sha256:*)
      tag="qare-vm-pinned/${#pinned_tags[@]}:$$"
      docker tag "$ref" "$tag" || blocked "could not start: the image $ref could not be named for the image disk"
      save_refs+=("$tag") pinned_tags+=("$tag") pinned_refs+=("$ref")
      ;;
    *) save_refs+=("$ref") ;;
  esac
done
# One platform's content: a multi-platform image pulled for this one has no other.
platform=()
docker save --help 2> /dev/null | grep -q -- '--platform' && platform=(--platform linux/amd64)
saved=0
docker save "${platform[@]}" -o "$work/images.tar" "$image" "${save_refs[@]}" 2> "$work/save.err" || saved=$?
for tag in "${pinned_tags[@]}"; do docker image rm "$tag" > /dev/null 2>&1 || true; done
[ "$saved" -eq 0 ] || blocked "could not start: docker save of $image ${hand_in[*]} failed: $(head -c 300 "$work/save.err" | tr '\n' ' ')"
if [ "${#pinned_tags[@]}" -gt 0 ]; then
  meta="$work/images-meta"
  mkdir -p "$meta/blobs/sha256"
  tar -xf "$work/images.tar" -C "$meta" index.json manifest.json 2> /dev/null \
    || blocked "could not start: the saved images carry no index.json and manifest.json to name the images pinned by digest in"
  tar -xf "$work/images.tar" -C "$meta" repositories 2> /dev/null || true
  added=()
  for i in "${!pinned_tags[@]}"; do
    ref="${pinned_refs[$i]}" tag="${pinned_tags[$i]}"
    from="$(full_name "$tag")" to="$(full_name "$ref")" digest="${ref##*@}"
    entry="$(jq -c --arg from "$from" '[.manifests[] | select((.annotations // {})["io.containerd.image.name"] == $from)][0] // empty' "$meta/index.json")"
    [ -n "$entry" ] || blocked "could not start: the image disk does not hold $ref, which the stack pins by digest"
    if [ "$(jq -r .digest <<< "$entry")" = "$digest" ]; then
      # Pinned to this platform's manifest itself: only the name is missing.
      target="$entry"
    else
      blob="$meta/blobs/sha256/${digest#sha256:}"
      docker buildx imagetools inspect --raw "$ref" > "$blob" 2> "$work/index.err" \
        || blocked "could not start: the index $ref pins could not be read on the runner: $(head -c 300 "$work/index.err" | tr '\n' ' ')"
      [ "sha256:$(sha256sum "$blob" | cut -d' ' -f1)" = "$digest" ] \
        || blocked "could not start: the registry answered $ref with an index that is not the digest the stack pins"
      jq -e --arg child "$(jq -r .digest <<< "$entry")" '[.manifests[]?.digest] | index($child) != null' "$blob" > /dev/null \
        || blocked "could not start: the index $ref pins does not list the manifest pulled for linux/amd64"
      target="$(jq -c --arg digest "$digest" --argjson size "$(stat -c %s "$blob")" '{mediaType: (.mediaType // "application/vnd.oci.image.index.v1+json"), digest: $digest, size: $size}' "$blob")"
      added+=("blobs/sha256/${digest#sha256:}")
    fi
    jq -c --arg from "$from" --arg to "$to" --argjson target "$target" \
      '.manifests |= map(if (.annotations // {})["io.containerd.image.name"] == $from then ($target | del(.annotations) | .annotations = {"io.containerd.image.name": $to}) else . end)' \
      "$meta/index.json" > "$meta/index.new" && mv "$meta/index.new" "$meta/index.json"
    jq -c --arg tag "$tag" 'map(.RepoTags |= ((. // []) - [$tag]))' "$meta/manifest.json" > "$meta/manifest.new" && mv "$meta/manifest.new" "$meta/manifest.json"
    if [ -f "$meta/repositories" ]; then
      jq -c --arg repo "${tag%:*}" 'del(.[$repo])' "$meta/repositories" > "$meta/repositories.new" && mv "$meta/repositories.new" "$meta/repositories"
    fi
  done
  members=(index.json manifest.json)
  [ -f "$meta/repositories" ] && members+=(repositories)
  { tar --delete -f "$work/images.tar" "${members[@]}" && tar -rf "$work/images.tar" -C "$meta" "${members[@]}" "${added[@]}"; } 2> "$work/tar.err" \
    || blocked "could not start: the image disk could not name the images pinned by digest: $(head -c 300 "$work/tar.err" | tr '\n' ' ')"
fi
mark save_s "$(since "$step")"

# The inputs disk: the workspace and every input at its own absolute path,
# hard-linked into a staging tree where the filesystem allows, and the run's
# environment and argument list beside them.
step="$(now)"
stage="$work/inputs"
mkdir -p "$stage/.qare-vm"
for path in "$workspace" "${inputs[@]}"; do
  [ -d "$path" ] || blocked "could not start: the input $path is not a directory"
  mkdir -p "$stage$(dirname "$path")"
  cp -al "$path" "$stage$path" 2> /dev/null || { rm -rf "${stage:?}$path"; cp -a "$path" "$stage$path"; } \
    || blocked "could not start: the input $path could not be copied onto the inputs disk"
done
{
  printf 'workspace=%s\n' "$workspace"
  for extra in "${extras[@]}"; do printf 'extra=%s\n' "$extra"; done
} > "$stage/.qare-vm/run.env"
printf '%s\n' "${args[@]}" > "$stage/.qare-vm/run.args"
used_mib=$(( $(du -sbl "$stage" | cut -f1) / 1048576 ))
inputs_mib=$(( used_mib * 12 / 10 + 2048 ))
truncate -s "${inputs_mib}M" "$work/inputs.img"
mkfs.ext4 -q -F -L inputs -E "root_owner=$(id -u):$(id -g)" -d "$stage" "$work/inputs.img" 2> "$work/mkfs.err" \
  || blocked "could not start: the inputs disk could not be made: $(head -c 300 "$work/mkfs.err" | tr '\n' ' ')"
rm -rf "$stage"
truncate -s 32G "$work/scratch.img"
mkfs.ext4 -q -F -L scratch "$work/scratch.img" || blocked "could not start: the scratch disk could not be made"
truncate -s "$output_bytes" "$work/output.img"
mark disks_s "$(since "$step")"

# The chroot the jailer starts Firecracker in holds the kernel, the disks and
# the configuration, and nothing else of the runner's.
root="$base/firecracker/$id/root"
vcpus="${QARE_VM_VCPUS:-$(nproc)}"
mem_mib="${QARE_VM_MEM_MIB:-$(awk '/MemTotal/ { print int($2 / 1024 * 3 / 4) }' /proc/meminfo)}"
cat > "$work/vm.json" <<EOF
{
  "boot-source": {
    "kernel_image_path": "/vmlinux",
    "boot_args": "console=ttyS0 reboot=k panic=-1 quiet ro init=/sbin/qare-agent qare.mode=run"
  },
  "drives": [
    {"drive_id": "root", "path_on_host": "/rootfs.img", "is_root_device": true, "is_read_only": true},
    {"drive_id": "scratch", "path_on_host": "/scratch.img", "is_root_device": false, "is_read_only": false},
    {"drive_id": "images", "path_on_host": "/images.tar", "is_root_device": false, "is_read_only": true},
    {"drive_id": "inputs", "path_on_host": "/inputs.img", "is_root_device": false, "is_read_only": false},
    {"drive_id": "output", "path_on_host": "/output.img", "is_root_device": false, "is_read_only": false}
  ],
  "machine-config": {"vcpu_count": $vcpus, "mem_size_mib": $mem_mib}
}
EOF
if ! { sudo mkdir -p "$root" &&
  sudo cp "$files/vmlinux" "$files/rootfs.img" "$root/" &&
  sudo mv "$work/images.tar" "$work/inputs.img" "$work/scratch.img" "$work/output.img" "$work/vm.json" "$root/" &&
  sudo chown -R "$jail_uid:$jail_gid" "$root"; }; then
  blocked "could not start: the jailer's chroot could not be made"
fi

# Boot. The console is the only thing that comes back while the VM runs: it
# is captured, bounded, for the evidence and the job log.
step="$(now)"
started=1
(
  sudo timeout --kill-after=10 "$run_budget_s" "$files/jailer" \
    --id "$id" \
    --exec-file "$files/firecracker" \
    --uid "$jail_uid" --gid "$jail_gid" \
    --chroot-base-dir "$base" \
    --cgroup-version 2 \
    -- --no-api --config-file /vm.json < /dev/null 2>&1
  echo "QARE-VM-HOST monitor_exit $?"
) | perl -MTime::HiRes=time -e '
  $| = 1; $s = time; $cap = shift; $n = 0;
  open(my $log, ">", shift) or die; select((select($log), $| = 1)[0]);
  while (<STDIN>) {
    my $line = sprintf("%.3f %s", time - $s, $_);
    if ($n < $cap) { print $log $line; $n += length $line; }
    print STDOUT $_ unless /^QARE-VM-HOST /;
  }' "$console_cap" "$console" &
vm=$!

# Ready means the guest's docker answered. A guest that does not get there
# within its budget is stopped, and the run is blocked with its console.
ready=""
deadline=$(awk -v b="$ready_budget_s" -v s="$(date +%s.%N)" 'BEGIN { printf "%.3f", s + b }')
while kill -0 "$vm" 2> /dev/null; do
  if grep -aq 'QARE-VM docker_s ' "$console"; then ready=1; break; fi
  if awk -v d="$deadline" -v n="$(date +%s.%N)" 'BEGIN { exit !(n > d) }'; then break; fi
  sleep 0.1
done
if [ -z "$ready" ] && grep -aq 'QARE-VM docker_s ' "$console"; then ready=1; fi
if [ -z "$ready" ]; then
  sudo pkill -KILL -f -- "--id[ ]$id" 2> /dev/null || true
  wait "$vm" 2> /dev/null
  started=""
  mark boot_s "$(since "$step")"
  if grep -aq 'QARE-VM error ' "$console"; then
    blocked "did not start: the guest agent stopped before docker answered: $(value error); its console is in the evidence" console
  fi
  blocked "did not start: the guest did not report ready within ${ready_budget_s} seconds; its console is in the evidence" console
fi
mark ready_s "$(since "$step")"
wait "$vm"
started=""
mark vm_s "$(since "$step")"
for key in docker_s loaded_s run_started_s run_s written_s; do
  v="$(value "$key")"
  [ -n "$v" ] && mark "guest_$key" "$v"
done

monitor_exit="$(grep -a 'QARE-VM-HOST monitor_exit ' "$console" | tail -1 | sed 's/.*monitor_exit //' | tr -d '\r')"
[ "$(value net)" = none ] || blocked "ran with a network interface in the guest ($(value net)), which the VM is not given before the network boundary of phase 4" console
if [ "$(value exit)" != 0 ]; then
  if [ "$monitor_exit" = 124 ] || [ "$monitor_exit" = 137 ]; then
    blocked "stopped the run: it outlived its budget of ${run_budget_s} seconds inside the VM; its console is in the evidence" console
  fi
  if [ -n "$(value error)" ]; then blocked "stopped: the guest agent reported: $(value error); its console is in the evidence" console; fi
  blocked "stopped: the VM ended (monitor exit ${monitor_exit:-unknown}) before the guest agent finished; its console is in the evidence" console
fi

# The evidence, read after the VM has stopped: the output disk is the
# runner's again, read-only, by qare's extractor, with no network and no
# docker socket. Whatever stood at the evidence path on the runner goes first,
# so nothing there is followed.
step="$(now)"
sudo chown "$(id -u):$(id -g)" "$root/output.img" || blocked "could not read the output disk back" console
if [ -d "$workspace/evidence" ] || [ -L "$workspace/evidence" ]; then rm -rf "$workspace/evidence"; fi
collected="$(host_run -v "$root/output.img:/qare-vm/output.img:ro" -v "$record:/qare-vm/images.json:ro" "$image" qare boundary collect \
  --output /qare-vm/output.img --evidence "$workspace/evidence" --images /qare-vm/images.json \
  --monitor firecracker --monitor-version "$monitor_version" --vm-image "$vm_image")"
mark collect_s "$(since "$step")"
ok="$(jq -r '.ok' <<< "$collected" 2> /dev/null)"
if [ "$ok" != true ]; then
  reason="$(jq -r '.reason // empty' <<< "$collected" 2> /dev/null)"
  blocked "returned no evidence the runner accepts: ${reason:-the extractor did not run}" console
fi
code="$(jq -r '.exit' <<< "$collected")"
{
  echo "### The run, inside the VM"
  echo
  echo "| | |"
  echo "| --- | --- |"
  echo "| Guest image | \`$vm_image\` |"
  echo "| Monitor | Firecracker $monitor_version under its jailer, uid $jail_uid, $vcpus vCPUs, $mem_mib MiB, no network interface |"
  echo "| Images handed in | $(jq -r '[.images[] | select(.handedIn) | "`\(.ref)`"] | if length == 0 then "none beside the flavour image" else join(", ") end' "$record") |"
  jq -r '.images[] | select(.handedIn | not) | "| Not handed in | `\(.ref)` (\(.for | join("; "))): \(.reason) |"' "$record"
  jq -r '.unresolved[] | "| Not known before the build | \(.for): \(.reason) |"' "$record"
  echo "| Verdict | $(jq -r '.verdict' <<< "$collected") (the guest's run exited $(jq -r '.guestExit' <<< "$collected")) |"
  echo "| Wall clock | $(IFS=' '; echo "${timings[*]}") |"
} >> "$summary"
write_timings
exit "$code"
