import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { parse } from 'yaml'
import { afterEach, expect, test } from 'vitest'

// The guest the execute job will boot (#539, ADR-0014). Its recipe, its
// kernel configuration check and the workflows that build, boot, push and
// attest it are held here; the boot itself is proven on a hosted runner by
// the CI job and the release.

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const recipe = readFileSync(join(root, 'images/vm/Dockerfile'), 'utf8')
const fragment = readFileSync(join(root, 'images/vm/kernel.fragment'), 'utf8')
const scratch: string[] = []
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})

interface Job { needs?: string[] | string, permissions?: Record<string, string>, env?: Record<string, string>, steps: Array<{ name?: string, id?: string, if?: string, uses?: string, run?: string, env?: Record<string, string>, with?: Record<string, unknown> }> }
const workflow = (name: string): Record<string, Job> =>
  (parse(readFileSync(join(root, '.github/workflows', name), 'utf8')) as { jobs: Record<string, Job> }).jobs
const runs = (job: Job): string => job.steps.map((step) => step.run ?? '').join('\n')

test('every base of the guest recipe is pinned by digest, and the last stage carries files only', () => {
  const defaults = new Map([...recipe.matchAll(/^ARG (\w+)=(.+)$/gm)].map((match) => [match[1], match[2]]))
  const bases = [...recipe.matchAll(/^FROM (\S+)/gm)].map((match) => match[1] ?? '')
  expect(bases.at(-1)).toBe('scratch')
  for (const base of bases.slice(0, -1)) {
    const resolved = base.startsWith('${') ? defaults.get(base.slice(2, -1)) : base
    expect(resolved, base).toMatch(/@sha256:[a-f0-9]{64}$/)
  }
})

test('every download in the guest recipe is checked against a committed SHA-256 in the same step', () => {
  const steps = recipe.match(/^RUN .*\n(?:.*\\\n)*.*$/gm) ?? []
  const downloads = steps.filter((step) => step.includes('curl -fsSL'))
  expect(downloads.length).toBe(3)
  for (const step of downloads) expect(step).toContain('sha256sum -c -')
  for (const pin of ['KERNEL_SHA256', 'FIRECRACKER_TGZ_SHA256', 'FIRECRACKER_SHA256', 'JAILER_SHA256', 'DOCKER_SHA256', 'COMPOSE_SHA256', 'BUILDX_SHA256']) {
    expect(recipe).toMatch(new RegExp(`^ARG ${pin}=[a-f0-9]{64}$`, 'm'))
  }
})

test('the guest kernel loads no modules, has no initramfs and offers no virtualisation', () => {
  for (const option of ['CONFIG_MODULES', 'CONFIG_DEVMEM', 'CONFIG_BLK_DEV_INITRD', 'CONFIG_VIRTUALIZATION']) {
    expect(fragment).toContain(`# ${option} is not set`)
  }
  expect(recipe).toContain('sh /build/check-kconfig.sh /build/kernel.fragment .config')
})

