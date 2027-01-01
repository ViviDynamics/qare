import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { RESULT_SCHEMA_VERSION } from '@qare/core'
import { main } from '../src/index.js'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile), writeFile: vi.fn(fs.writeFile) }
})

const catalog = fileURLToPath(new URL('../../../examples/organizations.yaml', import.meta.url))
const use = ['--org-config', catalog]
const show = ['config', 'show', ...use, '--repository', 'Example-Org/WEB']
const criteria = [1, 2, 3, 4, 5].map(i => ({ id: 'c' + i, text: `Item ${i} is visible` }))
const probe = vi.fn(async () => ({ ok: true }))
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qare-org-'))
  probe.mockClear()
  for (const key of ['GITHUB_REPOSITORY', 'QARE_TRUSTED_REPOSITORY', 'QARE_PLAN_BATCH_SIZE', 'QARE_PLAN_CONCURRENCY', 'QARE_VERIFY_BATCH_SIZE', 'QARE_MAX_OUTPUT_TOKENS'])
    vi.stubEnv(key, undefined)
})
afterEach(async () => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

async function invoke(args: string[]) {
  let out = ''
  let err = ''
  const code = await main(args, { write: s => { out += s } }, { write: s => { err += s } }, { probe, pollIntervalMs: 1 })
  return { code, out, err }
}
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'))

test('offline inspection needs no checkout or identity and reads only the selected settings', async () => {
  vi.stubEnv('GITHUB_REPOSITORY', 'second-org/web')
  vi.stubEnv('QARE_VERIFY_BATCH_SIZE', '5')
  vi.stubEnv('QARE_MODEL_KEY', 'never-show-this')
  const project = join(dir, 'project.yml')
  await writeFile(project, 'plan-batch-size: 4\nverify-batch-size: 4')
  const preview = await invoke([...show, '--project-config', project, '--plan-concurrency', '1'])
  expect(preview.code, preview.err).toBe(0)
  expect(JSON.parse(preview.out)).toMatchObject({
    repository: 'example-org/web',
    settings: { 'plan-batch-size': 4, 'plan-concurrency': 1, 'verify-batch-size': 5, 'max-output-tokens': 8192 },
    sources: { 'plan-batch-size': 'project', 'plan-concurrency': 'override', 'verify-batch-size': 'environment' },
    ceilings: { 'max-output-tokens': 8192, 'plan-concurrency': 2 },
  })
  expect(preview.out).not.toMatch(/never-show-this|worker|second-org|project\.yml/)
  expect(probe).not.toHaveBeenCalled()
})

test.each([
  ['config'], ['config', 'show'], ['config', 'show', ...use], [...show, '--profile', '.qa'],
  [...show, '--repository', 'example-org/web'], [...show, '--org-config', catalog],
  [...show, '--plan-batch-size', '1.5'], [...show, '--plan-concurrency', '3'],
  [...show, '--max-output-tokens', '8193'], [...show, '--project-config'], [...show, '--org-confg', catalog],
  ['check', 'criterion', '--org-config', '--version'], ['plan', '--org-config', '--diff', 'x'],
  ['judge', '--result', '--org-config', catalog], ['run', ...use], ['profiles', ...use],
])('invalid options fail closed %#', async (...args) => {
  const r = await invoke(args)
  expect(r.code).toBe(4)
  expect(r.err).not.toBe('')
})

test.each(['plan', 'check', 'judge'])('%s rejects missing policy, unknown flags, stale inputs and untrusted selections first', async command => {
  for (const args of [['--org-confg', catalog], ['--org-config=' + catalog], ['--repository', 'example-org/web'], ['--project-config', 'x']]) {
    const r = await invoke([command, ...args])
    expect(r.err).toMatch(/unknown|org-config/)
    expect(r.code).toBe(4)
  }
  expect((await invoke([command, ...use, '--repository', 'example-org/web'])).err).toMatch(/trusted|GITHUB_REPOSITORY/)
  vi.stubEnv('GITHUB_REPOSITORY', 'example-org/web')
  expect((await invoke([command, ...use, '--repository', 'second-org/web'])).err).toMatch(/conflicts/)
  expect((await invoke([command, ...use, '--expect-config-digest', 'sha256:' + '0'.repeat(64)])).err).toMatch(/digest/)
  expect((await invoke([command, '--org-config', join(dir, 'absent')])).code).toBe(4)
  vi.stubEnv('QARE_TRUSTED_REPOSITORY', 'example-org/worker')
  expect((await invoke([command, ...use])).err).toMatch(/conflicts/)
  expect(probe).not.toHaveBeenCalled()
})

// Real subprocess boundary, offline responses. Only record ids and the per-turn limit.
async function fixture() {
  const binary = join(dir, 'nare.mjs')
  const log = join(dir, 'calls')
  await writeFile(binary, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
const arg = key => process.argv[process.argv.indexOf(key) + 1]
const prompt = readFileSync(arg('--prompt-file'), 'utf8')
const tokens = Number(arg('--max-tokens'))
const kind = prompt.includes('qare verifier') ? 'verify' : prompt.includes('qare UX reviewer') ? 'ux' : 'plan'
let ids = []
let output = { findings: [] }
if (kind === 'plan') {
  const list = prompt.split('Criteria:\\n')[1].split('\\n\\n')[0]
  const criteria = [...list.matchAll(/^- ((?:c|check-)\\d+): (.+)$/gm)].map(([,id,text]) => {
    ids.push(id)
    const check = id.startsWith('check-') ? {kind:'command', name:id, command:'node probe.mjs ' + id} : {kind:'flow', name:id, suite:id}
    return {id,text,checks:[check]}
  })
  output = {schemaVersion:'1',criteria}
} else if (kind === 'verify') {
  ids = JSON.parse(prompt.slice(prompt.indexOf('\\n\\n') + 2)).criteria.map(c => c.criterionId)
}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({kind, ids, tokens}) + '\\n')
console.log(JSON.stringify({type:'result', status:'done', stop_reason:'end_turn', turns:1, usage:{input:1,output:1}, contract:4, output, error:null, questions:[]}))
`, { mode: 0o755 })
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const diff = join(dir, 'change.diff')
  const file = join(dir, 'criteria.json')
  await writeFile(diff, 'diff --git a/ui b/ui\n')
  await writeFile(file, JSON.stringify(criteria))
  const profile = join(dir, '.qa')
  await mkdir(profile)
  await writeFile(join(profile, 'QA.md'), '# QA\n')
  const url = ['http:', '//localhost:3000'].join('')
  const config = `target:\n  url: ${url}\n  health: { http: /up, timeout: 1s }\n`
  await writeFile(join(profile, 'config.yml'), config)
  await writeFile(join(dir, 'probe.mjs'), 'console.log(process.argv[2])\n')
  const plan = join(dir, 'plan.json')
  const evidence = join(dir, 'evidence')
  const planArgs = ['plan', '--criteria', file, '--diff', diff, '--suites', criteria.map(c => c.id).join(','), '--out', plan, '--nare', binary]
  const checkArgs = ['check', ...criteria.map(c => c.text), '--repo', dir, '--nare', binary, '--evidence', evidence]
  return { binary, calls, config, evidence, log, plan, planArgs, checkArgs, profile }
}

test('check uses the local path for execution and the launcher for policy, with the same settings through judgment', async () => {
  const f = await fixture()
  vi.stubEnv('QARE_TRUSTED_REPOSITORY', 'Example-Org/Web')
  const r = await invoke([...f.checkArgs, ...use])
  expect(r.code, r.err + r.out).toBe(0)
  const calls = await f.calls()
  expect(calls.map(c => c.kind)).toEqual(['plan', 'plan', 'plan', 'verify', 'verify'])
  expect(calls.slice(0, 3).map(c => c.ids.length).sort()).toEqual([1, 2, 2])
  expect(calls.slice(3).map(c => c.ids.length)).toEqual([3, 2])
  expect(calls.map(c => c.tokens)).toEqual([8192, 8192, 8192, 8192, 8192])
  const receipt = await json(join(f.evidence, 'judged-result.json.settings.json'))
  expect(receipt.concurrency).toEqual({ requested: 2, usable: 2 })
  expect(receipt.digest).toEqual(JSON.parse((await invoke(show)).out).digest)
})

test('plan and judge honor the same digest and per-turn budget, including the advisory', async () => {
  const f = await fixture()
  vi.stubEnv('GITHUB_REPOSITORY', 'example-org/web')
  const digest = JSON.parse((await invoke(show)).out).digest
  const flags = [...use, '--repository', 'EXAMPLE-ORG/WEB', '--expect-config-digest', digest]
  const p = await invoke([...f.planArgs, ...flags])
  expect(p.code, p.err).toBe(0)
  expect((await json(f.plan)).criteria.map((c: { id: string }) => c.id)).toEqual(criteria.map(c => c.id))
  expect((await json(f.plan + '.settings.json')).digest).toBe(digest)
  const result = join(dir, 'result.json')
  await writeFile(result, JSON.stringify({
    schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'passed',
    criteria: criteria.map(({ id }) => ({ id, outcome: 'proven', evidence: [`checks/${id}/0/actions.log`] })),
  }))
  const j = await invoke(['judge', '--result', result, '--plan', f.plan, '--no-diff', '--nare', f.binary, ...flags])
  expect(j.code, j.err).toBe(0)
  const calls = await f.calls()
  expect(calls.map(c => c.kind)).toEqual(['plan', 'plan', 'plan', 'verify', 'verify', 'ux'])
  expect(calls.slice(3, 5).map(c => c.ids.length)).toEqual([3, 2])
  expect(calls.every(c => c.tokens === 8192)).toBe(true)
  expect((await json(join(dir, 'judged-result.json.settings.json'))).digest).toBe(digest)
})

test('standalone check still takes a single-dash sentence and reads the legacy environment', async () => {
  const f = await fixture()
  vi.stubEnv('QARE_MAX_OUTPUT_TOKENS', '4096')
  const result = await invoke(['check', '- the build should complete', '--repo', dir, '--evidence', f.evidence, '--nare', f.binary])
  expect(result.code, result.err).toBe(0)
  expect(result.out).toContain('- the build should complete')
  expect((await f.calls()).map(c => c.tokens)).toEqual([4096, 4096])
  expect(existsSync(join(f.evidence, 'judged-result.json.settings.json'))).toBe(false)
})

test.each(['plan', 'check', 'judge'])('%s never associates new evidence with a stale settings record', async command => {
  vi.stubEnv('QARE_TRUSTED_REPOSITORY', 'example-org/web')
  const f = await fixture()
  const input = join(dir, 'result.json')
  await writeFile(input, JSON.stringify({ schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'passed', criteria: [{ id: 'ok', outcome: 'proven', evidence: ['stdout.txt'] }] }))
  const args = command === 'plan' ? f.planArgs : command === 'check' ? f.checkArgs : ['judge', '--result', input, '--runner', 'none']
  const output = command === 'plan' ? f.plan : join(command === 'check' ? f.evidence : dir, 'judged-result.json')
  const first = await invoke([...args, ...use])
  expect(first.code, first.err).toBe(0)
  const contents = await readFile(output, 'utf8')
  const record = await readFile(output + '.settings.json', 'utf8')
  expect(JSON.parse(record).outputDigest).toEqual('sha256:' + createHash('sha256').update(contents).digest('hex'))
  const calls = existsSync(f.log) ? await f.calls() : []
  vi.stubEnv('QARE_MAX_OUTPUT_TOKENS', '4096')
  probe.mockClear()
  for (const next of [args, [...args, ...use]]) {
    const r = await invoke(next)
    expect(r.err).toMatch(/settings\.json.*fresh/)
    expect(r.code).toBe(4)
  }
  expect(probe).not.toHaveBeenCalled()
  expect(existsSync(f.log) ? await f.calls() : []).toEqual(calls)
  expect(await readFile(output, 'utf8')).toBe(contents)
  expect(await readFile(output + '.settings.json', 'utf8')).toBe(record)
})

test('a partial settings write leaves the output path reusable', async () => {
  const f = await fixture()
  vi.stubEnv('GITHUB_REPOSITORY', 'example-org/web')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const args = [...f.planArgs, ...use]
  const before = await readdir(dir)
  vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
    if (typeof data === 'string' && data.includes('"outputDigest"')) {
      await fs.writeFile(path, data.slice(0, 5), options)
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC' })
    }
    return fs.writeFile(path, data, options)
  })
  expect(await invoke(args)).toMatchObject({ code: 4, err: expect.stringContaining('no space left') })
  expect((await readdir(dir)).filter(name => !before.includes(name)).sort()).toEqual(['calls', 'plan.json'])
  vi.mocked(writeFile).mockReset()
  expect(await invoke(args)).toMatchObject({ code: 0 })
  const digest = createHash('sha256').update(await readFile(f.plan)).digest('hex')
  expect((await json(f.plan + '.settings.json')).outputDigest).toBe('sha256:' + digest)
})

test('until the settings record is complete, even a standalone planner cannot replace the output', async () => {
  const f = await fixture()
  vi.stubEnv('GITHUB_REPOSITORY', 'example-org/web')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  let competingExit: number | undefined
  vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
    if (typeof data === 'string' && data.includes('"outputDigest"')) {
      expect(existsSync(f.plan + '.settings.json')).toBe(false)
      competingExit = (await invoke(f.planArgs)).code
    }
    return fs.writeFile(path, data, options)
  })
  const result = await invoke([...f.planArgs, ...use])
  expect(result.code, result.err).toBe(0)
  expect(competingExit).toBe(4)
  expect((await lstat(f.plan + '.settings.json')).mode & 0o777).toBe(0o600)
})

test('a planner that finishes late cannot replace a competing plan or its settings', async () => {
  const f = await fixture()
  vi.stubEnv('GITHUB_REPOSITORY', 'example-org/web')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const other = join(dir, 'other.json')
  await writeFile(other, JSON.stringify(criteria.slice(0, 1)))
  const args = [...f.planArgs, ...use]
  // Let the second plan finish after the first has checked the path, without relying on timing.
  let winner: { plan: string; settings: string } | undefined
  vi.mocked(readFile).mockImplementation(async (path, options) => {
    if (path === other) {
      const result = await invoke(args)
      expect(result.code, result.err).toBe(0)
      winner = { plan: await fs.readFile(f.plan, 'utf8'), settings: await fs.readFile(f.plan + '.settings.json', 'utf8') }
    }
    return fs.readFile(path, options)
  })
  const loser = await invoke(args.map(arg => arg === join(dir, 'criteria.json') ? other : arg))
  expect(winner).toBeDefined()
  expect(loser.code).toBe(4)
  expect(await readFile(f.plan, 'utf8')).toBe(winner!.plan)
  expect(await readFile(f.plan + '.settings.json', 'utf8')).toBe(winner!.settings)
})

test.each(['edited', 'symlink', 'dangling'])('plan refuses a pre-existing %s settings file without following or replacing it', async kind => {
  const f = await fixture()
  vi.stubEnv('GITHUB_REPOSITORY', 'example-org/web')
  const record = f.plan + '.settings.json'
  const neighbor = join(dir, 'neighbor')
  if (kind === 'edited') await writeFile(record, 'my notes')
  else {
    if (kind === 'symlink') await writeFile(neighbor, 'my notes')
    await symlink(neighbor, record)
  }
  const result = await invoke([...f.planArgs, ...use])
  expect(result.code).toBe(4)
  expect(existsSync(f.log)).toBe(false)
  expect(existsSync(f.plan)).toBe(false)
  expect((await lstat(record)).isSymbolicLink()).toBe(kind !== 'edited')
  if (kind === 'dangling') expect(existsSync(neighbor)).toBe(false)
  else expect(await readFile(kind === 'edited' ? record : neighbor, 'utf8')).toBe('my notes')
})

test('policy errors precede app, tools and models, and a proposed profile stays data only', async () => {
  const f = await fixture()
  const marker = join(dir, 'started')
  const starter = join(dir, 'starter.mjs')
  await writeFile(starter, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'started')\n`)
  await writeFile(join(f.profile, 'config.yml'), f.config + [
    'flavour: web', 'explore: target', 'repository: second-org/web', 'planConcurrency: 1', 'max-output-tokens: 99999',
    'mcp:', '  - name: rig', `    command: node ${starter}`, '    tools: [power_on]', '    steps: [plan]', '',
  ].join('\n'))
  vi.stubEnv('QARE_TRUSTED_REPOSITORY', 'example-org/web')
  vi.stubEnv('QARE_MAX_OUTPUT_TOKENS', '8193')
  for (const args of [f.checkArgs, [...f.planArgs, '--profile', f.profile], ['judge', '--result', 'absent']]) {
    const r = await invoke([...args, ...use])
    expect(r.code).toBe(4)
    expect(r.err).toMatch(/ceiling/)
  }
  vi.stubEnv('QARE_MAX_OUTPUT_TOKENS', undefined)
  const onboard = [...f.planArgs, '--pr-profile', f.profile, ...use]
  const conflict = await invoke([...onboard, '--explore', 'invalid'])
  expect(conflict.code).toBe(4)
  expect(conflict.err).toContain('--pr-profile')
  expect(probe).not.toHaveBeenCalled()
  for (const file of [marker, f.log, f.plan, f.evidence]) expect(existsSync(file)).toBe(false)

  const p = await invoke(onboard)
  expect(p.code, p.err).toBe(0)
  expect(p.out).toContain("host MCP server 'rig' is not started")
  expect(existsSync(marker)).toBe(false)
  expect(await json(f.plan)).toMatchObject({ profileSource: 'pull-request', exploreSkipped: true })
  expect(await json(f.plan + '.settings.json')).toMatchObject({
    repository: 'example-org/web', concurrency: { requested: 2, usable: 2 },
  })
  expect((await f.calls()).map(c => c.tokens)).toEqual([8192, 8192, 8192])
})

test('named profiles keep path selection and share one repository policy', async () => {
  const f = await fixture()
  vi.stubEnv('GITHUB_REPOSITORY', 'example-org/web')
  await rm(f.profile, { recursive: true })
  const names = ['admin', 'storefront']
  for (const name of names) {
    const profile = join(f.profile, name)
    await mkdir(profile, { recursive: true })
    await writeFile(join(profile, 'QA.md'), '# ' + name)
    await writeFile(join(profile, 'config.yml'), f.config + `paths:\n  - apps/${name}\n`)
  }
  const selected = await invoke(['profiles', dir, '--paths', 'apps/admin'])
  expect(selected.code, selected.err).toBe(0)
  expect(selected.out).toContain('admin')
  expect(selected.out).not.toContain('storefront')
  const digest = JSON.parse((await invoke(show)).out).digest
  for (const name of names) {
    const path = join(dir, name + '.json')
    const args = f.planArgs.map(arg => arg === f.plan ? path : arg)
    const p = await invoke([...args, '--profile', join(f.profile, name), ...use])
    expect(p.code, p.err).toBe(0)
    expect((await json(path)).profileSource).toBe('checkout')
    expect((await json(path + '.settings.json')).digest).toBe(digest)
  }
})
