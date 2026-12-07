#!/usr/bin/env bash
# Boot qare-vm on this runner and hold the guest to what phase 1 of #314
# promises (#539): the files match VM.json, Firecracker runs under its jailer
# as a user of its own, the guest has no network interface, no /dev/kvm and
# no module loading, docker answers, an image loads from a disk, and
# `qare --version` runs in it.
#
#   images/vm/boot.sh <qare-vm image> <qare image to load> [expected version]
#
# Needs Linux on x86_64, /dev/kvm, docker and passwordless sudo: a
# GitHub-hosted runner has all four. Never run it on a machine that outlives
# the job: it runs the jailer as root. Writes the guest's console to
# $QARE_VM_OUT (default ./vm-boot) and a summary to $GITHUB_STEP_SUMMARY.
set -euo pipefail

vm_image="${1:?usage: images/vm/boot.sh <qare-vm image> <qare image> [expected version]}"
qare_image="${2:?usage: images/vm/boot.sh <qare-vm image> <qare image> [expected version]}"
expected="${3:-}"
out="${QARE_VM_OUT:-$PWD/vm-boot}"
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
# The jailer's user: no account, no sudo, no group of the runner's.
jail_uid=61539
jail_gid=61539
boot_budget_s="${QARE_VM_BOOT_BUDGET_S:-10}"
id="qare-vm-$$"
base="$(mktemp -d)"
work="$(mktemp -d)"
rm -rf "$out"
mkdir -p "$out"

now() { date +%s.%N; }
cleanup() {
  sudo rm -rf "$base" 2>/dev/null || true
  rm -rf "$work"
  [ -n "${cid:-}" ] && docker rm -f "$cid" > /dev/null 2>&1 || true
}
trap cleanup EXIT

[ "$(uname -m)" = x86_64 ] || { echo "qare-vm boots on x86_64; this runner is $(uname -m)" >&2; exit 1; }
[ -c /dev/kvm ] || { echo "/dev/kvm is not there: this runner offers no hardware virtualisation" >&2; exit 1; }

# The files, out of the image, each held to VM.json.
cid="$(docker create --platform linux/amd64 "$vm_image" /none)"
for f in VM.json vmlinux rootfs.img firecracker jailer kernel.config qare-vm-run; do
  docker cp -q "$cid:/$f" "$work/$f"
done
docker rm "$cid" > /dev/null
cid=""
(cd "$work" && jq -r '.files | to_entries[] | "\(.value)  \(.key)"' VM.json | sha256sum -c --quiet -) \
  || { echo "a file in $vm_image does not match the SHA-256 its VM.json names" >&2; exit 1; }
cp "$work/VM.json" "$out/VM.json"

# The chroot the jailer starts Firecracker in holds the kernel, the disks and
# the configuration, and nothing of the runner's.
root="$base/firecracker/$id/root"
sudo mkdir -p "$root"
sudo cp "$work/vmlinux" "$work/rootfs.img" "$root/"
docker save -o "$work/images.tar" "$qare_image"
sudo mv "$work/images.tar" "$root/images.tar"
truncate -s 8G "$work/scratch.img"
mkfs.ext4 -q -F -L scratch "$work/scratch.img"
sudo mv "$work/scratch.img" "$root/scratch.img"
cat > "$work/vm.json" <<EOF
{
  "boot-source": {
    "kernel_image_path": "/vmlinux",
    "boot_args": "console=ttyS0 reboot=k panic=-1 ro init=/sbin/qare-agent qare.mode=check qare.image=$qare_image"
  },
  "drives": [
    {"drive_id": "root", "path_on_host": "/rootfs.img", "is_root_device": true, "is_read_only": true},
    {"drive_id": "scratch", "path_on_host": "/scratch.img", "is_root_device": false, "is_read_only": false},
    {"drive_id": "images", "path_on_host": "/images.tar", "is_root_device": false, "is_read_only": true}
  ],
  "machine-config": {"vcpu_count": 2, "mem_size_mib": 4096}
}
EOF
sudo mv "$work/vm.json" "$root/vm.json"
sudo chown -R "$jail_uid:$jail_gid" "$root"

