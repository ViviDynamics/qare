import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serializeLedger, type LedgerEntry } from '@qare/core'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { main } from '../src/index.js'

let repo: string
let evidence: string
const url = ['http:', '//target.test'].join('')
const entry: LedgerEntry = {
  criterion: 'sign-in', text: 'Valid sign-in', status: 'active',
  source: [url + '/pr/1'], proof: 'flow', checks: ['suite:smoke'],
}

beforeEach(async () => {
  for (const key of Object.keys(process.env)) if (/_API_KEY$/i.test(key)) vi.stubEnv(key, undefined)
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
    'QARE_APP_TOKEN', 'QARE_GITHUB_TOKEN', 'QARE_MODEL_KEY', 'QARE_APP_PRIVATE_KEY', 'NARE_TOKEN'])
    vi.stubEnv(key, undefined)
  repo = await mkdtemp(join(tmpdir(), 'qare-rehearsal-test-'))
  evidence = join(repo, 'artifacts')
  await mkdir(join(repo, '.qa'))
  await writeFile(join(repo, '.qa/QA.md'), 'Test mode only.\n')
  await writeFile(join(repo, '.qa/config.yml'), [
    'target:', '  url: ' + url, '  health:', '    http: ' + url + '/up', '    timeout: 1s',
    'suites:', '  - name: smoke', '    kind: command', '    command: node smoke.cjs',
  ].join('\n'))
  await writeFile(join(repo, 'smoke.cjs'), "require('node:fs').appendFileSync('ran', 'x'); console.log('smoke OK')")
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(repo, { recursive: true, force: true })
})

async function rehearse(...args: string[]) {
  const output: string[] = []
  const writer = { write: (chunk: string) => output.push(chunk) }
  const code = await main(['rehearse', repo, '--evidence', evidence, ...args], writer, writer, {
    probe: async () => ({ ok: true }), pollIntervalMs: 1,
  })
  return { code, log: output.join('') }
}

test('rehearsal runs a real suite without a ledger and names fresh local evidence', async () => {
  const { code, log } = await rehearse('--suite', 'smoke')
  expect(code, log).toBe(0)
  expect(log).toContain(evidence)
  expect(log).toMatch(/uncontained/)
  expect(log).toMatch(/nothing published/i)
  expect(await readFile(join(repo, 'ran'), 'utf8')).toBe('x')
  const result = JSON.parse(await readFile(join(evidence, 'result.json'), 'utf8'))
  expect(result.verdict).toBe('passed')
  const suite = result.criteria[0].evidence.find((file: string) => file.endsWith('suite.txt'))
  expect(JSON.parse(await readFile(join(evidence, suite), 'utf8')).suite).toBe('smoke')
  expect(existsSync(join(repo, '.qa/ledger.json'))).toBe(false)
  expect((await rehearse('--suite', 'smoke')).code).toBe(4)
  expect(await readFile(join(repo, 'ran'), 'utf8')).toBe('x')
})

test('rehearsal executes only active ledger criteria and never records a pass', async () => {
  const path = join(repo, '.qa/ledger.json')
  const ledger = serializeLedger([entry, { ...entry, criterion: 'draft', status: 'proposed' }])
  await writeFile(path, ledger)
  const { code, log } = await rehearse()
  expect(code, log).toBe(0)
  expect(log).toContain('sign-in')
  expect(log).not.toContain('draft')
  expect(await readFile(path, 'utf8')).toBe(ledger)
  expect(await readFile(join(repo, 'ran'), 'utf8')).toBe('x')
})

test('a failing rehearsal keeps evidence and returns the failure', async () => {
  await writeFile(join(repo, 'smoke.cjs'), 'process.exit(1)')
  const { code, log } = await rehearse('--suite', 'smoke')
  expect(code, log).toBe(1)
  expect(log).toContain('failed')
  expect(JSON.parse(await readFile(join(evidence, 'result.json'), 'utf8')).verdict).toBe('failed')
})

test('an unverified active criterion prevents a successful rehearsal', async () => {
  await writeFile(join(repo, '.qa/ledger.json'), serializeLedger([entry, { ...entry, criterion: 'other', checks: [] }]))
  const { code, log } = await rehearse()
  expect(code, log).toBe(2)
  expect(log).toContain('unverified')
  expect(log).toContain('other')
})

test('an empty ledger, a missing selection and publication options cannot certify a rehearsal', async () => {
  for (const args of [[], ['--suite'], ['--suite', 'missing'], ['--suite', 'smoke', '--post', 'github'],
    ['--suite', 'smoke', '--suite', 'other'], ['--file-issues', 'a/b']]) {
    const { code, log } = await rehearse(...args)
    expect(code, log).toBe(4)
    expect(log).not.toContain('passed')
  }
  expect(existsSync(join(repo, 'ran'))).toBe(false)
  expect(existsSync(evidence)).toBe(false)
})

test.each(['GITHUB_TOKEN', 'GH_TOKEN', 'QARE_MODEL_KEY', 'OPENAI_API_KEY'])('refuses rehearsal with %s before running the checkout', async (key) => {
  vi.stubEnv(key, 'never-print-this')
  const { code, log } = await rehearse('--suite', 'smoke')
  expect(code).toBe(4)
  expect(log).toMatch(/credential/i)
  expect(log).not.toContain('never-print-this')
  expect(existsSync(join(repo, 'ran'))).toBe(false)
})

test('rehearsal reports stack egress separately and cannot certify missing suite evidence', async () => {
  const { rehearsalSummary } = await import('../src/rehearse.js')
  const { criteriaSubsetPlan } = await import('@qare/core')
  const plan = criteriaSubsetPlan([{ id: 'sign-in', text: 'Valid sign-in', suites: ['smoke'] }])
  const result = {
    schemaVersion: '1', verdict: 'passed' as const,
    criteria: [{ id: 'sign-in', outcome: 'proven' as const, evidence: ['checks/sign-in/0/suite.txt'] }],
  }
  const lines: string[] = []
  const writer = { write: (chunk: string) => lines.push(chunk) }
  expect(rehearsalSummary(plan, {
    ...result, egress: { containment: 'uncontained', reason: 'no relay image' },
  }, writer, writer)).toBe(0)
  expect(lines.join('')).toContain('Stack network uncontained')
  expect(lines.join('')).toContain('no relay image')
  lines.length = 0
  expect(rehearsalSummary(plan, {
    ...result, verdict: 'refused', egress: { containment: 'contained', undeclared: ['updates.example.test'] },
  }, writer, writer)).toBe(3)
  expect(lines.join('')).toContain('updates.example.test')
  result.criteria[0]!.evidence = []
  expect(rehearsalSummary(plan, result, writer, writer)).toBe(2)
  expect(rehearsalSummary(plan, { ...result, criteria: [] }, writer, writer)).toBe(2)
  expect(lines.join('')).not.toContain('passed')
})
