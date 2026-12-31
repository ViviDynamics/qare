import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, test, vi } from 'vitest'
import {
  judgeExecuted, planRun, resolveOrganizationSettings, reviewJudged, RESULT_SCHEMA_VERSION,
  type AgentRunner, type PlanInputs, type RunResult,
} from '../src/index.js'

const catalog = readFileSync(new URL('../../../examples/organizations.yaml', import.meta.url), 'utf8')
const criteria = Array.from({ length: 5 }, (_, i) => ({ id: 'c' + i, text: `item ${i} is visible` }))
const endpoint = ['http:', '//127.0.0.1:1'].join('')
const web = resolveOrganizationSettings({ catalog, repository: 'example-org/web' })
const worker = resolveOrganizationSettings({ catalog, repository: 'example-org/worker' })

afterEach(() => vi.unstubAllEnvs())

function planner() {
  const batches: string[][] = []
  const limits: number[] = []
  let current = 0
  let peak = 0
  const runner: AgentRunner = {
    async run({ prompt, budget }) {
      const ids = [...prompt.matchAll(/^- (c\d+): /gm)].map(m => m[1]!)
      batches.push(ids)
      limits.push(budget!.maxOutputTokens)
      peak = Math.max(peak, ++current)
      await setImmediate()
      current--
      const planned = criteria.filter(c => ids.includes(c.id)).map(c => ({
        ...c, checks: [{ kind: 'command', name: c.id, command: 'node --version' }],
      }))
      return { status: 'completed', stopReason: 'end_turn', output: JSON.stringify({ schemaVersion: '1', criteria: planned }), usage: { inputTokens: 1, outputTokens: 1 } }
    },
  }
  return { runner, batches, limits, peak: () => peak }
}

async function run(inputs: Partial<PlanInputs>, limit: number, requested = 2) {
  const p = planner()
  const capacity = vi.fn()
  const plan = await planRun(p.runner, { criteria, organization: web, ...inputs, onConcurrency: capacity })
  expect(plan.criteria.map(c => c.id)).toEqual(criteria.map(c => c.id))
  expect(p.batches).toEqual([['c0', 'c1'], ['c2', 'c3'], ['c4']])
  expect(p.limits).toEqual([8192, 8192, 8192])
  expect(p.peak()).toBe(limit)
  expect(capacity).toHaveBeenCalledExactlyOnceWith({ requested, usable: limit })
}

test('concurrent callers keep independent workers, batches, order and budgets after resolution', async () => {
  vi.stubEnv('QARE_MAX_OUTPUT_TOKENS', 'invalid')
  vi.stubEnv('QARE_PLAN_CONCURRENCY', 'invalid')
  vi.stubEnv('QARE_PLAN_BATCH_SIZE', 'invalid')
  await Promise.all([run({}, 2), run({ organization: worker }, 1, 1)])
  expect(process.env.QARE_PLAN_CONCURRENCY).toBe('invalid')
})

test('MCP and exploration sessions each serialize batches and report the usable concurrency', async () => {
  await run({ exploration: { endpoint } }, 1)
  await run({ mcp: { endpoint, servers: [{ name: 'browser', tools: [{ name: 'navigate' }] }] } }, 1)
})

test('legacy planner arguments cannot override resolved policy', async () => {
  const p = planner()
  for (const extra of [{ batchSize: 1 }, { concurrency: 3 }])
    await expect(planRun(p.runner, { criteria, organization: web, ...extra })).rejects.toThrow(/overrides/)
  expect(p.batches).toHaveLength(0)
})

test('the verifier groups 3 and 2, and the advisory gets the same frozen budget without changing a verdict', async () => {
  vi.stubEnv('QARE_MAX_OUTPUT_TOKENS', 'invalid')
  vi.stubEnv('QARE_VERIFY_BATCH_SIZE', 'invalid')
  const texts = Object.fromEntries(criteria.map(c => [c.id, c.text]))
  const executed: RunResult = {
    schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'passed',
    criteria: criteria.map(({ id }) => ({ id, outcome: 'proven', evidence: [`checks/${id}/0/actions.log`] })),
  }
  const calls: { ids: string[]; tokens: number }[] = []
  const runner: AgentRunner = {
    async run({ prompt, budget }) {
      const ids = prompt.includes('qare UX reviewer') ? ['ux'] :
        JSON.parse(prompt.slice(prompt.indexOf('\n\n') + 2)).criteria.map((c: { criterionId: string }) => c.criterionId)
      calls.push({ ids, tokens: budget!.maxOutputTokens })
      return { status: 'completed', stopReason: 'end_turn', output: '{"findings":[]}', usage: { inputTokens: 1, outputTokens: 1 } }
    },
  }
  const { result } = await judgeExecuted(executed, { texts, diff: '', organization: web, verifier: runner })
  const reviewed = await reviewJudged(result, { texts, organization: web, reviewer: runner })
  expect(reviewed.verdict).toBe('passed')
  expect(reviewed.advisory?.status).toBe('reviewed')
  expect(calls).toEqual([
    { ids: ['c0', 'c1', 'c2'], tokens: 8192 }, { ids: ['c3', 'c4'], tokens: 8192 }, { ids: ['ux'], tokens: 8192 },
  ])
})
