import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { FakeAgentRunner, fingerprintPlan, jobFromPlan, parseJob, parsePlan, planRun, runJob, shardCriteria, validateProfileConfig, type AgentRunResult } from '../src/index.js'

const host = ['http:', '//127.0.0.1:{{run.app_port}}'].join('')
const config = {
  app: { boot: { compose: 'compose.yaml', service: 'web' }, health: { http: host + '/up', timeout: '10s' }, seed: { command: 'true' } },
  stubs: [], visual: { widths: [], themes: [] }, suites: [],
}
const range = { first: '+12025550100', last: '+12025550199' }
const sms = { range, source: { kind: 'catcher', url: host + '/sms' } }
const check = { kind: 'sms', name: 'signin', body: 'Your code', code: {}, timeoutMs: 5000, singleUse: true }
const criterion = { id: 'signin', text: 'The app sends a sign-in code by text.' }
const context = { id: 'demo', post: 'none' as const, repoPath: '.', headRef: 'head', baseRef: 'base', evidenceDir: 'out', profile: { path: '.qa' } }
const plan = (item = check) => ({ schemaVersion: '1', criteria: [{ ...criterion, checks: [item] }] })

test('only a Compose app can declare the SMS catcher on its own port and a bounded number range', () => {
  expect(validateProfileConfig({ ...config, sms }).sms).toEqual(sms)
  for (const item of [
    { ...sms, range: { first: range.last, last: range.first } },
    { ...sms, range: { ...range, last: '+12025570199' } },
    { ...sms, source: { ...sms.source, kind: 'provider' } },
    ...[host + '/..', host + '/sms?key=x', host + '@other.test', host.replace('127.0.0.1', 'other.test'), host.replace('{{run.app_port}}', '3000')]
      .map(url => ({ ...sms, source: { kind: 'catcher', url } })),
  ]) expect(() => validateProfileConfig({ ...config, sms: item })).toThrow(/sms/)
  for (const target of ['target', 'targets', 'client'])
    expect(() => validateProfileConfig({ ...config, sms, [target]: {} })).toThrow(/sms/)
})

test('SMS matchers survive plan locks and jobs, while the recipient always belongs to this run', () => {
  const parsed = parsePlan(plan())
  expect(jobFromPlan(parsed, context).job.criteria[0]?.checks).toEqual([check])
  for (const patch of [{ body: 'different' }, { singleUse: false }, { timeoutMs: 1 }, { code: { pattern: 'PIN (.+)' } }])
    expect(fingerprintPlan(parsePlan(plan({ ...check, ...patch })))).not.toBe(fingerprintPlan(parsed))
  for (const patch of [{ body: '' }, { to: range.last }, { address: range.first }, { code: { pattern: '(' } }, { singleUse: 1 }, { timeoutMs: -1 }, { name: 'dot.name' }]) {
    const raw = { ...check, ...patch }
    expect(() => parsePlan({ schemaVersion: '1', criteria: [{ ...criterion, checks: [raw] }] })).toThrow()
    expect(() => parseJob({ ...context, criteria: [{ ...criterion, checks: [raw] }] })).toThrow()
  }
})

test('a deployed target cannot read a real SMS provider through the catcher', () => {
  const url = ['https:', '//editor.example.test'].join('')
  const target = { url, health: { http: '/up', timeout: '1s' } }
  expect(validateProfileConfig({ target }).target?.url).toBe(url)
  const provider = { range, source: { kind: 'provider', url } }
  expect(() => validateProfileConfig({ target, sms: provider })).toThrow(/only a Compose app/)
  expect(() => validateProfileConfig({ ...config, sms: provider })).toThrow(/app loopback port/)
})

describe('SMS senders', () => {
  test('readers and consumers follow the send in plan order across workers', () => {
    const criteria = ['send {{run.sms_number}}', 'wait', 'enter {{sms.signin.code}}', 'open {{sms.signin.link}}', 'independent'].map((run, i) =>
      ({ id: 'item' + i, text: run, checks: [run === 'wait' ? check : { kind: 'command', run }] }))
    const lanes = shardCriteria(parseJob({ ...context, criteria }).criteria, 3, new Set())
    expect(lanes.sequential.map(x => x.index)).toEqual([0, 1, 2, 3])
    expect(lanes.shared.flat()).toEqual([4])
  })

  test('the suite that sends to the leased number stays ordered even when the plan names only the suite', () => {
    const job = parseJob({ ...context, criteria: [{ ...criterion, checks: [{ kind: 'flow', suite: 'send' }] }] })
    const suites = [{ name: 'send', kind: 'flow' as const, command: 'send {{run.sms_number}}' }]
    expect(shardCriteria(job.criteria, 3, new Set(), suites).sequential).toEqual([{ index: 0, ownBoot: false }])
  })
})

test('the planner only offers SMS on a profile that declares its catcher', async () => {
  const completed = (output: unknown): AgentRunResult => ({ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify(output) })
  const inputs = { criteria: [criterion], diff: 'diff --git a/app b/app', qaMd: 'Issue a sign-in code by text.' }
  const runner = new FakeAgentRunner([completed(plan())])
  const out = await planRun(runner, { ...inputs, sms: { catcher: true } })
  expect(out.criteria[0]).toMatchObject({ checks: [check] })
  expect(runner.requests[0]?.prompt).toContain('{{run.sms_number}}')
  expect(runner.requests[0]?.prompt).toContain('{{sms.signin.code}}')
  expect(runner.requests[0]?.outputSchema).toContain('"sms"')
  const without = new FakeAgentRunner([completed(plan()), completed({ schemaVersion: '1', criteria: [{ ...criterion, unplannable: 'No catcher' }] })])
  await planRun(without, inputs)
  expect(without.requests[0]?.prompt).not.toContain('{{run.sms_number}}')
  expect(without.requests[1]?.prompt).toContain('SMS catcher')
})

test('a forward, ambiguous, wrong-field or undeclared SMS reference is refused before boot', async () => {
  const read = { kind: 'command', run: 'echo {{sms.signin.code}}' }
  for (const checks of [[read, check], [check, check, read], [{ ...check, code: undefined }, read], [check, { ...read, run: 'echo {{sms.signin.body}}' }]]) {
    const dir = await mkdtemp(join(tmpdir(), 'sms-plan-'))
    let booted = false
    try {
      const job = parseJob({ ...context, criteria: [{ ...criterion, checks }] })
      const { result } = await runJob({ ...job, profile: { inline: validateProfileConfig({ ...config, sms }) }, repoPath: dir, evidenceDir: join(dir, 'out') }, {
        runCompose: async () => { booted = true; return { code: 1, stdout: '', stderr: '' } },
      })
      expect(booted).toBe(false)
      expect(result.verdict).toBe('refused')
      expect(JSON.stringify(result)).toMatch(/(no sms check|earlier sms checks|no code section|unknown artefact)/i)
    } finally { await rm(dir, { recursive: true, force: true }) }
  }
})
