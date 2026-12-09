# ADR-0014: on a GitHub-hosted runner, execute runs pull request code in a VM, and the runner outside it is the boundary

Date: 2026-12-07
Status: accepted. The owner chose the direction on 2026-12-07 (issue #314,
option C: a small VM per execute job inside the GitHub-hosted runner) and
answered this record's open questions the same day, on #538; the answers
are under "Owner decisions" below. It is built in phases (the design
document); nothing of it runs in the pipeline until phase 2. It revises
[ADR-0005](./adr-0005-execute-docker-access.md) for GitHub-hosted runners;
ADR-0005 stays as written for runners where the VM is not used.

The design, the measurements and the phased plan are in
[docs/plans/2026-12-07-execute-in-a-vm.md](../plans/2026-12-07-execute-in-a-vm.md).

## Context

ADR-0005 hands the execute job the runner's own docker daemon, because a
profile that boots its application does it with `docker compose`, and the
compose file is the pull request's. Access to a daemon is root on the machine
the daemon runs on, so ADR-0005 drew the boundary at the machine: no secret
on it, and on a GitHub-hosted runner a machine that is deleted after the job.

Issue #314 asks for more than that: the execute job's outbound traffic held
to the hosts the profile declares, enforced from outside the job's
containers. The feasibility review on 2026-10-09 found that a runner-local
agent cannot do it. Pull request code is root on the runner through the
daemon, so it can rewrite the runner's firewall or stop the agent, and the
candidate agent filtered only docker's default bridge and allowed every
private address. The owner decided on 2026-10-10 to keep the full blocking
requirement, enforced outside the executor's control, and not to substitute a
best-effort recording milestone.

Being root on the runner reaches more than the network:

- **Any host.** The run's container shares the runner's network
  (`--network host`), and anything the daemon starts can too. Source,
  evidence and the run's artifacts can be sent anywhere.
- **The cloud's own endpoints.** A hosted runner is a cloud VM. Its instance
  metadata service (`169.254.169.254`) and the platform's host agent address
  (`168.63.129.16`) answer from the runner. What they hand out is GitHub's
  concern, but nothing in a QA run needs them.
- **The runner process.** The Actions runner on the same machine holds the
  job's own `GITHUB_TOKEN` (for execute, `contents: read` on this repository)
  and the Actions runtime credentials that later steps of the job use to
  upload artifacts and restore caches. Root can read another process's
  memory and environment. ADR-0005's "no secret is on it" is true of what the
  workflow declares; these credentials come with every job.
- **The rest of the job.** After `qare run` the same machine runs the steps
  that redact the evidence, upload it, and upload the profile judge reads.
  Root can replace what those steps run or upload an artifact under a name
  the pipeline later downloads.

None of this is reachable without the daemon or another root escalation, and
the daemon is what booting a compose stack needs. Keeping the daemon and
taking away the machine means giving the run a machine of its own.

GitHub's standard Linux runners expose KVM (`/dev/kvm`), which qare's android
release guard already relies on, so a job can boot a virtual machine of its
own with hardware virtualisation. Throwaway measurements on `ubuntu-latest`
(in the design document) booted Firecracker, Cloud Hypervisor and QEMU
there, each to a docker daemon in under four seconds.

## Decision

On a GitHub-hosted Linux runner, the execute and main_execute jobs run
`qare run` inside a **small virtual machine** the job boots with KVM, when
the pipeline input `execute-vm` asks for it (see "Consequences" for the
default).

**Inside the VM:** a Linux kernel and a minimal guest built and published by
qare's release, a docker daemon of the VM's own, the flavour image the run
executes in, the checkout and the base worktree at the paths they have on
the runner, the plan, and the run's other inputs. The run is started inside
the VM exactly as ADR-0005 starts it on the runner today: the guest's docker
client, compose and buildx plugins, the guest daemon's socket, and the
guest's network. Pull request code can be root inside the VM, through that
daemon or otherwise. It is root nowhere else.

**On the runner, outside the VM:** everything that holds a credential or
enforces a rule.

- The virtual machine monitor, run under its jailer: a user of its own with
  no `sudo`, a chroot holding only the VM's disks, a seccomp filter, and
  cgroup limits. Not the runner's user, which on a hosted runner has
  passwordless `sudo`.
- The VM's one network interface, a tap device, and the runner's firewall
  rules for it (`nftables`). From the tap, DNS reaches only the resolver,
  and a connection reaches only an address the resolver handed out for an
  allowed name in this run. Everything else is dropped: other addresses,
  literal addresses no allowed name resolved to, the runner's own addresses
  and services, link-local and metadata addresses, private ranges, all of
  IPv6, and every UDP flow but DNS.
