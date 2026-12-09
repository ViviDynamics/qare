# Execute in a VM on GitHub-hosted runners, with egress enforced outside it

Issue #314. Decision record: [ADR-0014](../decisions/adr-0014-execute-in-a-vm-on-hosted-runners.md)
(accepted). Status: design accepted by the owner on 2026-12-07, with the
answers to its open questions recorded at the end; built in phases.

## Scope

In: the execute and main_execute jobs on a GitHub-hosted Linux runner boot a
small VM with KVM and run `qare run` inside it, with its own docker daemon.
The runner, outside the VM, enforces an allow list derived from the profile
with firewall rules and a resolver, records every lookup and connection the
VM attempts, and publishes the record as evidence. A run that asks for the VM
and cannot have it is never run without it.

Out: self-hosted runners (they may use it, but ADR-0005's conditions stay),
the plan job's base exploration (ADR-0011), the jobs that run no pull
request code, arm64, macOS and Windows runners, per-check attribution of the
run-wide record, and any inspection of what travels to a declared host.

## Recommendation in brief

- **Firecracker**, pinned by release version and the SHA-256 of its binary,
  shipped inside a new `qare-vm` image so no job downloads it from anywhere
  else.
- **A purpose-built guest**: an upstream LTS kernel built from a config kept
  in this repository (no modules, no initramfs), and a small root filesystem
  holding the docker engine, compose, buildx, iptables and qare's guest
  agent. Published with every release as `ghcr.io/vividynamics/qare-vm`,
  resolved to its digest like the rest of the family, booted by the release
  guard before it ships.
- **Images enter on a disk, not over the network.** The runner pulls the
  flavour image by digest, as execute does today, and the images the stack
  names, then hands them to the guest. Registries stay off the VM's allow
  list, because a public registry is a way to carry data out.
- **One tap, `nftables`, and qare's own resolver on the runner.** DNS only to
  the resolver; TCP only to addresses the resolver handed out for allowed
  names; everything else dropped and counted. Name checking for ports 80 and
  443 in a later phase, so a shared CDN address does not open every name it
  serves.
- **Evidence leaves as a tar stream on an output disk**, read by qare's
  extractor after the VM has stopped. The runner writes `boundary.json`
  beside it, which the guest cannot touch, and an undeclared destination
  refuses the run.
- **A pipeline input `execute-vm`**: `block` or `off`. `block` is offered
  from phase 4, enforcing by address, and checks names on ports 80 and 443
  from phase 5. Phase 5's release warns on GitHub-hosted runners, and the
  release after it makes `block` the default there. No record-only value.
- **What it costs, measured on `ubuntu-latest`:** KVM is there; Firecracker
  reached a docker daemon in 2.7 to 3.5 s with a stock kernel; the whole
  addition to an execute job is about 15 to 20 s for the core flavour and 40
  to 50 s for the web flavour, most of it loading the image into the guest.

## What runs where

```
GitHub-hosted runner (Ubuntu, KVM)                         VM (Firecracker)
--------------------------------------------------------   -----------------------------------
Actions runner, job token, runtime token                   guest kernel (qare-vm)
checkout, artifact downloads, cache restore                guest agent (PID 1)
docker (the runner's): pulls images by digest,             dockerd, containerd, compose, buildx
  runs qare's host-side tools, --network none              qare flavour image (loaded from disk)
policy: qare boundary policy  -> allow list                qare run, exactly as ADR-0005 starts it
resolver: qare boundary dns   <- DNS from the tap ------   the stack, its resolver and relay (#382)
nftables table qare_vm        <- every packet from tap -   command and client cells (#224, ADR-0006)
firecracker under its jailer  -- block devices ------->    suites, seeds, builds
  (own uid, no sudo, chroot, seccomp, cgroup)
extractor: qare boundary collect <- output disk (tar) -   evidence written by the run
boundary.json, merge, redact, upload
```

The guest starts the run with the same `docker run` line the pipeline's
"Run the plan" step uses today, against the guest's daemon, with the
workspace at the same absolute path. qare's code does not learn it is in a
VM, except that the evidence names the boundary.

## The VM technology

**Firecracker**, for these reasons:

- It is built for running untrusted code from many tenants on one host, and
  its device model is the smallest of the candidates: virtio block, net and
  vsock, a serial port, and a keyboard controller used only to reset. Every
  device is surface pull request code can reach; this design needs block,
  net and serial.
- It is written in Rust and ships a **jailer** that starts the monitor in a
  chroot, as a user of its own, with a seccomp filter for each thread and
  cgroup limits. On a hosted runner the runner's own user has passwordless
  `sudo`, so the monitor must not run as that user.
- It is Apache-2.0, released as static binaries with published checksums,
  and boots a kernel image straight to init with no firmware.
- It has no shared filesystem. This design moves data by block device in
  any case, so that the runner never mounts anything the guest wrote.

Pinning: the release build downloads one Firecracker release, checks the
SHA-256 of `firecracker` and `jailer` against values committed in
`images/vm/`, and copies both into the `qare-vm` image. The version is
stamped in the image's `VM.json` and read into every run's evidence. An
upgrade is a reviewed change to the version and the two checksums.

**Cloud Hypervisor** is the fallback (Apache-2.0 and BSD-3-Clause, also
Rust). It has more devices than this design needs (PCI, virtio-fs, hotplug,
firmware boot), which is more surface, and it boots a stock distribution
kernel with less work. If Firecracker's guest kernel proves costly to keep,
it is the second choice. The measurements below boot both.

QEMU's `microvm`, Kata Containers, gVisor, Sysbox and docker-in-docker are
weighed in ADR-0014's options table.

## The guest image

**What it holds** (`images/vm/`):

- `kernel.config` and `kernel.version`: an upstream longterm kernel, its
  tarball's SHA-256 committed beside the version. Built in a pinned builder
  image. Configured for this guest alone: virtio-mmio block and net,
  ext4, overlayfs, cgroup v2, namespaces, veth, bridge, netfilter and NAT
  for docker's networks, seccomp; no module loading
  (`CONFIG_MODULES=n`), no `/dev/mem`, no initramfs, no virtualisation
  extensions offered to the guest.
- `Dockerfile`: the root filesystem, from a Debian slim image pinned by
  digest, with the docker engine's static binaries (`dockerd`,
  `containerd`, `runc`, `docker`), the compose and buildx plugins and
  `iptables`, each pinned by version and SHA-256, and qare's guest agent.
- `agent`: the guest's PID 1. It mounts the disks, configures the network
  from the kernel command line, starts dockerd, loads the images from the
  image disk, starts the run with the argument list on the input disk,
  writes the evidence directory as a tar stream to the output disk, writes
  its exit status, and powers the VM off. A short program in a language the
  image already carries; it holds no policy, since nothing in the guest is
  trusted after the run starts.
- `firecracker.sha256`, `jailer.sha256` and `firecracker.version`.