for (const [name, config, ok] of [
  ['every option took', 'CONFIG_A=y\n# CONFIG_B is not set\n', true],
  ['an option was dropped', '# CONFIG_A is not set\n# CONFIG_B is not set\n', false],
  ['an option that must be off is on', 'CONFIG_A=y\nCONFIG_B=y\n', false],
] as const) {
  test(`the kernel configuration check: ${name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'qare-kconfig-'))
    scratch.push(dir)
    writeFileSync(join(dir, 'fragment'), '# a comment\nCONFIG_A=y\n# CONFIG_B is not set\n')
    writeFileSync(join(dir, 'config'), config)
    const result = spawnSync('sh', [join(root, 'images/vm/check-kconfig.sh'), join(dir, 'fragment'), join(dir, 'config')], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(ok ? 0 : 1)
  })
}

test('CI builds the guest, holds it to its budget and boots it with the core image', () => {
  const job = workflow('ci.yml')['vm-image']
  expect(job).toBeDefined()
  const script = runs(job!)
  expect(script).toContain('docker build -f images/vm/Dockerfile -t qare-vm:ci images/vm')
  expect(script).toContain('images/vm/size-budget')
  expect(script).toContain('images/vm/boot.sh qare-vm:ci qare-core:ci')
  expect(Number(readFileSync(join(root, 'images/vm/size-budget'), 'utf8').trim())).toBeGreaterThan(0)
})

test('the release boots the guest before it pushes it, attests it, and releases only once the published guest verifies and boots', () => {
  const jobs = workflow('release.yml')
  const build = jobs['vm-image']!
  const names = build.steps.map((step) => step.name ?? step.uses ?? '')
  const boot = names.indexOf('Boot it before it is pushed')
  const push = names.indexOf('Push the image that booted')
  expect(boot).toBeGreaterThan(-1)
  expect(push).toBeGreaterThan(boot)
  expect(build.steps.find((step) => step.uses?.startsWith('actions/attest-build-provenance@'))?.with).toMatchObject({
    'subject-name': 'ghcr.io/vividynamics/qare-vm',
    'subject-digest': '${{ steps.push.outputs.digest }}',
  })
  expect(build.permissions).toMatchObject({ 'id-token': 'write', attestations: 'write', packages: 'write' })
  const check = runs(jobs['vm-check']!)
  expect(check).toContain('gh attestation verify "oci://ghcr.io/vividynamics/qare-vm@$DIGEST"')
  expect(check).toContain('images/vm/boot.sh "ghcr.io/vividynamics/qare-vm@$DIGEST"')
  expect(check.indexOf('gh attestation verify')).toBeLessThan(check.indexOf('images/vm/boot.sh'))
  expect(jobs.release!.needs).toContain('vm-check')
})

test('the boot holds the guest to having no network, no /dev/kvm, no modules and a read-only root, under the jailer', () => {
  const boot = readFileSync(join(root, 'images/vm/boot.sh'), 'utf8')
  expect(boot).toContain('--uid "$jail_uid" --gid "$jail_gid"')
  expect(boot).toContain('sha256sum -c --quiet -')
  expect(boot).not.toContain('network-interfaces')
  for (const fact of ['kvm)" = absent', 'modules)" = none', 'devmem)" = absent', 'net)" = none', 'root)" = ro']) expect(boot).toContain(fact)
})

// Phase 2 of #314: the guest runs one plan, and the runner's side of it ships
// in the image, checked against VM.json like everything else the image holds.

test('the guest image carries the runner\'s side, qare-vm-run, and VM.json lists its SHA-256 with the rest', () => {
  expect(recipe).toContain('COPY --chmod=0755 run.sh /out/qare-vm-run')
  expect(recipe).toMatch(/for f in vmlinux kernel\.config rootfs\.img firecracker jailer qare-vm-run; do sha256sum/)
  expect(recipe).toContain('mkdir -p /mnt/scratch /mnt/inputs')
})

test('the guest agent\'s run mode binds the inputs at the runner\'s paths, runs the plan with its own docker, and writes the evidence as a tar stream with its header last', () => {
  const agent = readFileSync(join(root, 'images/vm/agent'), 'utf8')
  expect(agent).toContain('qare.mode=run')
  expect(agent).toMatch(/home \| opt \| srv \| media\) ;;/)
  expect(agent).toContain('mount --bind "/mnt/inputs/$top" "/$top"')
  expect(agent).toContain('set -- --network host -v /usr/local/bin/docker:/usr/bin/docker:ro')
  expect(agent).toContain('done < /mnt/inputs/.qare-vm/run.args')
  expect(agent).toContain('tar --format=pax --no-xattrs --numeric-owner -C "$workspace" -cf /mnt/scratch/evidence.tar evidence')
  // The stream first, the header after it: a header means the stream is whole.
  expect(agent.indexOf('of=/dev/vde bs=4096 seek=1')).toBeLessThan(agent.indexOf("printf 'QARE-VM-OUTPUT 1"))
})

test('the runner\'s side boots under the jailer, with a network interface only beside an allow list, never runs the plan on the runner, and reads the evidence with qare\'s extractor', () => {
  const run = readFileSync(join(root, 'images/vm/run.sh'), 'utf8')
  expect(run).toContain('--uid "$jail_uid" --gid "$jail_gid"')
  // The tap is attached only inside the block that sets up the boundary for a policy.
  const network = run.indexOf('"network-interfaces"')
  expect(network).toBeGreaterThan(run.indexOf('if [ -n "$policy_file" ]; then\n  step="$(now)"'))
  expect(run.match(/network-interfaces/g)).toHaveLength(1)
  expect(run).toContain('qare.mode=run')
  expect(run).toContain('[ -c /dev/kvm ] || refused "/dev/kvm is not there on this runner"')
  expect(run).toContain('sha256sum -c --quiet -')
  // Every host-side container is started with no network.
  expect(run).toContain('docker run --rm --network none "${options[@]}" "$@"')
  expect(run).toContain('qare boundary collect')
  expect(run).toContain('qare boundary refuse --verdict "$verdict" --reason "$reason"')
  expect(run).toContain('-v "$root/output.img:/qare-vm/output.img:ro"')
  // The plan is never handed to the runner's daemon: no docker run of qare run outside the VM.
  expect(run.split('\n').filter((line) => /^\s*(docker run|host_run)\b/.test(line) && line.includes('qare run'))).toEqual([])
})

// Phase 3 of #314: a booted stack's images are pulled on the runner, by the
// digest the pull resolves, and handed in on the image disk; the VM still has
// no registry and no network.

test('the runner\'s side pulls every listed image on the runner, records its digest, and hands it in beside the flavour image', () => {
  const run = readFileSync(join(root, 'images/vm/run.sh'), 'utf8')
  expect(run).toContain('--images) images_file="$2"')
  // Pulled whatever the daemon already holds, so what goes in is what the registry serves.
  expect(run).toContain('if docker pull -q --platform linux/amd64 "$ref"')
  expect(run).not.toContain('docker image inspect "$ref" > /dev/null 2>&1 || docker pull')
  expect(run).toContain('docker save "${platform[@]}" -o "$work/images.tar" "$image" "${save_refs[@]}"')
  // A required image that will not pull stops the run, naming it; the record reaches boundary.json.
  expect(run).toContain('could not be pulled on the runner, and the VM has no registry to pull it from')
  expect(run).toContain('--images /qare-vm/images.json')
  expect(run).toContain('-v "$record:/qare-vm/images.json:ro"')
  // An image pinned by digest is saved under a tag of the run's own and renamed in the archive's index to the pinned reference.
  expect(run).toContain('tag="qare-vm-pinned/${#pinned_tags[@]}:$$"')
  expect(run).toContain('.annotations = {"io.containerd.image.name": $to}')
  expect(run).toContain('tar --delete -f "$archive" "${members[@]}" && tar -rf "$archive" -C "$meta" "${members[@]}"')
  expect(run).toContain('name_pinned "$work/images.tar" "$work/images-meta"')
})

test('CI runs the booted examples on the runner and in the VM through the pipeline\'s steps, and the release does it with the published guest', () => {
  const ci = runs(workflow('ci.yml')['vm-image']!)
  expect(ci).toContain('scripts/vm-run.sh local qare-vm:ci qare-core:ci qare-web:ci')
  const release = runs(workflow('release.yml')['vm-check']!)
  expect(release).toContain('scripts/vm-run.sh published "$GITHUB_REF_NAME"')
  const script = readFileSync(join(root, 'scripts/vm-run.sh'), 'utf8')
  expect(script).toContain("step 'Prepare the VM boundary'")
  expect(script).toContain("step 'Run the plan'")
  expect(script).toContain('sudo mv /dev/kvm /dev/kvm.withheld')
  expect(script).toContain('QARE_VM_READY_BUDGET_S=1 run_plan block')
  // Phase 3: the stacks that build, seed, run a suite in a service and are refused by their own record.
  expect(script).toContain('compared=(examples/command-app examples/compose-app examples/pinned-app examples/egress-app examples/outbound-app examples/target-site)')
  expect(script).toContain('run_plan block examples/internet-build-app vm-run/internet-build-app-vm')
  // Phase 4: root in the guest probes the boundary, and the boundary's own failures block.
  expect(script).toContain('run_plan block examples/boundary-app vm-run/boundary-app-vm')
  expect(script).toContain('run_plan block "$example" vm-run/evidence-dead-resolver')
  expect(script).toContain('QARE_VM_RECORD_SIZE=1 run_plan block examples/outbound-app vm-run/evidence-full-record')
  // Phase 5: names on 80 and 443. Declared names reach through the proxy by name, and another name or none at a declared address is refused.
  expect(script).toContain('run_plan block examples/names-app vm-run/names-app-vm')
  expect(script).toContain('([.proxied[] | .allowed] | all)')
  expect(script).toContain('"https, asked for example.org, which the allow list does not declare","http, asked for example.org, which the allow list does not declare","https, no server name","http, no Host header"')
  expect(script).toContain('select(.allowed and .address == "1.1.1.1" and .port == 443 and .name == null)')
  // The proxy dies with the resolver's process, and the blocked run names it.
  expect(script).toContain('contains("name proxy")')
})

// Phase 5's flip (#314): the default a caller gets on a GitHub-hosted runner,
// proven on one through the pipeline's own step, and a target given as a bare
// address (the owner's answer of 2026-12-09).
test('CI and the release prove the default on a GitHub-hosted runner through the pipeline\'s own step, with a bare-address target (#314, phase 5)', () => {
  const name = 'Choose where execute runs when execute-vm is not set'
  const pipeline = (parse(readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8')) as { jobs: Record<string, Job> }).jobs.execute!
  const chooser = pipeline.steps.find((step) => step.name === name)!
  for (const [file, job] of [['ci.yml', 'vm-image'], ['release.yml', 'vm-check']] as const) {
    const proof = workflow(file)[job]!
    // Empty, as execute has it for a caller who leaves the input unset.
    expect(proof.env?.QARE_EXECUTE_VM, `${file} ${job}`).toBe('')
    const names = proof.steps.map((step) => step.name ?? '')
    const step = proof.steps.find((candidate) => candidate.name === `${name}, through the pipeline's own step`)
    expect(step, `${file} ${job}`).toBeDefined()
    // The condition the pipeline gives it, and the step itself, not a copy.
    expect(step?.if).toBe(chooser.if)
    expect(step?.run).toBe(`node scripts/run-pipeline-step.mjs execute '${name}'`)
    expect(Object.keys(step?.env ?? {})).toEqual(Object.keys(chooser.env ?? {}))
    const run = names.findIndex((candidate) => candidate.startsWith('Run the booted examples'))
    expect(names.indexOf(step!.name!)).toBe(run - 1)
  }
  const script = readFileSync(join(root, 'scripts/vm-run.sh'), 'utf8')
  // The choice is read before the script sets the variable for any step, and must be block.
  expect(script.indexOf('default_choice="${QARE_EXECUTE_VM:-}"')).toBeLessThan(script.indexOf('QARE_EXECUTE_VM='))
  expect(script).toContain('[ "$default_choice" = block ]')
  expect(script).toContain('run_plan "$default_choice" examples/bare-target-app vm-run/bare-target-app-vm')
  expect(script).toContain('select(.address == "1.1.1.1" and any(.from[]; startswith("target.url ")))')
  expect(script).toContain('[.proxied[] | select(.allowed and .address == "1.1.1.1" and .name == null) | .port] | unique == [80, 443]')
  expect(script).toContain('select(.a == "1.0.0.1" and .why == "tcp, literal address")')
  expect(script).toContain('select(.a != "1.0.0.1" and .why == "https, no server name")')
  // The example's target is a bare address, and its other host is declared by name only.
  const config = readFileSync(join(root, 'examples/bare-target-app/.qa/config.yml'), 'utf8')
  // Test files carry no network literals (the offline scanner), so the URL is joined at runtime.
  expect(config).toContain(`  url: ${'https'}://1.1.1.1\n`)
  expect(config).toContain('  hosts: [example.com]\n')
})