- The **resolver**: it answers allowed names by asking the runner's own
  resolver, adds the addresses it hands out to the firewall's allowed set
  before it answers, never adds a private, loopback, link-local or metadata
  address whatever a name resolves to, and answers every other name with no
  such host. Nothing it refuses is forwarded, so a lookup cannot carry data
  out.
- The **record**: every name looked up and every connection attempted from
  the VM, allowed or not, by name or by literal address, counted by the
  firewall and the resolver on the runner. The VM cannot write to it.
- The **allow list**, derived from the profile before the VM boots by qare's
  own code, run in the qare image with no network and no docker socket. Its
  sources are the hosts the profile already names for reaching the world
  (the target and `target.hosts`, `client.hosts`) and one new key for hosts
  a build or a suite fetches from. A stub's declared hosts are never on it:
  the stack's resolver answers them inside the VM, and the real vendor is
  never reached, not even by a suite.
- Every step that uses the runner's credentials: the checkout, the artifact
  downloads, the cache restore, the evidence upload. They run before the VM
  boots or after it has stopped.

**Data in and out goes by block device only.** The inputs arrive on disks
the runner makes; evidence leaves on an output disk the guest writes a tar
stream to, which the runner reads after the VM has stopped, with qare's own
extractor, in the qare image, with no network and no socket: regular files
and directories only, under a size and count bound, nothing outside the
evidence directory. No shared filesystem, no vsock service and no port
forward joins the VM to the runner.

**The run's verdict can only be lowered by the record.** qare's code on the
runner reads the record after the VM stops and writes it into the evidence
(`boundary.json`) beside what the guest wrote. With `execute-vm: block`, an
undeclared name or address the VM tried refuses the run, naming each one, as
a missing stub or an undeclared target host does today. A record the runner
cannot read leaves the run `blocked`. Nothing in the record raises a
verdict (rule 3).

**Fail closed.** A run that asks for the VM is never run without it. A
runner with no usable `/dev/kvm` ends the run `refused`, naming the
requirement, before anything is provisioned. A VM that does not boot, does
not finish in its budget, or exits without an evidence stream ends the run
`blocked`, with the guest's console log in the evidence. Neither falls back
to running on the runner.