**How it is built and published:** a new job in `release.yml`, beside the
image family, builds the kernel and the root filesystem, packs them as a
read-only ext4 image (or erofs, if the kernel and the measurement agree),
and publishes one OCI image, `ghcr.io/vividynamics/qare-vm:<version>`, built
`FROM scratch` and holding `vmlinux`, `rootfs.img`, `firecracker`, `jailer`
and `VM.json`. Being an ordinary image, it reuses everything the family
already has: tags by release, resolution to a digest with
`docker buildx imagetools inspect`, a pull by digest, and the evidence
naming both. The execute job takes the files out with `docker create` and
`docker cp`, and checks each against the SHA-256 list in `VM.json` before it
boots anything.

**Signed:** the family is trusted today by digest, resolved from the release
tag at run time, and the VM image is pinned the same way. On top of that,
decided on 2026-12-07, the release attests the build provenance of
`qare-vm` (GitHub's artifact attestations, signed for this repository's
release workflow), and execute verifies the attestation for the digest it
pulled before it boots anything. The attestation is made from phase 1;
execute checks it from phase 2, when it first boots the image.

**Versioned alongside qare's images:** the same release tag, built in the
same release run, so a `qare-ref` names one flavour image and one VM image.
A guest older or newer than the run's image is never combined with it.

**Kept small:** a size budget file like core's (`images/vm/size-budget`),
enforced in CI. The engine, compose and buildx are most of it. The guest
holds no qare, no node and no browser: those arrive in the flavour image.

## Boot time and image cache budget

Measured on 2026-12-07 on `ubuntu-latest` by a throwaway workflow on an
orphan branch, since deleted (runs 47739493784 and 47740099367; a first run,
47736585511, was cancelled after a guest that never exited held it, and
gave the same Firecracker numbers). The guest was a stock Ubuntu 24.04
kernel (6.8, with its initramfs) and an Ubuntu root filesystem with
`docker.io` 29.1.3 and compose, so these are an upper bound: the
purpose-built guest boots with no initramfs and holds less. Where two runs
differ, both are given.

**The runner.** Ubuntu 26.04.1 LTS, kernel 7.0 (Azure), 4 vCPUs (AMD EPYC
9V74, AMD-V offered to the runner), 15.6 GiB of memory, 87 GB of free disk.
`/dev/kvm` is there, `root:kvm` mode 0660, and the runner's user is not in
`kvm`; a udev rule opened it in 0.06 s. The design grants it to the jailer's
user alone rather than to everyone.

