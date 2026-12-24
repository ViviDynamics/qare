import { copyFileSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { parse } from 'yaml'
import { afterEach, expect, test } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const core = readFileSync(join(root, 'images/core/Dockerfile'), 'utf8')
const recipes = ['core', 'web', 'android', 'desktop-linux']
const scratch: string[] = []
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})

test('each default Docker base resolves to a digest, including both core stages', () => {
  for (const image of recipes) {
    const source = readFileSync(join(root, `images/${image}/Dockerfile`), 'utf8')
    const defaults = new Map([...source.matchAll(/^ARG (\w+)=(.+)$/gm)].map((match) => [match[1], match[2]]))
    const bases = [...source.matchAll(/^FROM (\S+)/gm)].map((match) => match[1]?.startsWith('$') ? defaults.get(match[1].slice(1)) : match[1])
    expect(bases.length).toBe(image === 'core' ? 2 : 1)
    for (const base of bases) expect(base, image).toMatch(/@sha256:[a-f0-9]{64}$/)
  }
})

test('the core builder uses the hashed workspace package manager before installing dependencies', () => {
  expect(core).not.toMatch(/npm install --global pnpm/)
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { packageManager: string }
  expect(manifest.packageManager).toMatch(/^pnpm@[\d.]+\+sha512\.[a-f0-9]{128}$/)
  expect(core.indexOf('corepack enable')).toBeGreaterThan(core.indexOf('COPY package.json'))
  expect(core.indexOf('corepack enable')).toBeLessThan(core.indexOf('pnpm install --frozen-lockfile'))
})

for (const matching of [true, false]) {
  test(`the nare build installs only a wheel with matching bytes: ${matching}`, () => {
    const block = core.match(/^RUN .*\n(?:.*\\\n)*.*$/gm)?.find((run) => run.includes('"$NARE_WHEEL"')) ?? ''
    expect(block).toContain('sha256sum')
    const cwd = mkdtempSync(join(tmpdir(), 'qare-wheel-hash-'))
    scratch.push(cwd)
    const bin = join(cwd, 'bin')
    mkdirSync(bin)
    const bytes = 'fixture wheel bytes'
    const fixture = join(cwd, 'nare-2026.10.99-py3-none-any.whl')
    writeFileSync(fixture, bytes)
    // Download is a local fixture; the checksum command is the real one.
    // pip is a sentinel so this test never installs into its Python environment.
    writeFileSync(join(bin, 'python3'), `#!/bin/bash\nset -euo pipefail\nif [[ "$1" == -c ]]; then\n  cp "$QARE_WHEEL_FIXTURE" "\${@: -1}"\nelse\n  printf '%s\\n' "\${@: -1}" > "$QARE_INSTALL_SENTINEL"\nfi\n`, { mode: 0o755 })
    const sentinel = join(cwd, 'installed')
    const script = block.replace(/^RUN /, '').replace(/\\\n/g, ' ').replaceAll('/tmp/qare-nare', join(cwd, 'download'))
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], { cwd, env: { PATH: `${bin}:${process.env.PATH ?? ''}`, NARE_WHEEL: `${fixture}?download=1`, NARE_SHA256: createHash('sha256').update(matching ? bytes : 'different bytes').digest('hex'), QARE_WHEEL_FIXTURE: fixture, QARE_INSTALL_SENTINEL: sentinel }, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(matching ? 0 : 1)
    expect(existsSync(sentinel)).toBe(matching)
    if (matching) expect(readFileSync(sentinel, 'utf8').trim()).toBe(join(cwd, 'download', 'nare-2026.10.99-py3-none-any.whl'))
    if (!matching) expect(result.stdout + result.stderr).toContain('FAILED')
  })
}

