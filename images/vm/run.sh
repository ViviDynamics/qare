#!/usr/bin/env bash
# qare-vm-run: the runner's side of one run inside the VM (#314, ADR-0014,
# phases 2 to 6). Shipped in the qare-vm image as /qare-vm-run, beside the kernel,
# the root filesystem and the monitor it boots, and checked against VM.json
# like them, so the pipeline runs the copy the release attested.
#
#   qare-vm-run --files <dir> --vm-image <ref> --image <ref> --workspace <dir>
#               [--input <dir>]... [--extra <file>]... [--images <file>]
#               [--policy <file>] [--cache-out <dir>] --out <dir>
#               -- <docker run arguments>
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
# --policy     what `qare boundary policy` printed: the allow list (phase 4).
#              With it the VM has one network interface, a tap whose every
#              packet the runner's nftables table and resolver hold to the
#              list, by address, and record; without it the VM has none
# --cache-out  the directory the run writes a build cache to (main_execute,
#              phase 6): empty on the inputs disk, bound in the guest over a
#              directory of its scratch disk, and written by the guest to a
#              disk of its own, which qare's extractor reads into this
#              directory once the VM has stopped. A cache that does not come
#              back is named in the step summary; the run is unaffected
# --out        where the console, the timings and the guest's facts go
# After --: the arguments `docker run` takes, exactly as the pipeline's run
# step hands them to the runner's docker, without the docker access, which
# the guest supplies from its own daemon.
#
# Without --policy the VM has no network interface. With it, the guest's one
# interface is a tap on the runner, 198.18.250.1/30 here and .2 in the guest
# (the benchmarking range, which no real host and no docker pool uses): DNS
# reaches only `qare boundary dns`, run from the flavour image, and a TCP
# connection only an address it handed out for a name the list declares. On
# ports 80 and 443 the connection goes to the name proxy in the resolver's
# process instead (phase 5), which carries it on only when the name it asks
# for is declared and resolved to that address. Everything else (other addresses, literal addresses, the runner itself,
# metadata and private ranges, IPv6, UDP) is dropped and recorded, and the
# record decides what the verdict can be. Pull request code is root inside it
# and nowhere else: the monitor runs under Firecracker's jailer, as a user of its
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
inputs=() extras=() images_file= policy_file= cache_out=
while [ $# -gt 0 ]; do
  case "$1" in
    --files) files="$2"; shift 2 ;;
    --vm-image) vm_image="$2"; shift 2 ;;
    --image) image="$2"; shift 2 ;;
    --workspace) workspace="$2"; shift 2 ;;
    --input) inputs+=("$2"); shift 2 ;;
    --extra) extras+=("$2"); shift 2 ;;
    --images) images_file="$2"; shift 2 ;;
    --policy) policy_file="$2"; shift 2 ;;
    --cache-out) cache_out="${2%/}"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --) shift; break ;;
    *) echo "qare-vm-run: unknown argument $1" >&2; exit 4 ;;
  esac