**Boot, to a docker daemon that answers** (four vCPUs, 12 GiB, the guest
kernel's uptime at each mark):

| Monitor | Init starts | Docker answers | Wall clock, launch to exit |
| --- | --- | --- | --- |
| Firecracker v1.18.0 | 1.56 to 1.59 s | 2.66 to 3.53 s | 3.2 to 4.2 s |
| Cloud Hypervisor v55.0 | 0.88 to 1.47 s | 1.65 to 2.14 s | 2.2 to 4.9 s |
| QEMU 10.2.1, `microvm` | 0.74 to 0.76 s | 1.50 to 1.99 s | 9.0 to 11.7 s (the reset at the end took seconds to end the process) |

**Getting the monitor.** Firecracker's release tarball is 7.6 MB and
downloaded in 1.4 to 3.6 s; Cloud Hypervisor's static binary is 7.7 MB, under
a second. QEMU from the runner's package archive took 11 to 24 s to install.
Shipping the monitor inside `qare-vm` makes this part of that image's pull.

**The run's images, inside the guest** (Firecracker unless named):

| Step | Time |
| --- | --- |
| Pull `qare-core` (113 MB) on the runner / in the guest through NAT | 3.8 to 4.7 s / 6.8 to 9.0 s |
| Pull `qare-web` (551 MB) on the runner | 13.4 to 15.9 s |
| `docker save` on the runner: core / web | 1.8 to 2.2 s / 8.8 to 11.1 s |
| Make the image disk (`mkfs.ext4 -d`, both images) | 4.8 to 5.3 s |
| `docker load` in the guest: core | 4.8 to 6.2 s |
| `docker load` in the guest: web | 16.3 to 21.0 s (Cloud Hypervisor 15.1 s, QEMU 16.8 s; Firecracker's async block engine made no difference) |
| `qare --version` in the guest / on the runner | 0.8 to 1.1 s / 0.3 to 0.4 s |
| `examples/compose-app`: build, start, healthy, cold, in the guest / on the runner | 1.6 to 1.9 s / 1.8 s (a first runner sample of 9.1 s looks like a slow registry pull) |
| A shell loop of three million additions, guest / runner | 2.6 and 3.6 s / 2.9 and 3.8 s: no measurable cost to computation |

**What a guest reaches with plain NAT.** From the guest, with the runner
only forwarding and masquerading (no rules of qare's), the instance
metadata service (`169.254.169.254`) and the platform agent address
(`168.63.129.16`) both answered HTTP 200, under Firecracker and QEMU.
Only status codes were recorded. This is why the rules drop them by
address before anything else, and why the CI proof in phase 4 tries both.

**The guest image's size,** for this upper-bound guest: a 614 MB tree, an
ext4 image of 682 MB, 230 MB compressed with zstd at level 3, decompressed in
1.2 s. The purpose-built guest of phase 1 (#539) came out at a root tree of
about 400 MB (the static engine, compose and buildx are most of it) and an
image docker reports as 161 MB; `images/vm/size-budget` holds it to 200 MB.

**The budget this gives, per execute job, on top of today's:**

| | `core` flavour | `web` flavour |
| --- | --- | --- |
| Pull `qare-vm` (estimate, at the rate `qare-web` pulled) | 3 to 7 s | 3 to 7 s |
| `docker save` and the image disk | about 4 s | about 15 s |
| Boot to docker | about 3 s | about 3 s |
| `docker load` in the guest | about 6 s | 16 to 21 s |
| Stop, extract, record | under 1 s | under 1 s |
| **Total** | **about 15 to 20 s** | **about 40 to 50 s** |

A stack's own images add their save and load on top, roughly at the rates
above, and the inputs disk adds the time to copy the checkout. Two ways to
cut the load, for a later phase if the numbers call for it: publish, per
flavour, a docker data disk with the flavour image already loaded, which
the runner copies instead of loading (a gigabyte copy is a second or two);
or pull the flavour image in the guest straight from the registry, which
saves the save and the disk but puts the registry on the allow list.

**What the measurements say about the choice.** Firecracker was the slowest
of the three to boot by about a second, and up to a quarter slower to load
the web image, with the stock kernel and initramfs. That is five seconds or
so in a job that already spends minutes. It is not a reason to trade its
smaller device model and its jailer for a faster boot, but it is recorded
so the owner could weigh it. The owner chose Firecracker on 2026-12-07. Cloud Hypervisor's network
was misconfigured in the experiment, so its pull and compose rows are
missing; its boot and load rows stand.

## The allow list

**Derived, never maintained twice.** Before the VM boots, the execute job
runs `qare boundary policy` in the flavour image, with `--network none`,
the checkout mounted read-only and no docker socket. It reads the profile as
the run will, and writes `policy.json`. Its sources:

| Source | On the list | Why |
| --- | --- | --- |
| `target.url` and `target.hosts` | Yes, with the same `*.` wildcard rule | The browser, the command cell's gate and suites reach the target |
| `client.hosts` | Yes | The client cell's gate dials them on the build's behalf |
| `mail.source.url` of `kind: inbox`, when execute reads it | Yes | A mail check reads it |
| `outbound.hosts` (new) | Yes | Hosts a build's `RUN` steps or a suite fetch from: a package index, a font CDN |
| `stubs[].hosts` | **Never**, and recorded by name if looked up | The stack's resolver answers them inside the VM. A lookup that reaches the runner came from outside the stack (a suite, a build) and would have reached the real vendor |
| The relay | Nothing | The relay publishes the stack's ports on the guest's loopback, where the run and its browser are. Nothing on the runner reaches into the VM, and the VM publishes nothing |
| Registries of the images the stack names | No, by default | Images are pulled on the runner (below). A registry is on the list only if `outbound.hosts` names it, for an image the runner cannot know in advance |
| GitHub, the Actions services, ghcr | **Never** | Nothing in the VM needs them. The flavour image and the inputs arrive on disks, and the evidence leaves on one |

`policy.json` is uploaded with the evidence, so a reviewer sees what the run
allowed. The profile is a file in the pull request, so a pull request can
add a host; the addition is in the diff, in the policy and in the comment,
as ADR-0006 says of `client.hosts`.

**Images.** The runner pulls, by digest, the flavour image (as today) and
the images the stack names: the `image:` of every service the resolved
compose file starts, the `FROM` of every Dockerfile a service builds (with
its `ARG` defaults), `app.boot.image` for a stack booted by command, and
`base.image`. The compose file is resolved by the runner's compose binary
inside a container with `--network none`, so a remote `include:` cannot
fetch anything. The images go into the guest on the image disk as one
`docker save` stream. A `FROM` qare cannot resolve without running the build
(a build argument with no default, a stage fetched by a `RUN` step) is
pulled in the guest only if `outbound.hosts` names its registry; otherwise
the build fails, and the run names the image and the host it would have
needed.

## Enforcement and recording on the runner

**The tap.** One tap device, `qvm0`, owned by the jailer's user, with the
runner side at `198.18.250.1/30` and the guest at `198.18.250.2`, from the
benchmarking range (RFC 2544) that no real host and no docker pool uses, so
it cannot clash with a network the runner or its daemon already holds. The
guest's resolver is `198.18.250.1`. No IPv6 is configured on either side.

**The rules.** One `nftables` table of qare's, made before the VM boots and
removed after it stops. In outline:

```
table inet qare_vm {
  set allowed  { type ipv4_addr; }                     # filled by the resolver
  set attempts { type ipv4_addr . inet_proto . inet_service; flags dynamic; counter; size 4096; }
  set never    { type ipv4_addr; flags interval;       # whatever a name resolves to
                 elements = { 0.0.0.0/8, $rfc1918, 100.64.0.0/10, 127.0.0.0/8,
                              168.63.129.16, 169.254.0.0/16, 224.0.0.0/3 } }
  chain input   { type filter hook input priority -10;
                  iifname "qvm0" ip daddr 198.18.250.1 meta l4proto { udp, tcp } th dport 53 accept
                  iifname "qvm0" counter drop }          # the runner's own services
  chain forward { type filter hook forward priority -10;
                  oifname "qvm0" ct state established,related accept
                  oifname "qvm0" drop
                  iifname "qvm0" meta nfproto ipv6 counter drop
                  iifname "qvm0" update @attempts { ip daddr . meta l4proto . th dport }
                  iifname "qvm0" ip daddr @never drop
                  iifname "qvm0" meta l4proto tcp ip daddr @allowed accept
                  iifname "qvm0" drop }
  chain nat     { type nat hook postrouting priority 100;
                  ip saddr 198.18.250.2 oifname != "qvm0" masquerade }
}
```

`$rfc1918` stands for the three private ranges of RFC 1918, defined
beside the table. A drop in this table is final. An accept is not, because the runner's
docker installs its own `FORWARD` chain with a drop policy, so the step also
adds an accept for `qvm0` to `DOCKER-USER`. The attempts set is bounded; a
set that fills is a record that is not whole, and the run is `blocked`.

**The resolver,** `qare boundary dns`, run from the flavour image on the
runner with the host's network and `CAP_NET_ADMIN` alone. It reuses the DNS
reading the stack's sink already has (`cell-wire.ts`, `egress-sink.ts`) and
adds forwarding:

- an allowed name (exact, or one label under a `*.` entry) is asked of the
  runner's own resolver; the `A` records in the answer are filtered against
  `never`, added to `allowed`, and only then returned;
- `AAAA` is answered with no records, so a client falls back to IPv4;
- any other name, and every other query type, is answered NXDOMAIN or empty
  and never forwarded;
- each distinct name is recorded with its type, whether it was allowed, the
  addresses handed out, and a count, up to a bound; past the bound the
  record says so and the run is `blocked`.

**Name checking (phase 5).** An address is not a name: one CDN address
serves many hosts, so `allowed` admits any name that shares an address with
an allowed one. Phase 5 redirects TCP ports 80 and 443 from `qvm0` to a
splice proxy on the runner, the command cell's gate logic run there: it
reads the `Host` header or the TLS server name, refuses a connection whose
name is not allowed or does not resolve to the address it was sent to,
records the name, and carries the bytes without opening TLS. A connection
that names no host on those ports is refused, as the cells refuse it.
Other ports stay by address alone.

**The record.** After the VM stops, `qare boundary collect` reads the
resolver's log and `nft --json list set inet qare_vm attempts`, and writes
`evidence/boundary.json`:

```json
{
  "boundary": "vm",
  "mode": "block",
  "monitor": { "name": "firecracker", "version": "<pinned>", "image": "ghcr.io/vividynamics/qare-vm@sha256:..." },
  "allowed": ["staging.example.com", "registry.npmjs.org"],
  "lookups": [
    { "name": "registry.npmjs.org", "type": "A", "allowed": true, "addresses": ["104.16.0.35"], "count": 14 },
    { "name": "api.billing-vendor.example", "type": "A", "allowed": false, "stub": true, "count": 1 },
    { "name": "exfil.example.net", "type": "A", "allowed": false, "count": 3 }
  ],
  "connections": [
    { "address": "104.16.0.35", "protocol": "tcp", "port": 443, "names": ["registry.npmjs.org"], "allowed": true, "packets": 412 },
    { "address": "203.0.113.7", "protocol": "tcp", "port": 4444, "names": [], "allowed": false, "packets": 6 },
    { "address": "169.254.169.254", "protocol": "tcp", "port": 80, "names": [], "allowed": false, "packets": 2 }
  ],
  "complete": true
}
```

A connection with no names is a literal address: no lookup through the
resolver led to it. This closes the gap the stack's containment states
("a connection to a literal address looks up no name, so the record cannot
list it"), for everything that leaves the VM.

**What it does to the verdict.** `qare boundary collect` merges the record
into `result.json` with the same rule the stack's record uses
(`stackEgressVerdict`): under `block`, any lookup or connection that was not
allowed refuses the run, with one reason that names each
(`refused: undeclared destination from the VM: exfil.example.net (dns);
203.0.113.7:4444 (tcp, literal address)`); a record that is not complete or
cannot be read leaves the run `blocked`. It never raises a verdict. A
declared stub host looked up at the runner is named as such, and the stub
issue step does not file it: the stub exists, something outside the stack
asked for the real vendor. The comment and the job summary list every
refused destination and say the run was inside the VM.

**The guest cannot touch any of it.** The guest's evidence arrives as a tar
stream; the extractor drops any `boundary.json` or `policy.json` it carries,
and the runner writes its own after extraction.

## Data in and out of the VM

Every disk is a file under the jailer's chroot, made by the runner, attached
to Firecracker as a virtio block device.

| Disk | Made how | In the guest | Mode |
| --- | --- | --- | --- |
| root | `rootfs.img` from `qare-vm`, checked by SHA-256 | `/` | read-only |
| images | `docker save` of the flavour image and the stack's images, raw | read by the agent as a stream into `docker load` | read-only |
| inputs | `mkfs.ext4 -d` from a directory laid out at the runner's absolute paths: the workspace with `plan.json`, the base worktree, the quarantine store, the restored build cache, the client artefacts, and `run.json` (the run's argument list and environment) | mounted, then bound at the same absolute paths | read-write copy, discarded |
| scratch | sparse file, empty ext4 | `/var/lib/docker` and `/tmp` | read-write, discarded |
| output | sparse raw file of a fixed bound | the agent writes `tar` of the evidence directory, then a trailer with its exit status | write-only from the guest's side; read by the runner |

The runner never mounts a disk the guest wrote. `qare boundary collect`
reads the output disk as a tar stream in the flavour image with
`--network none`: regular files and directories only, no links, devices or
absolute paths, nothing outside `evidence/`, and a bound on bytes and
entries. A stream that breaks a rule is dropped whole and the run is
`blocked`, naming the rule. Then redaction and upload run as today, on a
machine pull request code never ran on.

The guest's serial console goes to a file of bounded size on the runner.
It is uploaded, redacted, only when the VM did not finish cleanly: it is
the only explanation of a boot failure.

**The build cache (#381)** is restored on the runner as today and handed in
on the inputs disk. A pull request's run saves nothing. main_execute, on the
default branch, writes the new cache to a second output disk, which the
runner extracts with the same rules and saves.

**Teardown** is the VM's exit. `qare reap` is no longer needed under `block`:
the guest's daemon and everything it started end with the VM. The runner
removes the tap, the table and the disks.

## How it composes with qare's containment

| Traffic | Without the VM (today) | With `execute-vm: block` |
| --- | --- | --- |
| A booted stack's services | Internal networks; names the stack's resolver records refuse the run (#382) | The same, inside the VM. Nothing new leaves |
| A stub's hosts | Answered inside the stack | The same. Outside the stack they resolve to nothing at the runner, and are named |
| A contained command check | Its cell's gate: declared hosts only, `outbound.json` (#224) | The same, and the gate's own dials to a target leave the VM only to allowed addresses |
| A client build | Its cell's gate, `client.hosts` (ADR-0006) | The same; `client.hosts` is on the allow list |
| The run's browser, a target run | Recorded per flow in `outbound.json`; undeclared hosts refuse the run | The same, and enforced: an undeclared host cannot be reached |
| An uncontained command check (ADR-0008, `egress: uncontained`) | The runner's network | The allow list. `outbound.json` still says the check ran outside a cell; `boundary.json` says what the VM let out |
| A suite (#224) | The runner's network and the runner's daemon | The guest's daemon and the allow list. The suite's evidence still says it ran uncontained by a cell, and now also that it ran inside the VM boundary, with what it could reach |
| An image build's `RUN` steps | The runner's network | The allow list (`outbound.hosts`) |
| Image pulls | The runner's daemon, any registry | On the runner, before the VM boots, by digest; none from the VM unless declared |
| A stack qare boots uncontained (`network_mode: host`, an external network) | The runner's network | The guest's network, which is the allow list |
| Pull request code as root, through the daemon | The runner and everything on it | The guest, and the allow list |

**Suites in particular.** #224 left suites uncontained because a suite may
need the docker daemon, and a cell that hands out the daemon contains
nothing. The VM does not change that inside the guest: a suite still gets
the guest's daemon and still writes no per-check record. What changes is
the run-wide boundary around it. CONSTITUTION.md rule 7 lists suites as an
exception to "reaches nothing outside the declared stubs"; under `block` a
suite reaches the allow list, which the profile declares, and nothing else.
The owner decided on 2026-12-07 that rule 7's exceptions apply only where
there is no VM; its text says so when `block` first ships, in phase 4.

## Failure modes

| What happens | What the run reports | Falls back? |
| --- | --- | --- |
| `/dev/kvm` is absent or cannot be opened | `refused: unmet requirement: a VM boundary (execute-vm: block): /dev/kvm is not there on this runner. Nothing was provisioned.` Every criterion `unverified`; check run neutral | Never |
| The runner is not Linux x86_64 | `refused`, the same way, naming the platform | Never |
| The profile needs an emulator (`flavour: android`, `requires.virtualisation`) | `refused`, naming the reason and `execute-vm: off` as the caller's choice | Never |
| The `qare-vm` image cannot be resolved, pulled, or a file fails its SHA-256 | `blocked`, naming the image and the file | Never |
| The jailer, the tap or the rules cannot be set up | `blocked`, naming the step | Never |
| The guest does not report ready within its boot budget | `blocked`, with the console log | Never |
| The run outlives the job's budget inside the VM | The VM is stopped; `blocked`, with whatever evidence the agent streamed and the console log | Never |
| The guest exits without an evidence stream, or the stream breaks the extractor's rules | `blocked`, naming the rule | Never |
| The resolver dies, or a record is incomplete or unreadable | `blocked` | Never |
| An undeclared lookup or connection under `block` | `refused`, naming each destination; checks that ran keep their outcomes | n/a |

"Never" is the point of the table: no failure leads to the run executing on
the runner. Only the caller's own `execute-vm: off` does, and the evidence
then carries `"boundary": "none"` with the reason, and the comment says the
run had no VM boundary.

The host steps that write these outcomes run the flavour image's qare, which
needs a way to write a `result.json` for a run that never started: a
`qare boundary refuse` command that marks every planned criterion
`unverified` with the reason, so judge and the report step treat it like any
other refused or blocked run.

## The pipeline input

| Input | Default | What it is |
| --- | --- | --- |
| `execute-vm` | Empty, which is `block` on GitHub-hosted runners and `off` elsewhere, since the release after phase 5's warning releases (decided 2026-12-07, with the warning release decided 2026-12-08 and the flip's timing on 2026-12-09) | `block` runs execute and main_execute in a VM on the runner and holds what leaves it to the allow list derived from the profile. `off` runs them as ADR-0005 describes, and the evidence says the run had no VM boundary. Any other value stops the run by name. |

A value that only records was asked for in #314's original criteria. There
is none, by the owner's decisions of 2026-10-10 and 2026-12-07: `block` is
the only boundary, and it still records what it refuses as evidence, which
is how a profile author finds the hosts to declare.

The execute job records the input and the outcome in `result.json` under
`environment.boundary`, beside `environment.runnerSafety`.

## Phased plan

Each phase ships alone, changes nothing for a caller who does not opt in,
and is proven in CI on `ubuntu-latest`.

**Phase 1: the guest image.** Done in #539. In CI on `ubuntu-latest`, with
two vCPUs and 4 GiB under the jailer, the purpose-built guest (Linux 6.18.67,
no initramfs) started init at 1.1 s, docker answered at 1.8 s, the core image
loaded from its disk by 6.7 s and `qare --version` had run by 7.4 s, all in
guest uptime; 7.9 s wall from the jailer's start to its exit.

- [x] `images/vm/` builds a kernel and a root filesystem from pinned
  sources, and the release publishes `ghcr.io/vividynamics/qare-vm:<version>`
  with Firecracker and its jailer, each checked against committed SHA-256s,
  and attests the image's build provenance.
- [x] CI boots the image on `ubuntu-latest` under the jailer, loads the
  core image from an image disk, runs `qare --version` in the guest, and
  holds the boot to a budget it records.
- [x] The image holds a size budget, enforced in CI.
- [x] The guest offers no virtualisation, loads no module, and has no
  network interface unless one is attached: a CI check in the guest says
  so.
- [x] No pipeline behaviour changes.

**Phase 2: a command profile runs in the VM.** Shipped in #314's phase 2
pull request; see "What phase 2 changed from this plan" below.

- [x] The pipeline input `execute-vm` (`off` by default; `block` not yet
  offered to callers outside CI) and `qare boundary refuse`.
- [x] execute verifies the `qare-vm` provenance attestation for the pulled
  digest before it boots, and a digest without one is `blocked`.
- [x] Under `block`, execute runs `qare run` in the VM for a profile that
  boots nothing, with the workspace, base worktree, plan and quarantine store
  on the inputs disk, and the evidence back through the extractor. The VM has
  no network interface at all in this phase.
- [x] `examples/command-app` gives the same verdict and criteria outcomes in
  the VM as on the runner.
- [x] A runner without `/dev/kvm` (simulated by withholding it) is
  `refused` by name; a guest that never reports ready is `blocked` with its
  console log; neither runs anything on the runner.
- [x] A crafted evidence stream with a link, an absolute path and a path
  outside `evidence/` is refused whole.

What phase 2 changed from this plan:

- **`examples/command-app` boots an app.** Its profile starts `httpd` from a
  start command in `busybox:1.36`, so it is not a profile that boots
  nothing, and with no network interface no profile kind both boots nothing
  and needs nothing from the network (a target is probed over the network; a
  client build arrives as artefacts, phase 6). Phase 2 therefore hands in,
  beside the flavour image, the one image a command boot names
  (`app.boot.image`, read by `qare boundary images` with no network), pulled
  on the runner. That is the smallest piece of phase 3's image hand-in; the
  images a compose file names stay in phase 3.
- **The attestation is verified with no token.** The release pushes the
  attestation bundle to the registry beside the image, so execute reads it
  with ghcr's anonymous pull token and verifies it offline with
  `gh attestation verify --bundle` against this repository's release
  workflow. The execute job names no token, as before. This makes the
  GitHub CLI a runner requirement under `block`. The owner accepted that
  on 2026-12-07 as a lasting requirement: qare does not build a verifier of
  its own for the attestation.
- **The runner's side ships in the guest image** as `/qare-vm-run`
  (`images/vm/run.sh`), listed in `VM.json` and checked with the rest, so
  the pipeline runs only what the release attested.
- **The guest runs the flavour image by its release tag**, since a disk load
  carries no registry digest; the evidence still names the digest execute
  pulled.
- **Not handed in yet:** the build cache (phase 6) and a self-hosted
  runner's safety snapshot (self-hosted runners are out of scope).
- **The proof** is CI's `vm-image` job (images built from the tree, so the
  attestation step is stood in for) and the release's `vm-check` (the
  published guest, through the pipeline's own prepare step), both running
  `scripts/vm-run.sh`.

**Phase 3: a booted stack runs in the VM.** Shipped in #314's phase 3
pull request; see "What phase 3 changed from this plan" below.

- [x] The runner pulls the flavour image and the stack's images by digest
  and hands them in on the image disk; the compose file is resolved with no
  network.
- [x] `examples/compose-app` and `examples/pinned-app` boot, seed and pass in
  the VM; `examples/egress-app` is refused for its undeclared vendor by the
  stack's own record, as on the runner.
- [x] A suite that runs `docker compose exec` in a booted service works
  against the guest's daemon.
- [x] Still no network interface: a build whose `RUN` fetches from the
  internet fails, and the run names the build.

What phase 3 changed from this plan:

- **The list comes from the job, not the profile alone.** `qare boundary
  images` takes the run's own arguments, so a plan over several profiles is
  read whole, and the base side's compose file (the base tree's, booted
  with the head's profile, as the base side boots it) is read beside the
  head's. compose resolves each file with the runner's compose plugin,
  mounted into the flavour image with `--network none` and no docker
  socket; `compose config` needs no daemon.
- **"By digest" means the pull records the digest.** A stack names its
  images by tag far more often than by digest, and the guest's builds and
  compose name them as written. So the runner pulls each by the reference
  the stack writes, whatever its daemon already holds, and the runner's
  `boundary.json` names the digest each pull resolved.
- **An image pinned by digest is handed in at that digest.** Saved for one
  platform, a multi-platform image keeps only that platform's manifest and
  loses its name, so `qare-vm-run` saves it under a tag of its own and then
  names the pinned reference in the archive's index at the pinned digest,
  adding the registry's own index (read on the runner and held to that
  digest). A service's `image:` pinned by digest then runs from the
  handed-in copy: `examples/pinned-app` pins its database that way, on both
  sides.
- **A Dockerfile `FROM` pinned by digest does not build in the guest yet.**
  BuildKit (the docker driver, on containerd's image store) asks the
  image's registry for a base pinned by digest even when the image is in
  the daemon under that digest, with or without `--pull=false`; this was
  checked on daemons that had never had a network. The listing names such a
  base in `unresolvedImages`, so the evidence says why the build failed. A
  build context of `oci-layout://` pointing at the handed-in image did build
  the pinned base offline, through compose's `additional_contexts`, which
  is one way for phase 4 to close this without putting registries on the
  allow list (see "Open for phase 4" below).
- **Beyond `FROM`:** a build's `COPY --from`, `RUN --mount from=`, a named
  context of `docker-image://`, and the frontend a `syntax` directive names
  are pulled too, since each is a pull the build would make. A build
  argument with no default, or a remote build context, is named in
  `boundary.json` as `unresolvedImages` and in the job summary, and the
  build fails in the guest, naming the image.
- **`base.image` is optional.** It is the one image the run can do without:
  one that will not pull is left out and recorded, and the base side builds
  from the base tree, as on a runner whose pull fails. Any other image that
  will not pull blocks the run, naming it and what needs it. Inside the guest
  the run is told its images were handed in (`QARE_IMAGES_HANDED_IN=1`), so
  the base side reads `base.image` from its own daemon rather than asking a
  registry; this is the one place qare's code learns that it runs in the VM.
- **A new example, `examples/internet-build-app`,** is the build that fetches.
  It runs only in the VM in CI, where the run is blocked with `compose build
  exited` and the `RUN` step in its reason.
- **The proof** is `scripts/vm-run.sh` again, in CI's `vm-image` job and the
  release's `vm-check`: `command-app`, `compose-app`, `pinned-app` and
  `egress-app` on the runner and in the VM, held to the same verdict,
  criterion outcomes and stack egress record, then `internet-build-app` in the
  VM.

Open for phase 4, from phase 3: a Dockerfile `FROM` (or `COPY --from`)
pinned by digest needs either its registry reachable, which the allow list
leaves off by default because a registry can carry data out, or the build to
read the handed-in image from disk. The recommendation is the second: the
guest unpacks the image disk as an OCI layout, and the compose boot inside
the VM adds, for each base pinned by digest, a build context of
`oci-layout://` at that digest through an override file, as it already
writes overrides for the build cache. Nothing changes for a profile author,
and no registry joins the allow list. The owner chose it on 2026-12-07
(answers 12 and 13 below), and phase 4 builds it.

**Phase 4: the network boundary.** Done in #553, released in 2026.12.46;
see "What phase 4 changed from this plan" below. In the release's
`vm-check` (the published, attested guest through the pipeline's own steps),
every example gave the same verdict on the runner and in the VM; the VM
added 15.4 to 18.1 s to "Run the plan", of which the network boundary's own
setup was about 0.4 s. `boundary-app` was refused for its stub's host, an
undeclared name, the runner's own address, UDP to `1.1.1.1:53`,
`168.63.129.16`, `169.254.169.254`, a literal address and IPv6, with both of
its criteria proven; `outbound-app`'s build of its digest-pinned base looked
up its declared host alone.

- [x] The tap, the `nftables` table, `qare boundary dns`, `qare boundary
  policy` and `outbound.hosts`; `boundary.json` and `policy.json` in the
  evidence; the merge into the verdict.
- [x] A CI profile whose suite, run in the VM, tries an undeclared name, a
  literal address, `169.254.169.254`, `168.63.129.16`, the runner's own
  address, IPv6 and UDP: each fails, each is named in `boundary.json` and
  the comment, and the run is `refused`.
- [x] A declared target host and an `outbound.hosts` entry are reached; a
  declared stub host looked up from a suite resolves to nothing and is named
  as a stub.
- [x] A dead resolver and a full attempts set leave the run `blocked`.
- [x] `execute-vm: block` is offered to callers, documented as enforcing by
  address; android and `requires.virtualisation` profiles are refused under
  it, naming `execute-vm: off`.
- [x] CONSTITUTION.md rule 7 says its exceptions apply only where the run
  has no VM boundary (the owner's decision of 2026-12-07).
- [x] A Dockerfile base pinned by digest builds inside the VM from the
  handed-in images, with no registry on the allow list (the owner's
  decision of 2026-12-07).

What phase 4 changed from this plan:

- **The resolver holds no firewall rights.** `qare boundary dns` runs from
  the flavour image on the runner's network as the runner's user, with no
  capability. It writes `allow <address>` on stdout for each address it
  would hand out, and hands it out only once the runner's side, which adds
  it to the `allowed` set with `sudo nft`, answers `ok` on stdin. A resolver
  taken over through its DNS parser can ask for addresses, not change the
  rules. It listens on port 10053, and the table redirects the guest's port
  53 to it, so it needs no privilege to bind.
- **The record is split by decision.** In place of one `attempts` set, the
  table records what it let out (`passed`, new TCP connections to an allowed
  address) and what it refused (`refused` for TCP and UDP by address, port
  and protocol, `refused_other` for other protocols by address), each in a
  rule of its own before the verdict, so a set that fills never skips a
  drop, and an address refused before a lookup let it through stays named
  as refused. `packets` counts the packets that opened or tried to open a
  connection. A set at its bound is a record that is not whole.
- **IPv6 is counted at the tap's ingress hook.** The kernel drops IPv6 on an
  interface with IPv6 switched off before the prerouting hook sees it, so the
  table counts and drops it, and any frame that is neither IPv4, IPv6 nor
  ARP, at `ingress` on the tap. The guest switches IPv6 off on `eth0`, so
  only root in the guest switching it back on sends any, and that is named.
- **The runner's own address is refused at input.** The guest's packets to
  the runner itself (the tap's address on any port but DNS, and every other
  address of the runner) meet the input hook, not forward; they are refused
  and recorded there.
- **A record that is not whole lowers proven criteria to unverified.**
  judge recomputes the verdict from the criteria for anything but a
  refusal, so a run merely marked `blocked` would read as passed again. A
  resolver that died, a record at its bound, or a record that cannot be
  read turns every proven criterion unverified, naming why; a failure stays
  failed, so nothing raises a verdict. The resolver marks its record
  `stopped` only when it stops after the VM; one it was still writing when
  it died says so.
- **Declared literal addresses.** An IPv4 address a profile names as itself
  (in `target.url` or `target.hosts`) is let through as that address alone; one
  in a never range is named in `policy.json` as unreachable and never let
  through.
- **A stub's host on `outbound.hosts` is refused when the profile loads.**
  The resolver answers a stub's host as a stub's before it reads the list in
  any case.
- **Android is refused by the prepare step.** The android flavour is the
  pipeline's image flavour, not a profile value, so the prepare step refuses
  it before it touches the registry; `qare boundary policy` refuses a profile
  that requires virtualisation or an attached device.
- **Only execute.** main_execute still runs on the runner: it moves into the
  VM with the build cache, in phase 6.
- **`nft` on the runner.** The step installs `nftables` from the runner's
  package archive when the runner has no `nft`.
- **The proof** is `scripts/vm-run.sh` again, in CI's `vm-image` job and the
  release's `vm-check`. `command-app`, `compose-app`, `pinned-app`,
  `egress-app`, and two new examples, `outbound-app` (a base pinned by
  digest, and a build that fetches from its declared host) and `target-site`
  (a public target, and a suite that fetches from its declared host), give
  the same verdict, outcomes and egress record on the runner and in the VM,
  and in the VM a whole boundary record with only allowed traffic.
  `internet-build-app` is now refused, naming its undeclared host. A new
  example, `boundary-app`, runs in the VM alone: its suite, root in the guest
  through the guest's docker, reaches its declared host and tries an
  undeclared name, a stub's host, a literal address, `169.254.169.254`,
  `168.63.129.16`, the runner's own address, UDP and IPv6, and the run is
  refused naming each. A resolver killed mid-run, and a firewall record held
  to a bound of one, each leave the run blocked.

**Phase 5: names, not only addresses, on ports 80 and 443.** Done in #555,
released in 2026.12.48, with the owner's answers of 2026-12-08 (14 to 16
below); see "What phase 5 changed from this plan" below. In the release's
[`vm-check`](https://github.com/ViviDynamics/qare/actions/runs/48219895596/job/148031984615)
(the published, attested guest through the pipeline's own steps), every
example that declares its hosts gave the same verdict on the runner and in
the VM, and reached its declared hosts through the name proxy by name with
nothing refused; the VM added 18.3 to 22.1 s to "Run the plan", of which the
network boundary's own setup, the proxy included, was 0.52 to 0.67 s.
`names-app` reached `example.com` by name over TLS and HTTP and `1.1.1.1`
over TLS with no server name, and was refused for exactly four connections
to `example.com`'s address: `example.org` over TLS and over HTTP, TLS with no
server name, and HTTP with no `Host` header, with both of its criteria
proven. A resolver killed mid-run, and the name proxy with it, left the run
blocked naming both
([PR CI](https://github.com/ViviDynamics/qare/actions/runs/48215107751/job/148000809687)).

- [x] TCP 80 and 443 from the VM go through a splice proxy on the runner
  that checks the `Host` header or TLS server name against the allow list
  and the address it resolved to, and records the name.
- [x] CI shows a connection to an allowed address that asks for another
  name refused and named, and a connection that names no host refused.
- [x] `execute-vm` defaults to `block` on GitHub-hosted runners (the owner's
  decision of 2026-12-07), and stays `off` elsewhere. Not in phase 5's
  release, by the owner's answer of 2026-12-08: that release keeps `off`
  the default and warns on GitHub-hosted runners, and the default flips in
  the release after it. Flipped in the next merge after 2026.12.49, with
  nothing merged before it (the owner's answer of 2026-12-09); see "What the
  flip changed" below. Proven on `ubuntu-latest` by CI's `vm-image` job and
  the release's `vm-check`, which leave `QARE_EXECUTE_VM` empty, as execute
  has it for a caller who leaves the input unset, run the pipeline's own
  step that chooses, and require `block` and a run inside the VM.

What phase 5 changed from this plan:

- **The proxy is in the resolver's process.** A connection's name is
  checked against the addresses the resolver handed out for it, so the two
  share one process, `qare boundary dns`, run as before from the flavour
  image as the runner's user with no capability. If it dies, both go: the
  record says the resolver and its name proxy died, the run is blocked,
  and a connection on 80 or 443 reaches nothing.
- **Where a connection was sent, without asking the kernel.** Node cannot
  read a redirected connection's original address (`SO_ORIGINAL_DST`), so
  the proxy listens on a pair of ports of its own for each address it lets
  through (on the tap's address, from 16000 to 32767), and the table's
  `proxied` map sends that address's ports 80 and 443 to them. The runner's
  side adds the address to `allowed` and its two entries to `proxied` in
  one transaction, so no address is ever let through without its ports. A
  connection on 80 or 443 the map did not send to the proxy is refused, and
  the proxy's ports answer only a connection the table sent there.
- **What of the command cell's gate it reuses.** The two readers a cell's
  shim uses (`tlsServerName` and `httpHost` in `cell-wire.ts`) and the allow
  list's own matcher. The gate itself answers a cell over a socket with
  requests of its own, and its decision is not this one: here a name must
  also have resolved, through the boundary's resolver, to the address the
  connection was sent to.
- **A connection that names no host** is refused, except one to an IPv4
  address `outbound.hosts` declares (answer 15). A Host header that names an
  address is let through only to that address, and only one a profile
  declares. A connection that ends, or waits out the 10 s the proxy gives
  it, having sent nothing is no request: it is counted as `silent` and
  carries nothing, so a check that a port answers does not refuse a run.
- **Only the first request or client hello is read.** What follows on the
  connection, a later request or anything inside the TLS it carries, goes on
  unread, as everything to a declared host does.
- **Declared addresses come through the resolver.** It lets each address a
  profile declares as itself through, with its proxy ports, before it
  answers anything, and a resolver that cannot, or that exits before it is
  ready, blocks the run at once.
- **The default is empty.** `execute-vm` defaults to empty, which is `off`
  in phase 5's release; only a caller who left it empty, on a GitHub-hosted
  runner, is warned, and an explicit `off` keeps running on the runner with
  no warning, after the flip too. The warning names the release after the
  running one as the one that makes `block` the default there, and says how
  to declare hosts in `outbound.hosts`; it names no host the run used
  (answer 16).
- **The proof** is `scripts/vm-run.sh` again, in CI's `vm-image` job and the
  release's `vm-check`. The examples that declare their hosts give the same
  verdict on the runner and in the VM, and reach their declared hosts
  through the proxy by name with nothing refused. A new example,
  `names-app`, runs in the VM alone: its suite reaches its declared target
  by name over TLS and HTTP and the declared bare address `1.1.1.1` over TLS
  with no server name, and asks the target's own address for `example.org`,
  which the same provider serves there, over TLS and HTTP, and for no name
  at all. Without the boundary those reach the provider; inside it the run
  is refused for exactly those four, by name.

What the flip changed (the release after 2026.12.49):

- **Where the choice is made.** A step of execute, "Choose where execute
  runs when execute-vm is not set", runs only when the input is empty. On a
  runner whose `RUNNER_ENVIRONMENT` is `github-hosted` it writes `block` to
  the job's environment, and `off` on any other, so every step after it,
  the prepare step's condition, the run and the teardown, reads the value
  the run has, as for an explicit one. An explicit `off` or `block` never
  reaches it. main_execute still runs on the runner (phase 6).
- **A notice, not a warning.** The warning is gone. A run left on the
  default on a GitHub-hosted runner says in its step summary that it runs
  in the VM under `block` by default, how to declare hosts in
  `outbound.hosts` (every package index and registry a build or a test
  installs from included), and how to opt out with `execute-vm: off`. As
  before, it names no host the run used. The evidence says which boundary
  the run had, as for an explicit value.
- **A hosted runner that cannot boot the VM** (arm64, macOS, Windows) is
  refused by name under the default, naming `execute-vm: off`, as under an
  explicit `block`.
- **A target given as a bare address** (`target.url` or `target.hosts`) is a
  declared address, by the owner's answer of 2026-12-09: a TLS connection
  to it with no server name, or an HTTP request with no `Host` header, goes
  on, as one to an address `outbound.hosts` declares does. An address only
  `client.hosts` or the mail source names is not a target's, and still
  needs a name on 80 and 443.
- **qare's own caller says `off`** in as many words: its unit-test check
  runs the build it hands over in a command cell, and both reach the guest
  in phase 6, which moves that caller to `block`.
- **The proof** is `scripts/vm-run.sh` again, in CI's `vm-image` job and the
  release's `vm-check`. Each job leaves `QARE_EXECUTE_VM` empty and runs the
  pipeline's own choosing step on `ubuntu-latest` under the condition the
  pipeline gives it; vm-run.sh takes what it chose, requires `block`, and
  runs a new example, `bare-target-app`, under it. Its target is `1.1.1.1`:
  the health check, a command check and its suite reach it with no server
  name and with no `Host` header, and its suite's TLS with no server name at
  the address its declared `example.com` resolved to and at `1.0.0.1` is
  refused, and the run with it, naming exactly those two.

**Phase 6: the rest of execute.** Done in #558, released in 2026.12.51,
and in the pull request that moved qare's own caller (#559); see
"What phase 6 changed from this plan" below. In the release's
[`vm-check`](https://github.com/ViviDynamics/qare/actions/runs/48364211832/job/148538387484)
(the published, attested guest and the published core and web images,
through the pipeline's own steps), main_execute's own step ran compose-app
in the VM with the build cache on and wrote the web service's layers back
through the cache disk (2,242,560 bytes from the guest), and a pull
request's run in the VM was handed them, passed and wrote none, in 47 s for
the two; the desktop example's prebuilt base and head builds were
installed, launched, driven and removed in a cell made by the guest's
daemon, a defect in the head build was named a regression, and a head
artefact that is not an archive blocked the run naming it, in 234 s for the
three runs. Every one of those runs recorded a whole boundary with nothing
refused
([PR CI](https://github.com/ViviDynamics/qare/actions/runs/48353153022/job/148478956403)).

- [x] main_execute runs in the VM, with the build cache in and out by disk.
- [x] Client artefacts and the build cache reach the guest; a client
  profile's cell works inside it.
- [x] qare's own caller runs `execute-vm: block`.
- [x] Docs: SPEC and pipeline.md ("What the runner needs", the input,
  "The stack's egress is contained").

What phase 6 changed from this plan:

- **main_execute copies execute's two steps.** It reads `execute-vm` and
  carries execute's "Choose where execute runs when execute-vm is not set"
  and "Prepare the VM boundary" word for word, the version taken from
  main_collect, so a caller who leaves the input unset gets `block` for the
  main lane on a GitHub-hosted runner too. Its run has one side (the base
  and the head are one commit) and the quarantine store as an input.
- **No builder on the runner under `block`.** The guest's daemon (Docker
  29, containerd's image store) reads and writes a local cache with its
  default driver, so the step that makes a `docker-container` builder makes
  none when the run executes in the VM.
- **The cache in, and out on a disk of its own.** The restored cache goes in
  on the inputs disk at its own path, for execute and main_execute alike.
  main_execute's guest writes the next one over a directory of its scratch
  disk and, after the evidence, to one more raw disk, as a tar stream with
  its header written last. A new `qare boundary cache` reads it on the
  runner with no network, by the evidence's rules under `cache/` (at most
  8 GiB and 200,000 entries), into the directory the save step saves. A
  cache that does not come back is named in the step summary and nothing is
  saved; it never changes how the run ends.
- **Client artefacts needed nothing new.** `qare-artefacts/` is in the
  workspace, so it already reached the guest on the inputs disk; what was
  missing was proof that the cell works there, which `client-provision.sh`
  under `block` now gives in CI and each release.
- **A #381 bug, found by the proof.** `build-cache-boot.sh` had moved the
  written cache into the restored directory instead of in its place, so its
  pull request run was never really handed one. With that fixed, the run on
  the runner was blocked: bake asks for the file system entitlement to read
  a cache outside the build context, as much as to write one, and only the
  writing build had it. Every build handed a cache now gets it. Inside the
  VM the read went through either way.
- **qare's own caller leaves `execute-vm` unset** rather than saying
  `block`, so qare's own pull requests run through the step that chooses
  for a caller who sets nothing, as most will. Its profile declares no
  `outbound.hosts`: its target's hosts are declared, and its command cells
  and suites reach no network.
- **The proof** is `scripts/vm-run.sh` again, in CI's `vm-image` job (which
  now also builds the web flavour) and the release's `vm-check`: it runs
  `scripts/build-cache-boot.sh` and `scripts/client-provision.sh` with
  `QARE_EXECUTE_VM=block`, from the guest it prepared, and each fails unless
  its runs say they ran in the VM with a whole boundary. The build output
  does not reach the evidence, so a cache hit as such is not shown. qare's
  own caller is proven by its pull request's QARE run: in
  [execute](https://github.com/ViviDynamics/qare/actions/runs/48375186836/job/148561763665),
  with `execute-vm` unset, the pipeline's own step chose `block`, the
  attested guest of 2026.12.51 booted with the web image handed in, and the
  run reached `en.wikipedia.org` through the name proxy by name, with a whole
  boundary record and nothing refused. #314's criteria were all unplannable
  for a pull request run, so no check ran in that VM. Its build reaches the
  guest as files in the workspace on the inputs disk, the route the
  release's `client-provision.sh` run proves for a client's artefacts and
  its cell.

## The owner's answers (2026-12-07)

The design's open questions were answered by the owner on #538, and the
ones phases 2 and 3 raised on #314:

1. **The default.** `block` is offered from phase 4, by address, and is the
   default on GitHub-hosted runners only after phase 5.
2. **A record-only mode.** Dropped. `block` only; the boundary still records
   what it refuses, as evidence.
3. **Images.** Pulled on the runner and handed in.
4. **An undeclared destination** refuses the whole run.
5. **The profile key** is `outbound.hosts`.
6. **Name checking before blocking.** As in 1: offered at phase 4, default
   after phase 5.
7. **Emulator profiles** (`flavour: android`, `requires.virtualisation`) are
   refused under `block`.
8. **Provenance.** Digest pinning plus build provenance attestations for
   `qare-vm`, which execute checks.
9. **Constitution rule 7.** Its exceptions apply only where there is no VM.
10. **The monitor.** Firecracker, under its jailer, with Cloud Hypervisor as
    the documented fallback.
11. **The GitHub CLI under `block`** (raised by phase 2, answered the same
    day): a runner requirement for as long as `block` checks the guest's
    attestation, accepted long term. qare builds no sigstore verifier of its
    own.
12. **A Dockerfile base pinned by digest inside the VM** (raised by phase 3,
    answered on 2026-12-07): BuildKit asks the registry for such a base even
    when the image is in the daemon, so it cannot build offline as it stands.
    Inside the VM, qare adds an override for each pinned base so the build
    reads it from the handed-in images: a build context of `oci-layout://`
    through compose's `additional_contexts`. Profile authors change nothing,
    and no registry joins the allow list.
13. **A VM boot differs from a runner boot here** (the same decision): the
    override in 12 is written only inside the VM, so a stack booted in the VM
    is booted from the compose files a runner boots plus that one override.
    It is the one place the two boots differ, and the docs say so.

## The owner's answers (2026-12-08)

Answered on #314 for phase 5:

14. **Ports other than 80 and 443** stay checked by address alone. The docs
    say so: a connection on another port reaches only an address a declared
    host resolved to, and its name is not checked.
15. **A TLS connection on 443 that sends no server name** is refused and
    named, except a connection to an IP address the repository declares in
    `outbound.hosts`, since a connection to a bare IP never sends a name. A
    plain HTTP request on 80 with no `Host` header is refused the same way.
16. **Rollout on GitHub-hosted runners: one warning release first.** Phase
    5's release keeps `execute-vm` at `off` by default and, on a hosted
    runner with the default, prints a warning naming the release that
    switches the default to `block` and how to declare hosts in
    `outbound.hosts`. The following release makes `block` the default on
    hosted runners. The warning does not list the hosts a repository used
    (there is no record-only mode).
