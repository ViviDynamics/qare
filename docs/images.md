# The image extension contract

QARE's images are layered. A project that needs something unusual starts from
the base and adds only that, and a derived image keeps working across QARE
releases as long as it relies on this contract and nothing else. The contract
has three parts: stable paths, a stable entry point and user, and tags a
derived image can pin against.

Every image in the family publishes this contract. A release that breaks it is
a release that breaks derived images, so the release workflow builds the
worked example on every release and runs it.

## Stable paths

| Path | What it holds | Who writes it |
| --- | --- | --- |
| `/opt/qare` | QARE's home. Everything the base ships lives below it. | the base |
| `/opt/qare/bin` | Executables, including the entry point. | the base |
| `/opt/qare/config` | Configuration the image ships, such as profile defaults. | the base |
| `/opt/qare/cache` | Scratch and cache space. Writable at run time. | the image user |
| `/opt/qare/drivers` | One directory per driver family, added by derived images. | derived images |
| `/opt/qare/tools` | Host tools QARE did not ship, added by derived images. | derived images |
| `/work` | Default working directory for a run. | the image user |

A derived image may add files under `/opt/qare/drivers` and
`/opt/qare/tools`. It must not rewrite, shadow or delete anything the base
ships. The base is built once and derived images add to it, which is what
keeps nothing installed twice.

## Entry point and user

The entry point is `qare` at `/opt/qare/bin/qare`, and `/opt/qare/bin` is on
`PATH`. A derived image may wrap it, but must leave it named `qare` and must
`exec` the original, so the base's signal handling and exit codes survive.

Images run as a non-root user named `qare`, uid and gid 1000. A derived image
ends `USER qare`, and anything it copies in must be readable and executable by
that user. `/opt/qare/cache` and `/work` are the writable paths.

## Tags

The base images are published to the GitHub container registry under
`ghcr.io/vividynamics/qare-core`:

| Tag | Meaning |
| --- | --- |
| `2026.9.0` | One named release. Resolve its digest to pin its bytes. |
| `2026.9` | The newest release on a line. Follows the line. |
| `latest` | The newest release. Convenient, never pinned. |

A derived image that must not move uses `image@sha256:<digest>`. The shipped
flavour recipes default to a verified published core digest. Release builds
override that default with the digest returned by their own core build, so
all flavours inherit the core that this release actually produced. Explicit
local build arguments remain available for CI's local core image.

The core recipe pins both Python stages by digest and verifies the nare
wheel's SHA-256 before pip installs it. Its builder reads the hashed
`packageManager` declaration through Corepack. These checks verify the named
inputs; apt packages and pip's transitive dependencies are not fully locked.
Updating nare requires updating both its release URL and wheel hash.

## The shipped family

QARE ships four images of its own (#88 the base and the web flavour, #89 the
android and desktop-linux flavours), all built from this repository's
`images/` recipes and published by the release workflow for amd64 and arm64,
except where a driver's hardware says otherwise:

| Image | What it adds to the base |
| --- | --- |
| `ghcr.io/vividynamics/qare-core` | The smallest thing that runs QARE at all: the CLI, the ledger, the judge, command and mail checks, the exploration tool servers, and a pinned nare. No client driver. |
| `ghcr.io/vividynamics/qare-web` | Built `FROM core`: the browser engine, its browsers, a virtual display for headed runs, and GTK 3, which an Electron build needs beside the browser's libraries (#72). The Electron driver runs here and starts the display itself. |
| `ghcr.io/vividynamics/qare-android` | Built `FROM core` (amd64 only: the emulator's system image is an x86_64 build): the android sdk, an emulator, an avd, and the preboot check that names what the host must provide before anything boots. |
| `ghcr.io/vividynamics/qare-desktop-linux` | Built `FROM core`: a virtual display, the accessibility bus, and the at-spi tree bridge as a separate process. |

The core image holds a size budget (`images/core/size-budget`), and the CI
workflow fails when a change grows the image past it: the budget is what keeps
the base the smallest thing that runs QARE, not a number that drifts. Every
image pins the versions it ships and stamps them at
`/opt/qare/config/IMAGE.json`, and a derived flavour stamps its driver
versions beside its drivers at `/opt/qare/drivers/<flavour>/DRIVER.json`. A
run inside the image reads both into its evidence, so a run names the image
digest, the flavour and the versions that produced it rather than asking the
registry. The pipeline gives nested cells the same immutable image through
`QARE_IMAGE_REF`; `QARE_IMAGE_TAG` carries the release tag for evidence alone.
Local callers may keep using `QARE_IMAGE_REF` without a separate tag.

CI builds the family and runs `images/check-derived.sh` to compare the
files each flavour inherits from core. The same launcher can ship with
different versions of nare. In each built image the check also reads pip's
record of the installed wheel, compares its SHA-256 with the core recipe,
and checks the imported package. The CLI must report that same version
and machine contract 4 in every image.

The android flavour adds a second guard to the release: its preboot check
runs from the published image on a hosted runner that has hardware
virtualisation and must pass, and the same image must refuse before booting
on a host that has none, naming the requirement it misses. A release that
cannot run the family's checks is refused rather than shipped.

## The guest image, `qare-vm`

`ghcr.io/vividynamics/qare-vm` is not a container to run (#539,
[ADR-0014](decisions/adr-0014-execute-in-a-vm-on-hosted-runners.md)). It is
an image built `FROM scratch` that carries the files the execute job will
boot inside a GitHub-hosted runner, so that it is tagged, resolved to a
digest and pulled like the rest of the family:

| File | What it is |
| --- | --- |
| `vmlinux` | The guest kernel, built by the release from a pinned upstream longterm tarball (its SHA-256 committed in `images/vm/Dockerfile`), from `x86_64_defconfig` with `kvm_guest.config` and `images/vm/kernel.fragment` merged in. It loads no modules, has no initramfs and no `/dev/mem`, and offers no virtualisation to the guest. The build fails if any line of the fragment did not take (`images/vm/check-kconfig.sh`) |
| `kernel.config` | The configuration it was built with |
| `rootfs.img` | The guest root filesystem, read-only ext4: Debian slim pinned by digest, iptables and iproute2 from Debian's archive at that digest, docker's static engine and the compose and buildx plugins, each pinned by version and SHA-256, and `qare-agent`, the guest's PID 1 |
| `firecracker`, `jailer` | The monitor and its jailer, from one pinned Firecracker release, the tarball and both binaries checked against committed SHA-256s |
| `qare-vm-run` | The runner's side of a run inside the guest (#314; `images/vm/run.sh`): boots it for one run and collects its evidence. The pipeline runs this copy, after checking it against `VM.json`, so the runner runs only what the release attested |
| `VM.json` | Every version above and the SHA-256 of every file, read by whatever boots the image |

It is published for amd64 only, under the version tag only: there is no
`latest` or month line for it, because nothing should boot a guest other
than the one its release names. Every release builds it, boots it on a
hosted runner before it pushes it, attests its build provenance, and then
boots the published image by digest after verifying the attestation
(`gh attestation verify oci://ghcr.io/vividynamics/qare-vm@<digest> --repo
ViviDynamics/qare`). A release whose guest does not verify and boot is not
released. CI builds and boots it on every pull request, and
`images/vm/size-budget` bounds its size.

`images/vm/boot.sh <qare-vm image> <qare image> [version]` is that boot:
the files held to `VM.json`, Firecracker started by its jailer as a user of
its own with no network interface, the qare image loaded into the guest's
docker from a disk, and `qare --version` run in it. The guest reports that
it has no `/dev/kvm`, no module loading, no `/dev/mem`, no network
interface and a read-only root, and the boot fails if it says otherwise.

The pipeline boots it under `execute-vm: block` (#314, phases 2 to 6),
which a caller sets, and which is the default on a GitHub-hosted runner when
the input is left empty. The execute job, and main_execute from phase 6,
before anything of the guest runs:

1. refuses the run by name, writing a refused result and provisioning
   nothing, when the runner is not Linux on x86_64 or has no `/dev/kvm`, or
   the flavour is android, whose emulator the guest cannot run (a profile
   that requires virtualisation or an attached device is refused the same
   way, from its allow list);
2. resolves `qare-vm:<version>` (the release of the flavour image) to its
   digest, reads the provenance attestation the release attached to it in
   the registry, with the registry's anonymous pull token, and verifies it
   with the runner's `gh attestation verify --bundle` against this
   repository's release workflow. No token is involved, so the job still
   holds nothing. A guest with no attestation, or one that does not verify,
   blocks the run;
3. pulls it by that digest and holds every file to `VM.json`.

Then the run step lists the images the guest needs beside the flavour image,
with `qare boundary images` in the flavour image with no network and no
docker socket: a command boot's image (`app.boot.image`); for a compose
boot, the `image:` of every service the compose file starts and the images
every build pulls (each Dockerfile's `FROM`, with the defaults of its build
arguments and the values compose passes, `COPY --from`, `RUN --mount
from=`, and the frontend a `syntax` directive names), read on the head and
on the base side, with compose resolving the file itself through the
runner's compose plugin; and `base.image` for the base commit. What cannot
be known before a build runs (a build argument with no default, a remote
build context) is named, not guessed.

`qare-vm-run` pulls each of them on the runner, whatever the runner already
holds, so what goes in is what the registry serves, and records the digest
each pull resolved. A required image that will not pull blocks the run,
naming it and what needs it; `base.image` is the one the run can do
without, and is left out (the base side then builds from the base tree, as
it does on a runner whose pull fails). Then it makes the guest's disks: the
flavour image and those images, saved as one stream; the checkout, the base worktree and the quarantine
store at their own absolute paths, with the run's `docker run` line beside
them; an empty scratch disk for the guest's docker; and an output disk. The
guest binds the inputs at the runner's paths, loads the images and starts the
run with the same `docker run` line the run step uses on the runner, with its
own docker handed to the run. It has no network interface. It writes the
evidence directory to the output disk as one tar stream, after a header
written last, and powers off.

The runner reads the output disk after the VM has stopped, read-only, with
`qare boundary collect` in the flavour image with no network and no docker
socket: regular files and directories only, no links, devices or absolute
paths, nothing outside `evidence/`, no path twice, and a bound on bytes and
entries. A stream that breaks a rule is refused whole, naming the rule, and
the run is blocked. The runner writes its own `evidence/boundary.json` (a
guest's copy is dropped), with every image it handed in by digest and what
could not be known before a build ran, and records the boundary in
`result.json` under `environment.boundary`. A guest that does not report ready within its
budget, does not finish, or hands back no evidence leaves the run blocked,
with its console in the evidence as `vm-console.log`. Nothing is ever run on
the runner instead.

The build cache (phase 6): with `--cache-out <dir>`, which main_execute
passes when `build-cache` is on, `qare-vm-run` stages that directory empty
on the inputs disk and attaches one more disk, raw. The agent binds a
directory of its scratch disk over it before docker starts, so the run's
builds export their layers there, and after the evidence writes `cache/` to
that disk as one tar stream, its header written last, as the evidence's.
The runner reads it with `qare boundary cache` in the flavour image, with no
network and no docker socket, by the evidence's rules (nothing outside
`cache/`, at most 8 GiB and 200,000 entries), into `<dir>`. A cache that
cannot be written, does not fit or breaks a rule is named in the step
summary, and the run ends as it would have. The cache a run reads is
handed in as one more input, at its own path.

Inside the guest the run is told its images were handed in
(`QARE_IMAGES_HANDED_IN=1`), so the base side reads `base.image` from the
guest's daemon instead of asking a registry it cannot reach. An image pinned
by digest is handed in at that digest and runs from it as a service's
`image:`. A Dockerfile base pinned by digest (`FROM`, `COPY --from`, `RUN
--mount from=`) builds too (phase 4): BuildKit asks a base's registry
whenever it is pinned by digest, even with the image in the daemon, so
`qare-vm-run` also lays the images pinned by digest out as an OCI layout on
the inputs disk (`/opt/qare-vm-images`, `QARE_IMAGES_LAYOUT`), and the
compose boot inside the guest adds a build context of `oci-layout://` for
each such base, named as the build names it. That override is the one way a
boot inside the VM differs from a boot on a runner; a profile says nothing
for it, and no registry joins the allow list.

The guest's network (phase 4): with the allow list `qare boundary policy`
derived (`--policy`), `qare-vm-run` makes a tap owned by the jailer's user,
an nftables table (`inet qare_vm`) and the resolver (`qare boundary dns`,
from the flavour image, on the runner's network as the runner's user), and
attaches the tap as the guest's `eth0`, which the agent configures from
`qare.net` on the kernel command line, IPv6 off, before docker starts. The
resolver's process also holds the name proxy (phase 5): for each address it
lets through, the proxy listens on two ports of the tap's address (from
16000 to 32767), and the table sends the guest's TCP connections to that
address on 80 and 443 there, through a map (`proxied`) the runner fills in
the same transaction that lets the address through. After
the VM stops it stops the resolver, which writes its record, reads the
table's sets, takes all of it down, and hands both records to `qare
boundary collect` (docs/pipeline.md, "The VM boundary"). Without a policy
the guest has no network interface, as in phases 2 and 3.

CI's `vm-image` job runs qare's booted examples through the pipeline's own
execute steps on the runner and inside a guest built from the tree, and
holds the two to the same verdict, outcomes and egress record
(`scripts/vm-run.sh`): `command-app` (a start command), `compose-app` (a
build, and a suite that runs `docker compose exec` in the booted service),
`pinned-app` (a build, pinned addresses, a seed through `docker compose
exec`, a stub) and `egress-app` (refused for its undeclared vendor by the
stack's own record, on both sides; its database image is pinned by digest
and handed in at that digest). `internet-build-app` runs in the guest
alone: its `RUN` step fetches from the internet, and the run is blocked
naming the build. It
also withholds `/dev/kvm` and starves the guest's ready budget, and holds
each to its refusal or block. The release's `vm-check` does the same with
the published guest, through the pipeline's own prepare step.

## Building a flavour

A flavour declares its base through one argument, so the same recipe builds
against any contract-conformant image:

```sh
docker build -f images/web/Dockerfile \
  --build-arg QARE_IMAGE=ghcr.io/vividynamics/qare-core@sha256:dde359505efbdc6336f776f068b5805c7164fd593083c4850ed1f5f83dfc67ef .
```

The base argument is the whole inheritance. A flavour recipe installs only
its own driver family under `/opt/qare/drivers`, names its driver versions in
`DRIVER.json`, sets its flavour name in the environment, and ends `USER qare`.
Everything else — paths, entry point, user, tags — is the contract above.

## The worked example

`examples/derived-image` is a derived image that adds a custom driver and a
host tool:

```sh
docker build -t scale-driver examples/derived-image
docker run --rm scale-driver /opt/qare/bin/qare --version
```

The example registers a device rig as a driver under
`/opt/qare/drivers/scale-driver`, and a small measurement tool at
`/opt/qare/tools/measure`. Both are ordinary executables, readable and
runnable by the `qare` user. A profile that wants them names their paths; how
a profile registers tools is the host-tools documentation's subject, not this
contract's.

## The release guard

Every release builds the worked example and runs a smoke check inside the
container: the entry point answers, the driver runs, and the tool runs, all as
the `qare` user with uid and gid 1000. The release publishes only after the
guard passes, so a release that breaks the contract is refused rather than
shipped.

Every release publishes the shipped family first, then builds the worked
example against the published core for that release and runs the smoke check
inside it. The contract-conformant fixture stamped with the release version
is the fallback for a release whose published base is not reachable, so the
check stays about the example and the contract rather than the base.

The shared core runtime pins nare **2026.12.24**, machine contract 4. All derived
flavours and the pipeline planner/judge inherit that installation. Host callers
can install the same wheel from the [nare release](https://github.com/ViviDynamics/nare/releases/tag/2026.12.24)
in a separate Python 3.12+ environment.

This pin includes nare's retry for HTTP 524, an origin timeout. The
compatibility test sends a 524 and then a valid reply through the installed
subprocess. It checks the retry event and the answer, and verifies that
HTTP 401 and 403 still stop at the first attempt.

The upgrade to nare 2026.11.104 moved the subprocess contract from 2 to 3
(#366). Contract 3 changes only nare's redaction rule set: its
`credential-assignment` rule now redacts values that look like secrets and
leaves code such as `authorId: number` alone. qare redacts the evidence it
publishes with its own rules (`packages/core/src/redact.ts`), which keep the
broader rule. Since contract 2, nare corrects up to two replies cut off at the
output cap on the command line. qare passes `--max-cutoffs 0`, so a cut-off
turn still ends the run as before: the planner recovers it itself (#358), and
the verifier reports it with the batch size that avoids it. Contract 2 blocks
only on a successful turn of `ask` calls with no other tools. qare offers only
`read` or no built-in tools and still fails closed on a blocked result. qare
starts fresh sessions, so nare's refusal to resume older sessions does not
affect these runs. qare passes its system prompt explicitly, including an
empty prompt, to avoid inheriting nare's coding-agent default.

nare 2026.11.105 to 2026.11.107 keep contract 3. They add typed caller-tool
outcomes, combine answer diagnostics with schema corrections, and add the
`json_object` and `tool_call` answer encodings for the openai provider. All of
it is additive: qare passes none of the new options, so its argv and the
typed result it reads are unchanged.

nare 2026.11.108 to 2026.11.121 keep contract 3 too. Most of what they add is
for a person running nare directly: an installer, `nare auth`, `nare mcp` and
`.mcp.json`, sessions a person can continue, and entry points spelled like
Claude Code's and Codex's. qare runs `nare run`, which loads only the
`--mcp-config` file qare writes (never a user's or a project's `.mcp.json`) and
reads `AGENTS.md` or `CLAUDE.md` only when asked with
`--project-instructions`, which qare never passes. Two additions reach a
caller: `--add-root` for file tools over more than one directory, which qare
does not pass, and a terminal result that names a provider failure's kind and
HTTP status, which qare's result reader ignores as it does any field it does
not use. The verifier's `--image-input` (`nare-image-input`, #439) has been in
nare since 2026.10, and the compatibility check below asserts the shipped
nare still offers it.

nare 2026.11.122 to 2026.11.135 move the contract from 3 to 4
(ViviDynamics/nare#368). Contract 4 changes only what `--allowed-tools`
(`--allowedTools`) does: it now pre-approves the named tools instead of
narrowing the tool set, which `--tools` still does. qare narrows with `--tools`
and never passes `--allowed-tools`, so only the contract number it asks for
changes. Two other changes reach `nare run` and leave qare's runs as they were.
Each root is pinned for the run, and a root replaced underneath it ends the run
with the new `stop_reason` `root_replaced`, which qare reads as an error like
any stop reason it does not name. `--check-command` refuses a check file inside
a root when the run allows write, edit or bash, and qare passes no check
command. The bounded wait on piped stdin and the `.mcp.json` credential rules
apply only to nare's person-facing forms; `nare run` still reads the prompt
from `--prompt-file` and loads only the `--mcp-config` file qare writes.

qare hands nare its prompt with `--prompt-file`, never as an argument (#401).
One argument is capped at 128 KiB on Linux, and a pull request's diff often
passes that. The file sits in a directory private to the run (0700, the file
itself 0600) and is removed with it however the run ends.

No argument size bounds a prompt now; the model's context window bounds it
(`NARE_CONTEXT_WINDOW`, `nare-context-window` in the pipeline, #391).

With nare 2026.12.15, an explicit window covers the input and the requested
reply together. The compatibility check tries the same prompt with two
reply budgets. Only the smaller one fits, so nare stops the other turn
with `context` before calling the model (#571).

nare 2026.12.16 keeps contract 4. Its new limits on repeated tool calls and
separate correction budgets are opt-in. qare keeps its existing tool and
correction settings.

nare 2026.12.17 added optional adaptive reasoning effort and model escalation.
qare leaves both off. The compatibility check captures the initial request
and a schema correction at a local endpoint. Both use the configured model
and omit `reasoning_effort`.

When the context window is unset, nare 2026.12.18 retries a transient
model lookup failure once. The compatibility check returns HTTP 503 on
the first lookup and a larger window on the second. The full prompt then
reaches the model once. Without a usable window, the same prompt exceeds
the 32,000-token fallback and stops before any chat request.

Versions 2026.12.19 through 2026.12.23 keep contract 4. Since 2026.12.21, a
model that makes several tool calls in one turn must give each a distinct ID.
If an ID is missing or repeated, nare stops before running any of the calls.
qare counts the turn's tokens and reports a failed run with no answer. In the
compatibility check, a local model fixture returns pairs of calls with a
duplicate ID, a missing ID and two distinct IDs. Only the last pair reaches
the host MCP server.

nare 2026.12.24 keeps contract 4. On a finished reply, nare can skip a
placeholder such as `{path}` in the introduction and supply a missing final
brace after a complete value. It reports `json_recovery` before validating
the object. qare reads the validated result without counting recovery as a
retry. The same reply cut off at the token limit yields no answer. A value
of the wrong type still needs a correction and fails if that correction
also violates the schema.

Schema-constrained backend output is opt-in in nare and remains off here:
qare keeps nare's schema validation and correction without requiring a backend
to support strict JSON schemas. The new turn-cap summaries retain an error
status and cannot become a passing answer. Added usage/cost and compaction
fields, prompt caching, thinking cleanup, and safer session saves stay inside
nare; qare consumes the terminal typed result. The optional TUI is not installed.

To exercise the installed wheel, contract, schema correction, read-only tool
execution, a prompt past one argument's limit, host MCP servers through
`--mcp-config`, a trusted `.mcp.json` in the run's working directory starting
nothing (#457: the verifier runs in a directory of evidence a pull request's
run wrote) and fail-closed results against a local model fixture after
building:

```sh
docker build -f images/core/Dockerfile -t qare-core:nare-2026.12.24 .
docker run --rm --network none -i qare-core:nare-2026.12.24 node --input-type=module < scripts/nare-compat.mjs
```

This also asserts the installed nare and Pillow versions (2026.12.24 and 13.0.0).
The patched Pillow dependency addresses ViviDynamics/nare#112, part of qare #347.

The PR workflow runs inside the last published image, so it can have an older
nare. Its build job downloads the pure Python wheel pinned in the checkout's
core Dockerfile and verifies the SHA-256 before handing it to the offline
check. When run from the checkout, `scripts/nare-compat.mjs` rechecks the hash
and pairs the wheel with the checkout's QARE source. This lets the check
exercise changes to the verifier even when the published image predates them.
A missing or altered wheel stops the check.

The offline install check reports the local file URL it gives the core recipe.
It also checks the Dockerfile's full release URL against the installed version
and prints that URL with the verified wheel SHA-256. It reads the images job's
build arguments and each derived Dockerfile's `ARG` and `FROM` lines to show
which core the recipe uses.

When a pull request changes the recipes, install probes or build wiring,
QARE's build job also builds the four images and probes each by image ID
with networking disabled. It hands the offline command a small JSON report
in the same artifact as the wheel. The command compares the report's recipe
and probe hashes with the checkout. It requires each derived image to start
with all the core filesystem layers and checks each imported module, wheel
hash, package version and CLI contract. A missing report fails the install
check. The separate CI images job still checks the built family independently.

To reproduce the build and check on Linux amd64, use a fresh checkout with
the workspace dependencies installed and a Docker daemon where the local
`qare-*:ci` tags are available. Run the last command in the QARE web image
with the checkout mounted read-only and the network disabled.

```sh
mkdir qare-artefacts
node .qa/checks/nare-wheel.mjs --stage
node .qa/checks/nare-images.mjs --stage
docker run --rm --network none -v "$PWD:/work:ro" -w /work qare-web:ci \
  node -- .qa/checks/nare.mjs install
```