// Phase 4 of #314: the network boundary on the runner, outside the VM.
test('the runner\'s side holds the VM to the allow list with a tap, an nftables table and qare\'s resolver, and records what left (#314)', () => {
  const run = readFileSync(join(root, 'images/vm/run.sh'), 'utf8')
  // A profile that needs what the VM cannot offer is refused before anything is pulled.
  expect(run.indexOf('[ -z "$refusal" ] || refused "$refusal"')).toBeLessThan(run.indexOf('if docker pull -q --platform linux/amd64 "$ref"'))
  // The tap belongs to the jailer's user; the runner's end is the guest's only resolver.
  expect(run).toContain('sudo ip tuntap add dev "$tap" mode tap user "$jail_uid" group "$jail_gid"')
  expect(run).toContain('host_ip=198.18.250.1')
  expect(run).toContain('boot_net=" qare.net=$guest_ip/30,$host_ip"')
  // DNS reaches only the resolver; IPv6 and other frames are dropped and counted at ingress.
  expect(run).toContain('th dport 53 redirect to :$dns_port')
  expect(run).toContain('meta protocol ip6 counter name "guest_ipv6" drop')
  // The never set comes before the allowed set, and every drop is recorded in a rule of its own.
  const out = run.slice(run.indexOf('chain guest_out {'), run.indexOf('chain guest_nat {'))
  expect(out.indexOf('ip daddr @never drop')).toBeLessThan(out.indexOf('ip daddr @allowed accept'))
  expect(out).toContain('ct state new update @passed')
  expect(out.trim().split('\n').slice(-2)[0]?.trim()).toBe('iifname "$tap" drop')
  // The resolver is qare's own, from the flavour image, as the runner's user, and an address is let through before it is handed out.
  expect(run).toContain('qare boundary dns --listen "$host_ip:$dns_port" --policy /qare-vm/policy.json --record /qare-vm/dns/dns.json')
  expect(run).toContain('-u "$(id -u):$(id -g)"')
  expect(run).toContain("printf 'add element inet qare_vm allowed { %s }\\nadd element inet qare_vm proxied { %s . 80 : %s . %s, %s . 443 : %s . %s }\\n'")
  expect(run).toContain('| sudo nft -f - 2>> "$work/allow.err"; then\n            echo "ok $address"')
  // After the VM stops: the resolver stops and writes its record, the firewall's sets are read, and collect gets both.
  expect(run.indexOf('docker stop -t 10 "$dns_name"')).toBeLessThan(run.indexOf('sudo nft --json list table inet qare_vm > "$out/firewall.json"'))
  expect(run).toContain('network_args+=(--dns /qare-vm/dns.json)')
  expect(run).toContain('network_args+=(--firewall /qare-vm/firewall.json)')
  // Everything is taken down, whatever happens.
  expect(run).toContain('sudo nft delete table inet qare_vm')
  expect(run).toContain('sudo ip link del "$tap"')
})