start="$(now)"
set +e
sudo timeout 300 "$work/jailer" \
  --id "$id" \
  --exec-file "$work/firecracker" \
  --uid "$jail_uid" --gid "$jail_gid" \
  --chroot-base-dir "$base" \
  --cgroup-version 2 \
  -- --no-api --config-file /vm.json < /dev/null 2>&1 \
  | perl -MTime::HiRes=time -e '$|=1; $s=time; while(<STDIN>){ printf "%.3f %s", time-$s, $_ }' > "$out/console.log"
code="${PIPESTATUS[0]}"
set -e
wall="$(awk -v a="$start" -v b="$(now)" 'BEGIN { printf "%.2f", b - a }')"

value() { grep -a "QARE-VM $1 " "$out/console.log" | tail -1 | sed "s/^[0-9.]* QARE-VM $1 //" | tr -d '\r'; }
problems=()
[ "$code" -eq 0 ] || problems+=("the jailer exited $code")
[ "$(value exit)" = 0 ] || problems+=("the agent did not finish cleanly: $(value error)")
[ "$(value kvm)" = absent ] || problems+=("the guest has /dev/kvm")
[ "$(value modules)" = none ] || problems+=("the guest can load modules")
[ "$(value devmem)" = absent ] || problems+=("the guest has /dev/mem")
[ "$(value net)" = none ] || problems+=("the guest has a network interface: $(value net)")
[ "$(value root)" = ro ] || problems+=("the guest's root is not read-only")
[ -n "$(value docker_s)" ] || problems+=("docker never answered in the guest")
version="$(value qare_version)"
[ -n "$version" ] || problems+=("qare --version did not run in the guest")
[ "$(value ran)" = "docker run --rm ${qare_image} qare --version" ] || problems+=("the guest did not report the command it ran: $(value ran)")
if [ -n "$expected" ] && [ "$version" != "$expected" ]; then problems+=("qare --version printed '$version', expected '$expected'"); fi
docker_s="$(value docker_s)"
if [ -n "$docker_s" ] && awk -v a="$docker_s" -v b="$boot_budget_s" 'BEGIN { exit !(a > b) }'; then
  problems+=("docker answered at ${docker_s}s of guest uptime, over the boot budget of ${boot_budget_s}s")
fi

{
  echo "### qare-vm boot"
  echo
  echo "| | |"
  echo "| --- | --- |"
  echo "| Image | \`$vm_image\` |"
  echo "| Versions | $(jq -r '.versions | to_entries | map("\(.key) \(.value)") | join(", ")' "$out/VM.json") |"
  echo "| Monitor | Firecracker under its jailer, uid $jail_uid, 2 vCPUs, 4 GiB, no network interface |"
  echo "| Init started | $(value init_s) s of guest uptime |"
  echo "| Docker answered | ${docker_s:-never} s (budget ${boot_budget_s} s) |"
  echo "| Image loaded from disk | $(value loaded_s) s: $(value loaded) |"
  echo "| Ran in the guest | \`$(value ran)\`: ${version:-did not run}, at $(value ran_s) s |"
  echo "| Guest facts | kvm $(value kvm), modules $(value modules), /dev/mem $(value devmem), network $(value net), root $(value root), kernel $(value kernel), docker $(value docker) $(value docker_info) |"
  echo "| Wall clock, jailer start to exit | ${wall} s |"
} >> "$summary"

if [ "${#problems[@]}" -gt 0 ]; then
  printf 'qare-vm boot: %s\n' "${problems[@]}" >&2
  tail -n 60 "$out/console.log" >&2
  exit 1
fi
echo "qare-vm booted: docker at ${docker_s}s, qare $version, wall ${wall}s"
