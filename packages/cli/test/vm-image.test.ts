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

interface Job { needs?: string[] | string, permissions?: Record<string, string>, steps: Array<{ name?: string, id?: string, uses?: string, run?: string, with?: Record<string, unknown> }> }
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