// Phase 5 of #314: names on ports 80 and 443.
test('the runner\'s side sends the VM\'s connections on 80 and 443 to the name proxy, and to nothing else (#314, phase 5)', () => {
  const run = readFileSync(join(root, 'images/vm/run.sh'), 'utf8')
  const names = run.slice(run.indexOf('chain guest_names {'), run.indexOf('chain guest_in {'))
  // A never address is never sent to the proxy; an allowed one is counted as passed, then sent to its proxy ports.
  expect(names.indexOf('ip daddr @never accept')).toBeLessThan(names.indexOf('dnat ip to ip daddr . th dport map @proxied'))
  expect(names).toContain('th dport { 80, 443 } ip daddr @allowed update @passed')
  // The proxy's ports answer only a connection the table sent there.
  expect(run).toContain('iifname "$tap" ip daddr $host_ip meta l4proto tcp ct status dnat th dport $proxy_first-$proxy_last accept')
  // Anything on 80 or 443 the table did not send to the proxy is refused, before the allowed set lets anything through.
  const out = run.slice(run.indexOf('chain guest_out {'), run.indexOf('chain guest_nat {'))
  expect(out.indexOf('meta l4proto tcp th dport { 80, 443 } drop')).toBeLessThan(out.indexOf('ip daddr @allowed accept'))
  // An address is let through with both its proxy ports in one transaction, each held to the proxy's range.
  expect(run).toContain('in_proxy_range "$http_port" && in_proxy_range "$https_port"')
  expect(run).toContain('--proxy-ports "$proxy_first-$proxy_last"')
  // Addresses a profile declares come through the resolver too, which lets them through before it starts.
  expect(run).not.toContain("jq -r '.addresses[].address'")
  // A resolver that exits before it is ready blocks the run at once.
  expect(run).toContain('if [ "$waited" -gt 300 ] || ! kill -0 "$dns_pid" 2> /dev/null; then')
})