// The build job can download the pin. The offline PR check has only the
// published base image and the files the build job hands it (#561).
test('the self-run verifies the checkout wheel before upload and again before using it', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'qare-self-wheel-'))
  scratch.push(cwd)
  for (const path of ['images/core', '.qa/checks', 'scripts', 'qare-artefacts', 'bin']) mkdirSync(join(cwd, path), { recursive: true })
  const helper = '.qa/checks/nare-wheel.mjs'
  const compat = 'scripts/nare-compat.mjs'
  const entry = '.qa/checks/nare.mjs'
  for (const path of [helper, compat, entry, 'scripts/nare-install.mjs']) copyFileSync(join(root, path), join(cwd, path))
  const pin = /^ARG NARE_WHEEL=(.+)$/m.exec(core)![1]!
  const bytes = 'wheel from the build'
  const recipe = core.replace(/^ARG NARE_SHA256=.+$/m, 'ARG NARE_SHA256=' + createHash('sha256').update(bytes).digest('hex'))
  writeFileSync(join(cwd, 'images/core/Dockerfile'), recipe)
  const wheel = join(cwd, 'qare-artefacts/nare.whl')
  const env = { ...process.env, PATH: join(cwd, 'bin'), PIN: pin }
  writeFileSync(join(cwd, 'bin/curl'), '#!/bin/sh\nfor last do :; done\n[ "$last" = "$PIN" ] || exit 1\nprintf %s "$BYTES"\n', { mode: 0o755 })
  const stageWheel = (data: string) => spawnSync(process.execPath, [helper, '--stage'], { cwd, encoding: 'utf8', env: { ...env, BYTES: data } })
  expect(stageWheel('wrong wheel').stderr).toContain('SHA-256')
  expect(existsSync(wheel)).toBe(false)
  const built = stageWheel(bytes)
  expect(built.status, built.stderr).toBe(0)
  expect(built.stdout).toContain(pin)
  expect(readFileSync(wheel, 'utf8')).toBe(bytes)
  rmSync(join(cwd, 'bin/curl'))
  const offline = spawnSync(process.execPath, [helper], { cwd, encoding: 'utf8', env })
  expect(offline.status, offline.stderr).toBe(0)
  expect(offline.stdout).toContain('qare-artefacts/nare.whl')
  expect(offline.stdout).not.toContain(pin)
  // Exercise the script as the offline command invokes it. A marker in a
  // TypeScript module is visible only when the script loads this checkout.
  const source = '.qa/checks/source.mjs'
  copyFileSync(join(root, source), join(cwd, source))
  mkdirSync(join(cwd, 'packages/core/src'), { recursive: true })
  writeFileSync(join(cwd, 'packages/core/src/index.ts'), 'const marker: string = "checkout core loaded"\nthrow new Error(marker)\n')
  writeFileSync(join(cwd, 'bin/python3'), '#!/bin/sh\nprintf "%s/nare/__init__.py\\n" "$PYTHONPATH"\n', { mode: 0o755 })
  const invoke = () => spawnSync(process.execPath, ['--', compat], { cwd, encoding: 'utf8', env })
  expect(invoke().stderr).toContain('Error: checkout core loaded')
  writeFileSync(wheel, 'changed in transit')
  const rejected = invoke()
  expect(rejected.status).not.toBe(0)
  expect(rejected.stderr).toContain('SHA-256')
  expect(rejected.stderr).not.toContain('checkout core loaded')
  const throughProfile = (check: string) => spawnSync(process.execPath, ['--', entry, check], { cwd, encoding: 'utf8', env })
  for (const check of ['install', 'compat']) {
    const result = throughProfile(check)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('SHA-256')
  }
  expect(throughProfile('other').stderr).toContain('expected install or compat')
  rmSync(join(cwd, 'qare-artefacts'), { recursive: true })
  expect(invoke().stderr).toContain('nare.whl')
})

test('release flavours use the digest returned by their own core build', () => {
  const release = parse(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')) as { jobs: Record<string, { steps: Array<{ id?: string; name?: string; with?: Record<string, unknown> }> }> }
  const steps = Object.values(release.jobs).flatMap((job) => job.steps)
  const built = steps.find((step) => step.with?.file === 'images/core/Dockerfile')
  expect(built?.id).toBe('core')
  for (const image of recipes.slice(1)) {
    const step = steps.find((candidate) => candidate.with?.file === `images/${image}/Dockerfile`)
    expect(step?.with?.['build-args']).toBe('QARE_IMAGE=ghcr.io/vividynamics/qare-core@${{ steps.core.outputs.digest }}\n')
  }
})

// CI pipes the same probe into core and each derived image. A matching
// version and wheel hash cannot compensate for the wrong CLI contract.
test('the installed nare check reports the CLI contract and rejects an older one', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'qare-installed-nare-'))
  scratch.push(cwd)
  const sha256 = 'a'.repeat(64)
  const installed = JSON.stringify({ version: '2026.10.1', sha256 })
  writeFileSync(join(cwd, 'python3'), `#!/bin/sh\necho '${installed}'\n`, { mode: 0o755 })
  writeFileSync(join(cwd, 'nare'), `#!/bin/sh
[ "$1" = contract ] || exit 2
printf '{"nare":"2026.10.1","contract":%s}\\n' "$CONTRACT"
`, { mode: 0o755 })
  const input = readFileSync(join(root, 'scripts/nare-install.mjs'))
  const probe = (contract: number, ...args: string[]) => spawnSync(process.execPath, ['--input-type=module', '-', sha256, ...args], {
    cwd, input, encoding: 'utf8', env: { ...process.env, PATH: cwd, CONTRACT: String(contract), QARE_FLAVOUR: 'web' },
  })
  const old = probe(3)
  expect(old.status).not.toBe(0)
  expect(old.stdout).not.toContain('Verified nare CLI')
  const current = probe(4)
  expect(current.status, current.stderr).toBe(0)
  expect(current.stdout).toContain('Verified nare CLI 2026.10.1 (contract 4)')
  expect(probe(3, '--json').status).not.toBe(0)
  const report = probe(4, '--json')
  expect(report.status, report.stderr).toBe(0)
  expect(JSON.parse(report.stdout)).toEqual({ ...JSON.parse(installed), flavour: 'web', cli: '2026.10.1', contract: 4 })
})