**qare's existing containment stays, inside the VM.** The stack's internal
networks, resolver and relay (#382), the command cell (#224) and the client
cell (ADR-0006) keep doing what they do: they hold each check to its
declared hosts and write each check's `outbound.json`. The VM adds one
run-wide layer around everything they do not cover: suites, uncontained
command checks (ADR-0008), image builds, a stack booted uncontained, a
profile's own `egress: uncontained`, and anything pull request code does as
root in the guest. Those reach the allow list and nothing else, and the
record says what they tried.

## Threat model

What pull request code can and cannot reach from inside the VM, assuming it
holds root in the guest.

| Target | Reachable? | Why |
| --- | --- | --- |
| The guest kernel, the guest daemon, everything in the VM | Yes | By design. The guest kernel loads no modules and exposes no `/dev/mem`, which narrows a guest kernel exploit; a guest kernel exploit is still inside the VM |
| The runner's firewall rules | No | They live in the runner's network namespace. The guest has no interface into it, only a tap whose traffic the rules filter |
| The resolver | Only as a DNS server on the gateway address | Its attack surface is its DNS parser. A crash refuses every name and leaves the record unreadable, so the run is `blocked` |
| The virtual machine monitor | Only through the devices it emulates (block, network, serial, keyboard controller for reset) | This is the boundary. An escape lands in a jailed process: its own user, no `sudo`, a chroot of the VM's disks, a seccomp filter, no docker socket, no runner credentials |
| The runner's `GITHUB_TOKEN`, the Actions runtime token, the artifact and cache services | No | They are in the runner process's memory and in the environment of the steps outside the VM. The guest shares no memory, process, filesystem or environment with the runner |
| The Actions cache | No | Restored on the runner and handed in read-only. A pull request's run saves none, as today |
| The runner's docker socket and daemon | No | Not mounted, not reachable over the network. The guest has a daemon of its own |
| Instance metadata (`169.254.169.254`), the platform agent (`168.63.129.16`), the runner's own services | No | Dropped by the firewall before the allowed set is consulted, and never added to it whatever a name resolves to. Measured: with plain NAT and no rules, both answered HTTP 200 from a guest on `ubuntu-latest`, so the rules are what stops them |
| Hosts on the allow list | Yes | The list limits where, not what. A declared host that accepts uploads from anyone (a public registry, a package index, a code host) can carry data out. The design keeps registries off the list by pulling images on the runner |
| Any other host, by name or literal address, IPv4 or IPv6, TCP or UDP | No | Dropped and recorded |
| Other jobs, other runs | No | Each job is on a runner of its own, as before |

What the VM does not change:

- **Evidence integrity inside the VM.** qare's harness runs in the guest
  beside the pull request's code, so a pull request written to forge its own
  `result.json` still could, as ADR-0005 says. What is new is evidence the
  guest cannot touch: the record, written on the runner. And the upload of
  the evidence, its redaction and the artifacts judge reads are no longer on
  a machine the pull request controlled.
- **What travels to a declared host.** The firewall decides by address, and
  on ports 80 and 443 the name proxy (phase 5 of the design) by the name a
  connection's first request or client hello asks for; other ports stay by
  address alone. The bytes are the guest's own, TLS included, and are never
  opened.
- **Covert channels and denial of service.** Timing, resource exhaustion
  inside the VM, and a guest that keeps the job busy until its timeout are
  out of scope. The VM's size and the job's timeout bound them.

## Options

| Option | What it gives | Why not |
| --- | --- | --- |
| A. A runner-local agent (an egress firewall action on the runner) | Little to build | Enforced on the machine pull request code is root on, through the daemon (feasibility review, 2026-10-09). The owner ruled out best effort on 2026-10-10 |
| B. A boundary outside GitHub's runner: execute on paid infrastructure in a cloud network with its own firewall | Enforcement truly outside the job | A cloud account, a bill and operations for every caller, firewall rules by address with name filtering at extra cost, and a public repository keeps its runs on GitHub-hosted runners. qare must run on `ubuntu-latest` for any caller |
| C. A VM per execute job inside the hosted runner | Enforcement on the runner, outside the VM; no account, no extra bill; the daemon grant stays and is confined to the VM | Boot time, an image to build and publish, and a guest that cannot run an emulator. This is the decision |
| D. The status quo (ADR-0005) | Nothing to build; honest about the boundary | Does not meet #314 |

The VM technology, all open source and pinned by version and digest:

| Technology | License | Why or why not |
| --- | --- | --- |
| Firecracker | Apache-2.0 | **Chosen.** Built to run untrusted code from many tenants side by side. A small device model (virtio block, net and vsock, serial, a reset controller), written in Rust, with a jailer and a seccomp filter per thread. Static release binaries with published checksums. Boots a purpose-built kernel straight to init. It has no shared filesystem, which suits a design that moves data by block device anyway |
| Cloud Hypervisor | Apache-2.0 and BSD-3-Clause | The fallback. Also Rust and also small, with more devices (PCI, virtio-fs, hotplug, firmware boot), so more surface than this design needs. Boots a stock distribution kernel more easily |
| QEMU (`microvm` machine) | GPL-2.0 | Installable from the runner's own package archive and boots any kernel, but a far larger C code base sits behind even the minimal machine type, and its install costs time on every job |
| Kata Containers | Apache-2.0 | Puts each container in a VM, but the docker daemon stays on the runner, so a compose file that mounts the runner's root or asks for privilege is still served by the runner's daemon. It moves containers, not the daemon grant |
| gVisor, Sysbox | Apache-2.0 | Not virtual machines: the runner's kernel is shared. Running dockerd, buildkit and compose inside them is partial or experimental |
| Docker-in-docker | Apache-2.0 | Needs a privileged container, which is root on the runner again (ADR-0005) |

## Consequences

- **A new pipeline input, `execute-vm`,** with two values. `block` runs
  execute in the VM and enforces the allow list; `off` keeps ADR-0005 as
  written, and the evidence says the run had no VM boundary. `block` is
  offered from phase 4, enforcing by address; phase 5 checks names on ports
  80 and 443, and its release keeps `off` the default and warns on
  GitHub-hosted runners; the release after it makes `block` the default
  there (decided 2026-12-08).
  There is no record-only value: the boundary records what it refuses, as
  evidence, under `block`.
- **A new published image, `qare-vm`,** holding the guest kernel, the guest
  root filesystem and the monitor and jailer binaries, versioned with the
  release and pulled by digest like the rest of the family. The release
  boots it on a hosted runner before it publishes, and attests its build
  provenance; execute verifies the attestation before it boots the image.
- **A new profile key, `outbound.hosts`,** for hosts a build or a suite
  fetches from. A Dockerfile whose `RUN` fetches packages from a host
  the profile does not name is refused under `block`, naming the host.
- **Boot time.** Every execute job pays to boot the VM and load the run's
  images into the guest's daemon. Measured on `ubuntu-latest` with a stock
  kernel, Firecracker reached a docker daemon that answers in 2.7 to 3.5 s,
  and the whole cost on top of today's job is about 15 to 20 s for the core
  flavour and 40 to 50 s for the web flavour, most of it loading the image.
  Computation in the guest measured no slower than on the runner.
- **No emulator.** The guest exposes no virtualisation to its own processes,
  so the android flavour and a profile with `requires.virtualisation: true`
  cannot run under `block`. Such a run is refused, naming `execute-vm: off`
  as the caller's choice.
- **Linux on x86_64 only, first.** A runner without KVM (macOS, Windows, a
  runner type that does not expose it) cannot take `block`, and is refused.
- **CONSTITUTION.md rule 7.** Under `block`, suites and uncontained command
  checks no longer reach whatever the runner can: they reach the allow list.
  The owner decided that the exceptions rule 7 lists hold only where the run
  has no VM boundary. The rule's text says so when `block` first ships
  (phase 4), so the constitution never describes a boundary that does not
  run yet.
- **ADR-0005** stays the record for `execute-vm: off` and for self-hosted
  runners; its status line names this record.
- **ADR-0008** is unchanged: a profile with no contained command still runs
  its command checks with the step's network. Under `block` that network is
  the VM's.

## Owner decisions (2026-12-07)

The owner answered the open questions of the design on #538:

1. `execute-vm` is offered with `block` from phase 4, enforcing by address,
   and defaults to `block` on GitHub-hosted runners only after phase 5.
2. No record-only mode. `block` only; the boundary still records what it
   refuses, as evidence.
3. Firecracker, under its jailer, with Cloud Hypervisor as the documented
   fallback.
4. The images a run needs are pulled on the runner and handed in; an
   undeclared destination refuses the whole run; the new profile key is
   `outbound.hosts`; android and `requires.virtualisation` profiles are
   refused under `block`; `qare-vm` is pinned by digest and carries build
   provenance attestations that execute checks; CONSTITUTION.md rule 7's
   exceptions apply only where there is no VM.
5. A Dockerfile base pinned by digest is read, inside the VM, from the
   images the runner handed in, through a build context qare's compose boot
   adds there (`oci-layout://`), so no registry joins the allow list and a
   profile author changes nothing. It is the one way a boot in the VM
   differs from a boot on a runner (answered on #314 for phase 4).

## Owner decisions (2026-12-08)

Answered on #314 for phase 5:

1. Ports other than 80 and 443 stay checked by address alone, and the docs
   say so: a connection on another port reaches only an address a declared
   host resolved to, and its name is not checked.
2. A TLS connection on 443 that sends no server name is refused and named,
   except one to an IP address the repository declares in `outbound.hosts`,
   since a connection to a bare address never sends a name. A plain HTTP
   request on 80 with no `Host` header is refused the same way.
3. One warning release first: the phase 5 release keeps `execute-vm` off by
   default and, on a GitHub-hosted runner left at the default, warns which
   release makes `block` the default and how to declare hosts in
   `outbound.hosts`, without listing the hosts the repository used. The
   release after it makes `block` the default on hosted runners.

## Owner decisions (2026-12-09)

Answered on #314 for phase 5's flip:

1. The flip is the next merge to main after the warning releases, and
   nothing merges before it, so the warning's "the next qare release after
   <running version>" stays true.
2. A target given as a bare address (`target.url`, `target.hosts`) counts as
   a declared address: a TLS connection to it that sends no server name, or
   an HTTP request with no `Host` header, goes on without the address also
   being listed in `outbound.hosts`.

## Out of scope

- Self-hosted runners. A self-hosted runner with KVM may run `block` the same
  way, but ADR-0005's conditions for runners that outlive the job (a pool of
  their own, or one job per runner) stay, and this record adds none.
- The plan job's base exploration (ADR-0011). It boots the base revision,
  not the pull request's code, beside a model key that is written only after
  the boot.
- Collect, plan, judge and the publishing jobs. They run no pull request
  code.
- Per-check attribution of the record. The record is run-wide; per-check
  records remain the cells' `outbound.json`.
- Content filtering of traffic to declared hosts, and TLS interception.
- arm64 runners, macOS and Windows.

## References

- Issue #314, its feasibility comment (2026-10-09), PR #538, and the owner decisions of
  2026-10-10, 2026-12-07 and 2026-12-08.
- [ADR-0005](./adr-0005-execute-docker-access.md), [ADR-0006](./adr-0006-client-egress-cell.md),
  [ADR-0008](./adr-0008-command-checks-without-a-cell.md).
- [docs/pipeline.md](../pipeline.md), "The stack's egress is contained".
- CONSTITUTION.md, rules 3, 4, 6 and 7.