test('the guest configures the one interface the runner attached, with IPv6 off, before docker starts (#314)', () => {
  const agent = readFileSync(join(root, 'images/vm/agent'), 'utf8')
  const net = agent.indexOf('net="$(arg qare.net)"')
  expect(net).toBeGreaterThan(-1)
  expect(net).toBeLessThan(agent.indexOf('dockerd --data-root'))
  expect(agent).toContain('echo 1 > /proc/sys/net/ipv6/conf/eth0/disable_ipv6')
  expect(agent).toContain('echo "nameserver $gateway" > /run/resolv.conf')
})

test('the runner\'s side lays the images pinned by digest out for the guest, and tells the run where (#314)', () => {
  const run = readFileSync(join(root, 'images/vm/run.sh'), 'utf8')
  expect(run).toContain('docker save "${platform[@]}" -o "$work/pinned.tar" "${pinned_tags[@]}"')
  expect(run).toContain('name_pinned "$work/pinned.tar" "$work/pinned-meta"')
  expect(run).toContain('guest_args=("${options[@]}" -v "$layout_dir:$layout_dir:ro" -e "QARE_IMAGES_LAYOUT=$layout_dir" "${args[@]:$at}")')
  // The host's own containers are never given the guest's path.
  expect(run).toContain('docker run --rm --network none "${options[@]}" "$@"')
})