done
args=("$@")
if [ -z "$files" ] || [ -z "$vm_image" ] || [ -z "$image" ] || [ -z "$workspace" ] || [ -z "$out" ] || [ "${#args[@]}" -eq 0 ]; then
  echo "usage: qare-vm-run --files <dir> --vm-image <ref> --image <ref> --workspace <dir> [--input <dir>]... [--extra <file>]... [--images <file>] [--policy <file>] [--cache-out <dir>] --out <dir> -- <docker run arguments>" >&2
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
# The build cache's disk: room for the 8 GiB the extractor accepts, and the tar
# stream's own headers.
cache_disk_bytes="${QARE_VM_CACHE_BYTES:-9663676416}"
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
# The network boundary (phase 4): one tap, one nftables table, the resolver's
# container, and two accepts in docker's forward chain, each taken down here
# whatever happens.
tap=qvm0
host_ip=198.18.250.1
guest_ip=198.18.250.2
dns_port=10053
# The name proxy's ports, two for each allowed address, on the tap's address
# alone: below the runner's ephemeral range, so no outgoing connection holds one.
proxy_first=16000
proxy_last=32767
dns_name="qare-vm-dns-$$"
record_size="${QARE_VM_RECORD_SIZE:-4096}"
net_up="" fw_chain=""
net_down() {
  if [ -n "$net_up" ]; then
    docker rm -f "$dns_name" > /dev/null 2>&1 || true
    sudo nft delete table inet qare_vm 2> /dev/null || true
    if [ -n "$fw_chain" ]; then
      sudo iptables -D "$fw_chain" -i "$tap" -j ACCEPT 2> /dev/null || true
      sudo iptables -D "$fw_chain" -o "$tap" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2> /dev/null || true
    fi
    sudo ip link del "$tap" 2> /dev/null || true
    net_up=""
  fi
}
# The monitor's processes, by the id the jailer was given: written as a
# pattern pkill's own command line does not match.
cleanup() {
  if [ -n "$started" ]; then sudo pkill -KILL -f -- "--id[ ]$id" 2> /dev/null || true; fi
  net_down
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

# The allow list (phase 4), read before anything is pulled or made: a
# profile that needs what the VM cannot offer is refused here, by name.
if [ -n "$policy_file" ]; then
  jq -e '.schemaVersion == "1" and (.allowed | type == "array") and (.addresses | type == "array") and (.never | type == "array")' "$policy_file" > /dev/null 2>&1 \
    || blocked "could not start: the allow list $policy_file is not what qare boundary policy prints"
  refusal="$(jq -r '.refuse // empty' "$policy_file")"
  [ -z "$refusal" ] || refused "$refusal"
fi

# The inputs lie at their own paths on the runner, under a top-level directory
# the guest binds over its own empty one.
for path in "$workspace" "${inputs[@]}" ${cache_out:+"$cache_out"}; do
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
# Discovery has no network. Only this attested runner asks GitHub for the
# named refs, once each. It reads no checkout files, login or curl config.
resolve_companions() {
  local path field commit
  jq -e '.companions | map(. + {lookup: (.repository + "/" +
    (if .pullRequest then "pulls/" + (.pullRequest | tostring)
     elif (.revision | test("^[0-9a-f]{40}$")) then ""
     else "commits/" + (.revision | @uri) end))})' "$images_file" > "$work/requests.json" \
    || blocked "could not read the companion requests"
  jq -r 'map(.lookup | select(endswith("/") | not)) | unique[]' "$work/requests.json" > "$work/refs" \
    || blocked "could not list companion revisions"
  : > "$work/commits"
  while IFS= read -r path; do
    [[ "$path" =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+/(commits/[a-zA-Z0-9_.%-]+|pulls/[1-9][0-9]*)$ && "$path" != *"/../"* && "$path" != *"/./"* ]] \
      || blocked "invalid companion revision request"
    field=.sha
    [[ "$path" == */pulls/[0-9]* ]] && field=.head.sha
    commit="$(curl -qfsS --max-time 15 "https://api.github.com/repos/$path" | jq -er "$field")" \
      || blocked "could not resolve companion $path on GitHub"
    [[ "$commit" =~ ^[a-f0-9]{40}$ ]] || blocked "could not resolve companion $path on GitHub"
    jq -nc --arg path "$path" --arg commit "$commit" '{($path):$commit}' >> "$work/commits" || blocked "could not save companion revision"
  done < "$work/refs"
  # Merge requests by rendered tag. If another service uses the same tag it
  # also needs the tagged copy, but a companion itself runs by digest only.
  jq -e --slurpfile requests "$work/requests.json" --slurpfile commits "$work/commits" '
    ($commits | add) as $refs |
    .companions = ($requests[0] | map(
      .revision = ($refs[.lookup] // .revision) | .revision as $sha |
      .image |= sub("\\{revision\\}"; $sha) | del(.lookup))) |
    reduce .companions[] as $pin (.;
      ($pin.side + " companion " + $pin.service + " from " + $pin.repository + " at " + $pin.revision) as $need |
      if any(.images[]; .ref == $pin.image) then
        (.images[] | select(.ref == $pin.image)) |= (del(.optional) | .for = ([$need] + .for) | .companion = true)
      else .images += [{ref:$pin.image, for:[$need], companion:true, only:true}] end)
  ' "$images_file" > "$work/resolved.json" || blocked "could not prepare companion tags"
  images_file="$work/resolved.json"
}