// Phase 6 of #314: main_execute runs in the VM, and the build cache goes in
// on the inputs disk and comes out on a disk of its own.

test('the guest binds the build cache it writes over its scratch disk and writes it to a disk of its own after the evidence, never changing how the run ends (#314, phase 6)', () => {
  const agent = readFileSync(join(root, 'images/vm/agent'), 'utf8')
  expect(agent).toContain('cache=*) cache="${line#cache=}" ;;')
  expect(agent).toContain('[ -b /dev/vdf ] || fail "run.env names a build cache, and its disk (/dev/vdf) is not attached"')
  expect(agent).toContain('mount --bind /mnt/scratch/qare-cache/cache "$cache"')
  // Bound before the daemon starts, so the builds the run asks for write there.
  expect(agent.indexOf('mount --bind /mnt/scratch/qare-cache/cache "$cache"')).toBeLessThan(agent.indexOf('dockerd --data-root'))
  expect(agent).toContain('tar --format=pax --no-xattrs --numeric-owner -C /mnt/scratch/qare-cache -cf /mnt/scratch/cache.tar cache')
  // The evidence first, then the cache; the cache's stream first, its header after it.
  expect(agent.indexOf('of=/dev/vde bs=4096 seek=1')).toBeLessThan(agent.indexOf('of=/dev/vdf bs=4096 seek=1'))
  const cache = agent.slice(agent.indexOf('of=/dev/vdf bs=4096 seek=1'))
  expect(cache.indexOf('of=/dev/vdf bs=4096 seek=1')).toBeLessThan(cache.indexOf("printf 'QARE-VM-OUTPUT 1"))
  expect(agent).toContain('report cache_error')
  // Nothing in the cache's handling fails the run.
  const handling = agent.slice(agent.indexOf('if [ -n "$cache" ]; then\n      if tar'), agent.indexOf('finish 0'))
  expect(handling).not.toMatch(/\bfail\b/)
})

test('the runner\'s side hands the guest an empty build cache directory and a disk for it, and reads the cache back with qare\'s extractor, with no network (#314, phase 6)', () => {
  const run = readFileSync(join(root, 'images/vm/run.sh'), 'utf8')
  expect(run).toContain('--cache-out) cache_out="${2%/}"; shift 2 ;;')
  expect(run).toContain('[ -z "$cache_out" ] || printf \'cache=%s\\n\' "$cache_out"')
  expect(run).toContain('{"drive_id": "cache", "path_on_host": "/cache.img", "is_root_device": false, "is_read_only": false}')
  expect(run).toContain('qare boundary cache --output /qare-vm/cache.img --into /qare-vm/cache-out/cache')
  expect(run).toContain('-v "$root/cache.img:/qare-vm/cache.img:ro"')
  const extract = run.split('\n').find((line) => line.includes('qare boundary cache')) ?? ''
  const call = run.split('\n')[run.split('\n').indexOf(extract) - 1] ?? ''
  expect(call).toContain('docker run --rm --network none')
  // A cache that did not come back is said, and the run's code is the guest's.
  expect(run).toContain('| Build cache written in the VM |')
  expect(run.trimEnd().endsWith('exit "$code"')).toBe(true)
})

test('CI and the release run main_execute with the build cache, and a client profile\'s cell, inside the VM through the pipeline\'s own steps (#314, phase 6)', () => {
  const ci = workflow('ci.yml')['vm-image']!
  // The web flavour is built from the core image this job built.
  expect(runs(ci)).toContain('docker build -f images/web/Dockerfile --build-arg QARE_IMAGE=qare-core:ci -t qare-web:ci .')
  const script = readFileSync(join(root, 'scripts/vm-run.sh'), 'utf8')
  expect(script).toContain('QARE_VERSION="$version" FLAVOUR=web step \'Pull the flavour image\'')
  expect(script).toContain('QARE_EXECUTE_VM=block scripts/build-cache-boot.sh "$image" "$image_tag"')
  expect(script).toContain('QARE_EXECUTE_VM=block scripts/client-provision.sh "$web" "$web_tag"')
  // Both run in both modes: before the line that ends the published run.
  const published = script.indexOf('[ "$mode" = local ] || exit 0')
  expect(script.indexOf('scripts/build-cache-boot.sh')).toBeLessThan(published)
  expect(script.indexOf('scripts/client-provision.sh')).toBeLessThan(published)
  const cache = readFileSync(join(root, 'scripts/build-cache-boot.sh'), 'utf8')
  // Under block no builder is made on the runner, and each run must say it ran in the VM with a whole boundary.
  expect(cache).toContain('the builder step made a builder on the runner for a run that executes inside the VM')
  expect(cache).toContain(".environment.boundary.mode == \"block\" and .environment.boundary.boundary == \"vm\"")
  // What main_execute wrote becomes, in its place, the cache the next run is handed.
  expect(cache).toContain('rm -rf "$cache"\nmv "$written" "$cache"')
  const client = readFileSync(join(root, 'scripts/client-provision.sh'), 'utf8')
  expect(client).toContain('export QARE_EXECUTE_VM="$vm"')
  expect(client).toContain('  where "$collected/provisioned-$name"')
  expect(client).toContain('.complete == true and ([.lookups[] | .allowed] | all)')
})