step="$(now)"
hand_in=()
companions=false
record="$out/images.json"
echo '{"images":[],"unresolved":[]}' > "$record"
if [ -n "$images_file" ]; then
  jq -e '(.images | type == "array") and (.unresolved | type == "array")' "$images_file" > /dev/null 2>&1 \
    || blocked "could not start: the image list $images_file is not what qare boundary images prints"
  if jq -e '(.companions | length) > 0' "$images_file" > /dev/null; then
    resolve_companions
    companions=true
  fi
  jq '{images: [], unresolved: .unresolved}' "$images_file" > "$record"
  while IFS=$'\t' read -r ref optional companion only needer; do
    if docker pull -q --platform linux/amd64 "$ref" > /dev/null 2> "$work/pull.err"; then
      case "$ref" in
        *@sha256:*) digest="${ref##*@}" ;;
        # The listed reference always carries its tag, so the repository is
        # what comes before the last colon; an image known by several names
        # has a digest for each, and the one recorded is this repository's.
        *) digest="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$ref" 2> /dev/null \
          | awk -v repo="${ref%:*}" -v companion="$companion" '
            { at = index($0, "@"); name = substr($0, 1, at - 1); sub("^docker.io/(library/)?", "", name)
              want = repo; sub("^docker.io/(library/)?", "", want)
              if (name == want) {
                next_digest = substr($0, at + 1)
                if (found && companion == "true" && found != next_digest) ambiguous = 1
                if (!found) found = next_digest
              }
            }
            END { if (!ambiguous) print found }')" ;;
      esac
      if [ "$companion" = true ]; then
        [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || blocked "could not verify the digest of $ref for $needer"
        pinned="${ref%:*}@$digest"
        # Two distinct commit tags can legitimately share the same content.
        if [[ " ${hand_in[*]} " != *" $pinned "* ]]; then hand_in+=("$pinned"); fi
      fi
      [ "$only" = true ] || hand_in+=("$ref")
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
  done < <(jq -r '.images[] | [.ref, (.optional // false | tostring), (.companion // false | tostring), (.only // false | tostring), .for[0]] | @tsv' "$images_file")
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
# The images pinned by digest again, alone, for the layout a build inside the
# VM reads a pinned base from (phase 4): BuildKit asks the registry for a
# base pinned by digest even when the daemon holds it.
if [ "$saved" -eq 0 ] && [ "${#pinned_tags[@]}" -gt 0 ]; then
  docker save "${platform[@]}" -o "$work/pinned.tar" "${pinned_tags[@]}" 2> "$work/save.err" || saved=$?
fi
for tag in "${pinned_tags[@]}"; do docker image rm "$tag" > /dev/null 2>&1 || true; done
[ "$saved" -eq 0 ] || blocked "could not start: docker save of $image ${hand_in[*]} failed: $(head -c 300 "$work/save.err" | tr '\n' ' ')"
# Each archive names its images pinned by digest under the pinned reference,
# at the pinned digest.
name_pinned() {
  local archive="$1" meta="$2" i ref tag from to digest entry target blob added=() members
  mkdir -p "$meta/blobs/sha256"
  tar -xf "$archive" -C "$meta" index.json manifest.json 2> /dev/null \
    || blocked "could not start: the saved images carry no index.json and manifest.json to name the images pinned by digest in"
  tar -xf "$archive" -C "$meta" repositories 2> /dev/null || true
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
      cp "$work/images-meta/blobs/sha256/${digest#sha256:}" "$blob" 2> /dev/null \
        || docker buildx imagetools inspect --raw "$ref" > "$blob" 2> "$work/index.err" \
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
  { tar --delete -f "$archive" "${members[@]}" && tar -rf "$archive" -C "$meta" "${members[@]}" "${added[@]}"; } 2> "$work/tar.err" \
    || blocked "could not start: the image disk could not name the images pinned by digest: $(head -c 300 "$work/tar.err" | tr '\n' ' ')"
}
layout_dir=/opt/qare-vm-images
if [ "${#pinned_tags[@]}" -gt 0 ]; then
  name_pinned "$work/images.tar" "$work/images-meta"
  name_pinned "$work/pinned.tar" "$work/pinned-meta"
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
# The directory the build cache is written to: empty, where the guest binds
# its own over it.
if [ -n "$cache_out" ]; then
  [ ! -e "$stage$cache_out" ] || blocked "could not start: the build cache directory $cache_out is inside another input"
  mkdir -p "$stage$cache_out"
fi
# The images pinned by digest, as an OCI layout at a path of the guest's
# own, which the run inside reads them from (QARE_IMAGES_LAYOUT).
guest_args=("${args[@]}")
if [ -f "$work/pinned.tar" ]; then
  mkdir -p "$stage$layout_dir"
  tar -xf "$work/pinned.tar" -C "$stage$layout_dir" || blocked "could not start: the images pinned by digest could not be laid out for the guest"
  rm -f "$work/pinned.tar" "$stage$layout_dir/manifest.json" "$stage$layout_dir/repositories"
  guest_args=("${options[@]}" -v "$layout_dir:$layout_dir:ro" -e "QARE_IMAGES_LAYOUT=$layout_dir" "${args[@]:$at}")
fi
if [ "$companions" = true ]; then
  jq -e --slurpfile record "$record" '
    .companions | map(.image as $ref |
      .digest = (first($record[0].images[] | select(.ref == $ref and .handedIn) | .digest) // error("missing companion digest")))' \
    "$images_file" > "$stage/.qare-vm/companions.json" || blocked "could not hand companion revisions into the VM"
  chmod 644 "$stage/.qare-vm/companions.json" || blocked "could not make the companion record readable"
  guest_args=(-v /mnt/inputs/.qare-vm/companions.json:/opt/qare-companions.json:ro "${guest_args[@]}")
fi
{
  printf 'workspace=%s\n' "$workspace"
  for extra in "${extras[@]}"; do printf 'extra=%s\n' "$extra"; done
  [ -z "$cache_out" ] || printf 'cache=%s\n' "$cache_out"
} > "$stage/.qare-vm/run.env"
printf '%s\n' "${guest_args[@]}" > "$stage/.qare-vm/run.args"
used_mib=$(( $(du -sbl "$stage" | cut -f1) / 1048576 ))
inputs_mib=$(( used_mib * 12 / 10 + 2048 ))
truncate -s "${inputs_mib}M" "$work/inputs.img"
mkfs.ext4 -q -F -L inputs -E "root_owner=$(id -u):$(id -g)" -d "$stage" "$work/inputs.img" 2> "$work/mkfs.err" \
  || blocked "could not start: the inputs disk could not be made: $(head -c 300 "$work/mkfs.err" | tr '\n' ' ')"
rm -rf "$stage"
truncate -s 32G "$work/scratch.img"
mkfs.ext4 -q -F -L scratch "$work/scratch.img" || blocked "could not start: the scratch disk could not be made"
truncate -s "$output_bytes" "$work/output.img"
cache_drive="" cache_disk=()
if [ -n "$cache_out" ]; then
  truncate -s "$cache_disk_bytes" "$work/cache.img"
  cache_drive=',
    {"drive_id": "cache", "path_on_host": "/cache.img", "is_root_device": false, "is_read_only": false}'
  cache_disk=("$work/cache.img")
fi
mark disks_s "$(since "$step")"

# The network boundary (phase 4), made before the VM boots. The never set
# comes from the policy, qare's own list, each range held to being one.
net_config="" boot_net=""
if [ -n "$policy_file" ]; then
  step="$(now)"
  if ! command -v nft > /dev/null; then
    { sudo apt-get install -y -q --no-install-recommends nftables > "$work/apt.log" 2>&1 \
      || { sudo apt-get update -q > /dev/null 2>&1 && sudo apt-get install -y -q --no-install-recommends nftables > "$work/apt.log" 2>&1; }; } \
      || blocked "could not set up the network boundary: this runner has no nft, and nftables would not install: $(tail -n 3 "$work/apt.log" | tr '\n' ' ')"
  fi
  never="$(jq -r '.never[]' "$policy_file" | while IFS= read -r range; do
    [[ "$range" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$ ]] && printf '%s, ' "$range"
  done)"
  [ -n "$never" ] || blocked "could not set up the network boundary: the allow list names no never ranges"
  [[ "$record_size" =~ ^[1-9][0-9]*$ ]] || blocked "could not set up the network boundary: QARE_VM_RECORD_SIZE takes a whole number, not $record_size"
  cat > "$work/qare_vm.nft" <<NFT
table inet qare_vm {
  set allowed { type ipv4_addr; }
  map proxied { type ipv4_addr . inet_service : ipv4_addr . inet_service; }
  set never { type ipv4_addr; flags interval; elements = { ${never%, } } }
  set passed { type ipv4_addr . inet_proto . inet_service; flags dynamic; counter; size $record_size; }
  set refused { type ipv4_addr . inet_proto . inet_service; flags dynamic; counter; size $record_size; }
  set refused_other { type ipv4_addr . inet_proto; flags dynamic; counter; size $record_size; }
  counter guest_ipv6 { }
  counter guest_frames { }
  chain guest_link {
    type filter hook ingress device "$tap" priority -500; policy accept;
    meta protocol ip6 counter name "guest_ipv6" drop
    meta protocol != { ip, arp } counter name "guest_frames" drop
  }
  chain guest_dns {
    type nat hook prerouting priority -100; policy accept;
    iifname "$tap" ip daddr $host_ip meta l4proto { udp, tcp } th dport 53 redirect to :$dns_port
  }
  chain guest_names {
    type nat hook prerouting priority -90; policy accept;
    iifname "$tap" ip daddr @never accept
    iifname "$tap" meta l4proto tcp th dport { 80, 443 } ip daddr @allowed update @passed { ip daddr . meta l4proto . th dport }
    iifname "$tap" meta l4proto tcp th dport { 80, 443 } dnat ip to ip daddr . th dport map @proxied
  }
  chain guest_in {
    type filter hook input priority -10; policy accept;
    iifname "$tap" ip daddr $host_ip meta l4proto { udp, tcp } th dport $dns_port accept
    iifname "$tap" ip daddr $host_ip meta l4proto tcp ct status dnat th dport $proxy_first-$proxy_last accept
    iifname "$tap" meta l4proto { tcp, udp } update @refused { ip daddr . meta l4proto . th dport }
    iifname "$tap" meta l4proto != { tcp, udp } update @refused_other { ip daddr . meta l4proto }
    iifname "$tap" drop
  }
  chain guest_out {
    type filter hook forward priority -10; policy accept;
    oifname "$tap" ct state established,related accept
    oifname "$tap" drop
    iifname "$tap" ip daddr @never meta l4proto { tcp, udp } update @refused { ip daddr . meta l4proto . th dport }
    iifname "$tap" ip daddr @never meta l4proto != { tcp, udp } update @refused_other { ip daddr . meta l4proto }
    iifname "$tap" ip daddr @never drop
    iifname "$tap" meta l4proto tcp th dport { 80, 443 } update @refused { ip daddr . meta l4proto . th dport }
    iifname "$tap" meta l4proto tcp th dport { 80, 443 } drop
    iifname "$tap" meta l4proto tcp ip daddr @allowed ct state new update @passed { ip daddr . meta l4proto . th dport }
    iifname "$tap" meta l4proto tcp ip daddr @allowed accept
    iifname "$tap" meta l4proto { tcp, udp } update @refused { ip daddr . meta l4proto . th dport }
    iifname "$tap" meta l4proto != { tcp, udp } update @refused_other { ip daddr . meta l4proto }
    iifname "$tap" drop
  }
  chain guest_nat {
    type nat hook postrouting priority 100; policy accept;
    ip saddr $guest_ip oifname != "$tap" masquerade
  }
}
NFT
  net_up=1
  sudo ip link del "$tap" 2> /dev/null || true
  { sudo ip tuntap add dev "$tap" mode tap user "$jail_uid" group "$jail_gid" &&
    { sudo sysctl -qw "net.ipv6.conf.$tap.disable_ipv6=1" 2> /dev/null || true; } &&
    sudo ip addr add "$host_ip/30" dev "$tap" && sudo ip link set "$tap" up &&
    sudo sysctl -qw net.ipv4.ip_forward=1; } > "$work/net.err" 2>&1 \
    || blocked "could not set up the network boundary: the tap $tap could not be made: $(head -c 300 "$work/net.err" | tr '\n' ' ')"
  sudo nft -f "$work/qare_vm.nft" > "$work/net.err" 2>&1 \
    || blocked "could not set up the network boundary: the nftables table could not be made: $(head -c 300 "$work/net.err" | tr '\n' ' ')"
  # The runner's docker drops what it does not know in its forward chain, so
  # the guest's traffic, already held by qare's table, is accepted there.
  if sudo iptables -n -L DOCKER-USER > /dev/null 2>&1; then fw_chain=DOCKER-USER
  elif [ "$(sudo iptables -S FORWARD 2> /dev/null | head -1)" = "-P FORWARD DROP" ]; then fw_chain=FORWARD; fi
  if [ -n "$fw_chain" ]; then
    { sudo iptables -I "$fw_chain" 1 -i "$tap" -j ACCEPT &&
      sudo iptables -I "$fw_chain" 1 -o "$tap" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT; } > "$work/net.err" 2>&1 \
      || blocked "could not set up the network boundary: docker's forward chain would not take the tap: $(head -c 300 "$work/net.err" | tr '\n' ' ')"
  fi
  # The resolver and its name proxy: qare's own code, from the flavour
  # image, on the runner's network, as the runner's user, with nothing
  # mounted but the policy and the directory its record goes to. It asks
  # before it hands out an address, and for each address a profile declares
  # as itself before it starts; the loop below lets the address through and
  # sends the guest's connections to it on 80 and 443 to the two ports the
  # proxy listens on for it, in one transaction, then answers. A port
  # outside the proxy's range, or an address that is not one, is refused.
  mkdir -p "$out/dns"
  cp "$policy_file" "$out/policy.json"
  mkfifo "$work/dns.in"
  in_proxy_range() { [[ "$1" =~ ^[0-9]{1,5}$ ]] && [ "$1" -ge "$proxy_first" ] && [ "$1" -le "$proxy_last" ]; }
  allow_loop() {
    local line address http_port https_port rest
    while IFS= read -r line; do
      case "$line" in
        ready) : > "$work/dns.ready" ;;
        allow\ *)
          read -r address http_port https_port rest <<< "${line#allow }"
          if [[ "$address" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && [ -z "$rest" ] && in_proxy_range "$http_port" && in_proxy_range "$https_port" &&
            printf 'add element inet qare_vm allowed { %s }\nadd element inet qare_vm proxied { %s . 80 : %s . %s, %s . 443 : %s . %s }\n' \
              "$address" "$address" "$host_ip" "$http_port" "$address" "$host_ip" "$https_port" | sudo nft -f - 2>> "$work/allow.err"; then
            echo "ok $address"
          else
            echo "no $address"
          fi
          ;;
      esac
    done
  }
  max_lookups=()
  [ -z "${QARE_VM_MAX_LOOKUPS:-}" ] || max_lookups=(--max-lookups "$QARE_VM_MAX_LOOKUPS")
  docker run -i --rm --name "$dns_name" --network host -u "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$out/policy.json:/qare-vm/policy.json:ro" -v "$out/dns:/qare-vm/dns" \
    "$image" qare boundary dns --listen "$host_ip:$dns_port" --policy /qare-vm/policy.json --record /qare-vm/dns/dns.json \
      --proxy-ports "$proxy_first-$proxy_last" "${max_lookups[@]}" \
    < "$work/dns.in" 2> "$out/dns.log" | allow_loop > "$work/dns.in" &
  dns_pid=$!
  waited=0
  until [ -f "$work/dns.ready" ]; do
    waited=$((waited + 1))
    if [ "$waited" -gt 300 ] || ! kill -0 "$dns_pid" 2> /dev/null; then
      blocked "could not set up the network boundary: the resolver did not start: $(tail -n 3 "$out/dns.log" 2> /dev/null | tr '\n' ' ')"
    fi
    sleep 0.1
  done
  net_config=',
  "network-interfaces": [{"iface_id": "eth0", "guest_mac": "06:00:c6:12:fa:02", "host_dev_name": "'"$tap"'"}]'
  boot_net=" qare.net=$guest_ip/30,$host_ip"
  mark net_s "$(since "$step")"
fi

# The chroot the jailer starts Firecracker in holds the kernel, the disks and
# the configuration, and nothing else of the runner's.
root="$base/firecracker/$id/root"
vcpus="${QARE_VM_VCPUS:-$(nproc)}"
mem_mib="${QARE_VM_MEM_MIB:-$(awk '/MemTotal/ { print int($2 / 1024 * 3 / 4) }' /proc/meminfo)}"
cat > "$work/vm.json" <<EOF
{
  "boot-source": {
    "kernel_image_path": "/vmlinux",
    "boot_args": "console=ttyS0 reboot=k panic=-1 quiet ro init=/sbin/qare-agent qare.mode=run$boot_net"
  },
  "drives": [
    {"drive_id": "root", "path_on_host": "/rootfs.img", "is_root_device": true, "is_read_only": true},
    {"drive_id": "scratch", "path_on_host": "/scratch.img", "is_root_device": false, "is_read_only": false},
    {"drive_id": "images", "path_on_host": "/images.tar", "is_root_device": false, "is_read_only": true},
    {"drive_id": "inputs", "path_on_host": "/inputs.img", "is_root_device": false, "is_read_only": false},
    {"drive_id": "output", "path_on_host": "/output.img", "is_root_device": false, "is_read_only": false}$cache_drive
  ],
  "machine-config": {"vcpu_count": $vcpus, "mem_size_mib": $mem_mib}$net_config
}
EOF
if ! { sudo mkdir -p "$root" &&
  sudo cp "$files/vmlinux" "$files/rootfs.img" "$root/" &&
  sudo mv "$work/images.tar" "$work/inputs.img" "$work/scratch.img" "$work/output.img" "${cache_disk[@]}" "$work/vm.json" "$root/" &&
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
# The runner's records of what left the VM, read once it has stopped: the
# resolver is asked to stop and writes its last record (one that died first
# left a record that says so, or none), then the firewall's sets are read.
if [ -n "$policy_file" ]; then
  if [ "$(docker inspect -f '{{.State.Running}}' "$dns_name" 2> /dev/null)" = true ]; then
    docker stop -t 10 "$dns_name" > /dev/null 2>&1 || true
  fi
  docker rm -f "$dns_name" > /dev/null 2>&1 || true
  wait "$dns_pid" 2> /dev/null || true
  sudo nft --json list table inet qare_vm > "$out/firewall.json" 2> "$work/net.err" || rm -f "$out/firewall.json"
  net_down
  [ "$(value net)" = eth0 ] || blocked "ran with the guest's network as $(value net), not the one interface the runner attached" console
else
  [ "$(value net)" = none ] || blocked "ran with a network interface in the guest ($(value net)), which it was not given" console
fi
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
network_args=() network_mounts=()
if [ -n "$policy_file" ]; then
  network_mounts=(-v "$out/policy.json:/qare-vm/policy.json:ro")
  network_args=(--policy /qare-vm/policy.json)
  if [ -f "$out/dns/dns.json" ]; then network_mounts+=(-v "$out/dns/dns.json:/qare-vm/dns.json:ro"); network_args+=(--dns /qare-vm/dns.json); fi
  if [ -f "$out/firewall.json" ]; then network_mounts+=(-v "$out/firewall.json:/qare-vm/firewall.json:ro"); network_args+=(--firewall /qare-vm/firewall.json); fi
fi
collected="$(host_run -v "$root/output.img:/qare-vm/output.img:ro" -v "$record:/qare-vm/images.json:ro" "${network_mounts[@]}" "$image" qare boundary collect \
  --output /qare-vm/output.img --evidence "$workspace/evidence" --images /qare-vm/images.json "${network_args[@]}" \
  --monitor firecracker --monitor-version "$monitor_version" --vm-image "$vm_image")"
mark collect_s "$(since "$step")"
ok="$(jq -r '.ok' <<< "$collected" 2> /dev/null)"
if [ "$ok" != true ]; then
  reason="$(jq -r '.reason // empty' <<< "$collected" 2> /dev/null)"
  blocked "returned no evidence the runner accepts: ${reason:-the extractor did not run}" console
fi
code="$(jq -r '.exit' <<< "$collected")"
# The build cache (phase 6): read from its own disk by the same extractor,
# under cache/, into a directory of this run's, then moved where the step that
# saves it looks. It never changes the run's outcome: a cache that did not
# come back is said, and nothing is saved.
cache_line=""
if [ -n "$cache_out" ]; then
  step="$(now)"
  cache_said="$(value cache_bytes)"
  if [ -z "$cache_said" ] || [ "$cache_said" = none ]; then
    cache_line="not written by the guest: $(value cache_error)"
  else
    sudo chown "$(id -u):$(id -g)" "$root/cache.img" || true
    mkdir -p "$work/cache-out"
    cached="$(docker run --rm --network none -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$root/cache.img:/qare-vm/cache.img:ro" -v "$work/cache-out:/qare-vm/cache-out" \
      "$image" qare boundary cache --output /qare-vm/cache.img --into /qare-vm/cache-out/cache)"
    if [ "$(jq -r '.ok' <<< "$cached" 2> /dev/null)" = true ]; then
      rm -rf "$cache_out" && mv "$work/cache-out/cache" "$cache_out" \
        && cache_line="$(jq -r '"\(.written) files, \(.bytes) bytes, saved by the step after the run"' <<< "$cached")" \
        || cache_line="read, and could not be moved to $cache_out"
    else
      cache_line="not saved: $(jq -r '.reason // "the extractor did not run"' <<< "$cached" 2> /dev/null)"
    fi
  fi
  mark cache_s "$(since "$step")"
fi
{
  echo "### The run, inside the VM"
  echo
  echo "| | |"
  echo "| --- | --- |"
  echo "| Guest image | \`$vm_image\` |"
  if [ -n "$policy_file" ]; then
    echo "| Monitor | Firecracker $monitor_version under its jailer, uid $jail_uid, $vcpus vCPUs, $mem_mib MiB, one tap held to the allow list by address, and on ports 80 and 443 by name |"
    echo "| Allow list | $(jq -r '[(.allowed[] | "`\(.host)`"), (.addresses[] | "`\(.address)`")] | if length == 0 then "nothing: no name resolves and no connection leaves" else join(", ") end' "$out/policy.json") |"
    if [ -f "$workspace/evidence/boundary.json" ]; then
      echo "| Lookups and connections | $(jq -r '"\(.lookups | length) names looked up, \(.connections | length) connections tried"' "$workspace/evidence/boundary.json" 2> /dev/null) |"
      jq -r '(.refused // [])[] | "| Refused | `refused: undeclared destination from the VM: \(.)` |"' "$workspace/evidence/boundary.json" 2> /dev/null
      jq -r '(.incomplete // [])[] | "| Record not whole | \(.) |"' "$workspace/evidence/boundary.json" 2> /dev/null
    fi
  else
    echo "| Monitor | Firecracker $monitor_version under its jailer, uid $jail_uid, $vcpus vCPUs, $mem_mib MiB, no network interface |"
  fi
  echo "| Images handed in | $(jq -r '[.images[] | select(.handedIn) | "`\(.ref)`"] | if length == 0 then "none beside the flavour image" else join(", ") end' "$record") |"
  jq -r '.images[] | select(.handedIn | not) | "| Not handed in | `\(.ref)` (\(.for | join("; "))): \(.reason) |"' "$record"
  jq -r '.unresolved[] | "| Not known before the build | \(.for): \(.reason) |"' "$record"
  [ -z "$cache_line" ] || echo "| Build cache written in the VM | $cache_line |"
  echo "| Verdict | $(jq -r '.verdict' <<< "$collected") (the guest's run exited $(jq -r '.guestExit' <<< "$collected")) |"
  echo "| Wall clock | $(IFS=' '; echo "${timings[*]}") |"
} >> "$summary"
write_timings
exit "$code"
