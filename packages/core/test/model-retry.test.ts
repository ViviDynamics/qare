import { afterEach, beforeEach, expect, test } from 'vitest'

import {
  FakeAgentRunner,
  MAX_OUTPUT_TOKENS_ENV,
  NareRunnerError,
  PLAN_BATCH_SIZE_ENV,
  VERIFY_BATCH_SIZE_ENV,
  failureClass,
  modelRetryLines,
  planRun,
  runUxReview,
  runVerifier,
  stoppedRunFailure,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentRunner,
  type CriterionVerdict,
  type ModelRetry,
  type VerifierInputs,
} from '../src/index.js'

// #545: a model call that failed for a passing reason left every criterion
// it was asked about unverified, and nothing tried again. nare owns the
// transport retry and the schema correction (CONSTITUTION §1): it resends a
// request after a 429, a gateway status, a closed connection, a read timeout
// or a dropped stream, never after a 401 or 403, and asks again once for an
// answer that broke its schema. qare splits a verifier batch cut off at its
// budget, once, writes every retry to the log by class, and counts what each
// try cost. These tests inject each failure class at the runner seam; the
// real nare is driven through the same classes in scripts/nare-compat.mjs.

const IDS = ['c1', 'c2', 'c3', 'c4']
const VERDICTS: CriterionVerdict[] = IDS.map((criterionId) => ({ criterionId, outcome: 'proven', regression: false, reason: '' }))

function inputs(ids = IDS, extra: Partial<VerifierInputs> = {}): VerifierInputs {
  return {
    instructions: 'Judge the evidence.',
    criteria: VERDICTS.filter((verdict) => ids.includes(verdict.criterionId)).map((verdict) => ({ ...verdict })),
    claims: ids.map((criterionId) => ({ criterionId, text: `criterion ${criterionId} holds`, evidence: [`checks/${criterionId}/0/stdout.txt`] })),
    diff: 'diff --git a/app.rb b/app.rb',
    ...extra,
  }
}

/** The criterion ids a verifier request asks about, read from its payload. */
function asked(request: AgentRunRequest): string[] {
  const payload = JSON.parse(request.prompt.slice(request.prompt.indexOf('\n\n') + 2)) as { criteria: Array<{ criterionId: string }> }
  return [...new Set(payload.criteria.map((claim) => claim.criterionId))]
}

function answered(findings: unknown[], extra: Partial<AgentRunResult> = {}): AgentRunResult {
  return { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 }, output: JSON.stringify({ findings }), ...extra }
}

const CUT_OFF: AgentRunResult = { status: 'failed', stopReason: 'max_tokens', usage: { inputTokens: 100, outputTokens: 512 }, output: undefined }

/** A failed run as nare reports one that failed for good: its record, and the provider's words in `error`. */
function failed(failure: AgentRunResult['failure'], retries: ModelRetry[] = []): AgentRunResult {
  return {
    status: 'failed',
    stopReason: 'error',
    usage: { inputTokens: 0, outputTokens: 0 },
    output: undefined,
    error: 'ProviderStatusError: chat completion failed: {"error":"the provider own words"}',
    ...(failure === undefined ? {} : { failure }),
    ...(retries.length === 0 ? {} : { retries }),
  }
}

const transport = (attempt: number, of: number, reason: string, status?: number): ModelRetry => ({
  kind: 'transport',
  reason,
  ...(status === undefined ? {} : { status }),
  attempt,
  of,
  waitSeconds: 2 ** attempt,
})

class AnsweringRunner implements AgentRunner {
  readonly requests: AgentRunRequest[] = []
  constructor(private readonly answer: (ids: string[], call: number) => AgentRunResult | Promise<AgentRunResult>) {}
  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    this.requests.push(request)
    return this.answer(asked(request), this.requests.length)
  }
}

const outcomes = (verdicts: CriterionVerdict[]): Record<string, string> => Object.fromEntries(verdicts.map((verdict) => [verdict.criterionId, verdict.outcome]))
const reasons = (verdicts: CriterionVerdict[]): Record<string, string> => Object.fromEntries(verdicts.map((verdict) => [verdict.criterionId, verdict.reason]))

let before: Record<string, string | undefined>
beforeEach(() => {
  before = Object.fromEntries([VERIFY_BATCH_SIZE_ENV, PLAN_BATCH_SIZE_ENV, MAX_OUTPUT_TOKENS_ENV].map((name) => [name, process.env[name]]))
  for (const name of Object.keys(before)) delete process.env[name]
})
afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

// Criterion 3: a cut-off batch is asked again as two smaller batches, once.

test('a verifier batch cut off at max_tokens is asked again once as two halves, and each half decides its own criteria (#545)', async () => {
  const runner = new AnsweringRunner((ids) =>
    ids.length === 4 ? CUT_OFF : answered(ids.includes('c3') ? [{ criterionId: 'c3', problem: 'the suite skipped it' }] : []),
  )
  const logged: string[] = []

  const { verdicts, usage } = await runVerifier(runner, inputs(IDS, { batchSize: 4 }), {}, (line) => logged.push(line))

  expect(runner.requests.map(asked)).toEqual([['c1', 'c2', 'c3', 'c4'], ['c1', 'c2'], ['c3', 'c4']])
  expect(outcomes(verdicts)).toEqual({ c1: 'proven', c2: 'proven', c3: 'unverified', c4: 'proven' })
  expect(reasons(verdicts).c3).toBe('verifier: the suite skipped it')
  // The retry is in the log with its class.
  expect(logged).toEqual(['verifier: c1, c2, c3, c4: the turn was cut off at max_tokens, so it is asked again once as two batches (c1, c2) and (c3, c4)'])
  // Criterion 5: the cut-off turn's tokens count with the halves' (#51).
  expect(usage).toEqual({ inputTokens: 300, outputTokens: 532 })
})

test('a half cut off again is not split again: its criteria are unverified with the reason, and the other half stands (#545)', async () => {
  const runner = new AnsweringRunner((ids) => (ids.includes('c1') ? CUT_OFF : answered([])))

  const { verdicts, usage } = await runVerifier(runner, inputs(IDS, { batchSize: 4 }))

  // Three turns: the batch, then each half once. c1's half is never split again.
  expect(runner.requests.map(asked)).toEqual([['c1', 'c2', 'c3', 'c4'], ['c1', 'c2'], ['c3', 'c4']])
  expect(outcomes(verdicts)).toEqual({ c1: 'unverified', c2: 'unverified', c3: 'proven', c4: 'proven' })
  expect(reasons(verdicts).c1).toMatch(/^verifier did not answer: the run stopped \(max_tokens.*; this turn was already the second try, as half of a batch cut off the same way/)
  expect(reasons(verdicts).c2).toBe(reasons(verdicts).c1)
  expect(usage).toEqual({ inputTokens: 300, outputTokens: 1034 })
})

test('an odd batch splits with the larger half first, and a base claim stays in the turn of its criterion (#545)', async () => {
  const runner = new AnsweringRunner((ids) => (ids.length === 3 ? CUT_OFF : answered([])))
  const base = inputs(['c1', 'c2', 'c3'], { batchSize: 3 })
  base.claims.push({ criterionId: 'c2', side: 'base', text: 'criterion c2 holds', evidence: ['base/checks/c2/0/stdout.txt'] })

  const { verdicts, baseHeld } = await runVerifier(runner, base)

  expect(runner.requests.map(asked)).toEqual([['c1', 'c2', 'c3'], ['c1', 'c2'], ['c3']])
  const sides = (JSON.parse(runner.requests[1]!.prompt.slice(runner.requests[1]!.prompt.indexOf('\n\n') + 2)) as { criteria: Array<{ criterionId: string; side?: string }> }).criteria
  expect(sides).toEqual([expect.objectContaining({ criterionId: 'c1' }), expect.objectContaining({ criterionId: 'c2' }), expect.objectContaining({ criterionId: 'c2', side: 'base' })])
  expect(outcomes(verdicts)).toEqual({ c1: 'proven', c2: 'proven', c3: 'proven' })
  expect(baseHeld.size).toBe(0)
})

test('a batch of one criterion cut off at max_tokens has nothing smaller to ask, so it is asked once (#545)', async () => {
  const runner = new AnsweringRunner(() => CUT_OFF)

  const { verdicts } = await runVerifier(runner, inputs(['c1'], { batchSize: 4 }))

  expect(runner.requests).toHaveLength(1)
  expect(outcomes(verdicts)).toEqual({ c1: 'unverified' })
  expect(reasons(verdicts).c1).not.toContain('second try')
})

// Criteria 1 and 2: nare tried a passing failure again inside the call, and
// qare names the class when it still failed. It never asks again itself.

test.each([
  ['HTTP 429, retried until nare gave up', { reason: 'status', status: 429, transient: true, attempts: 4 }, 'HTTP 429, after 4 attempts'],
  ['a gateway status', { reason: 'status', status: 503, transient: true, attempts: 4 }, 'HTTP 503, after 4 attempts'],
  ['a closed connection', { reason: 'connection', transient: true, attempts: 4 }, 'connection, after 4 attempts'],
  ['a read timeout', { reason: 'timeout', transient: true, attempts: 4 }, 'timeout, after 4 attempts'],
  ['a dropped stream', { reason: 'stream', transient: true, attempts: 4 }, 'stream, after 4 attempts'],
  ['HTTP 401', { reason: 'status', status: 401, transient: false, attempts: 1 }, 'HTTP 401, not retried'],
  ['HTTP 403', { reason: 'status', status: 403, transient: false, attempts: 1 }, 'HTTP 403, not retried'],
] as const)('a verifier turn that failed for good on %s is asked once, unverified naming the class, and the provider words go to the log only (#545)', async (_label, failure, named) => {
  const runner = new AnsweringRunner(() => failed({ ...failure }))
  const logged: string[] = []

  const { verdicts } = await runVerifier(runner, inputs(['c1', 'c2'], { batchSize: 2 }), {}, (line) => logged.push(line))

  // nare already retried a passing failure (and never a 401 or 403); qare does not ask again.
  expect(runner.requests).toHaveLength(1)
  expect(outcomes(verdicts)).toEqual({ c1: 'unverified', c2: 'unverified' })
  expect(reasons(verdicts).c1).toBe(`verifier did not answer: the run stopped (error): the model call failed (${named})`)
  expect(JSON.stringify(verdicts)).not.toContain('own words')
  expect(logged.join('\n')).toContain('own words')
})

test("every retry nare made inside a verifier turn is written to the log with its class, and none of the provider's words (#545)", async () => {
  const retries: ModelRetry[] = [
    transport(1, 3, 'status', 429),
    transport(2, 3, 'connection'),
    transport(3, 3, 'timeout'),
    { kind: 'schema', number: 1, codes: ['invalid_json'] },
  ]
  const runner = new AnsweringRunner(() => answered([], { retries, usage: { inputTokens: 200, outputTokens: 20 } }))
  const logged: string[] = []

  const { verdicts, usage } = await runVerifier(runner, inputs(['c1'], { batchSize: 1 }), {}, (line) => logged.push(line))

  expect(outcomes(verdicts)).toEqual({ c1: 'proven' })
  expect(logged).toEqual([
    'verifier: c1: nare resent the model request after a passing failure (HTTP 429), retry 1 of 3 after 2s',
    'verifier: c1: nare resent the model request after a passing failure (connection), retry 2 of 3 after 4s',
    'verifier: c1: nare resent the model request after a passing failure (timeout), retry 3 of 3 after 8s',
    'verifier: c1: nare asked again for an answer that did not satisfy the schema (correction 1: invalid_json)',
  ])
  // The correction's tokens are in nare's usage for the run, so they count (#51).
  expect(usage).toEqual({ inputTokens: 200, outputTokens: 20 })
})

// Criterion 4: an answer that broke its schema was asked for again once, by nare.

test('a verifier turn whose answer still broke its schema after the one correction is unverified naming schema_violation, and is not asked again (#545)', async () => {
  const runner = new AnsweringRunner(() => ({
    status: 'failed',
    stopReason: 'schema_violation',
    usage: { inputTokens: 200, outputTokens: 40 },
    output: undefined,
    retries: [{ kind: 'schema', number: 1, codes: ['invalid_json'] }],
  }))
  const logged: string[] = []

  const { verdicts, usage } = await runVerifier(runner, inputs(['c1', 'c2'], { batchSize: 2 }), {}, (line) => logged.push(line))

  expect(runner.requests).toHaveLength(1)
  expect(reasons(verdicts).c1).toBe('verifier did not answer: the run stopped (schema_violation, the answer did not satisfy its schema after nare asked again once naming the error)')
  expect(logged).toContain('verifier: c1, c2: nare asked again for an answer that did not satisfy the schema (correction 1: invalid_json)')
  expect(usage).toEqual({ inputTokens: 200, outputTokens: 40 })
})

test('a verifier call that threw is not asked again: nare already had its retries inside it (#545)', async () => {
  const runner = new AnsweringRunner(() => {
    throw new NareRunnerError('nare exited 1 without a result line; its output cannot be read as an outcome', 'noAnswer')
  })

  const { verdicts } = await runVerifier(runner, inputs(['c1', 'c2'], { batchSize: 2 }))

  expect(runner.requests).toHaveLength(1)
  expect(reasons(verdicts).c1).toBe('verifier did not answer: the model call returned no answer')
})

// Criterion 6: no retry turns a failure into a verdict on its own.

test('no retry decides anything: when every try fails, every criterion asked about is unverified, never proven or failed (#545)', async () => {
  let call = 0
  const runner = new AnsweringRunner(() => {
    call += 1
    if (call === 1) return CUT_OFF
    if (call === 2) return failed({ reason: 'status', status: 503, transient: true, attempts: 4 }, [transport(1, 3, 'status', 503)])
    return { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: 'not a findings list' }
  })

  const { verdicts } = await runVerifier(runner, inputs(IDS, { batchSize: 4 }))

  expect(outcomes(verdicts)).toEqual({ c1: 'unverified', c2: 'unverified', c3: 'unverified', c4: 'unverified' })
  expect(reasons(verdicts).c1).toContain('HTTP 503, after 4 attempts')
  expect(reasons(verdicts).c3).toBe('verifier did not answer: its answer was not a findings list')
})

test('a criterion that was not proven is never put to a retry, and keeps its outcome (#545)', async () => {
  const runner = new AnsweringRunner((ids) => (ids.length > 1 ? CUT_OFF : answered([])))
  const base = inputs(IDS, { batchSize: 4 })
  base.criteria = base.criteria.map((criterion) => (criterion.criterionId === 'c4' ? { ...criterion, outcome: 'failed' as const, reason: 'exit 1' } : criterion))
  base.claims = base.claims.filter((claim) => claim.criterionId !== 'c4')

  const { verdicts } = await runVerifier(runner, base)

  expect(runner.requests.map(asked)).toEqual([['c1', 'c2', 'c3'], ['c1', 'c2'], ['c3']])
  expect(outcomes(verdicts)).toEqual({ c1: 'unverified', c2: 'unverified', c3: 'proven', c4: 'failed' })
})

// The class a published reason names, and the log lines, from nare's record.

test('the class of a failed request names its status or kind and whether nare tried it again, and nothing else (#545)', () => {
  expect(failureClass({ reason: 'status', status: 502, transient: true, attempts: 4 })).toBe('HTTP 502, after 4 attempts')
  expect(failureClass({ reason: 'timeout', transient: true, attempts: 1 })).toBe('timeout, after 1 attempt')
  expect(failureClass({ reason: 'status', status: 400, transient: false, attempts: 1 })).toBe('HTTP 400, not retried')
  // A failure nare could not name has no class to add.
  expect(failureClass({ transient: false, attempts: 1 })).toBeUndefined()
  expect(stoppedRunFailure({ stopReason: 'error', failure: { transient: false, attempts: 1 } }).suffix).toBe(': the model call failed')
  expect(stoppedRunFailure({ stopReason: 'error' }).suffix).toBe(': the model call failed')
  expect(modelRetryLines({})).toEqual([])
  expect(modelRetryLines({ retries: [transport(1, 3, 'stream')] })).toEqual(['nare resent the model request after a passing failure (stream), retry 1 of 3 after 2s'])
})

// The planner: nare's retries and its own compact re-ask go to the log.

function planFor(ids: string[]): string {
  return JSON.stringify({
    schemaVersion: '1',
    criteria: ids.map((id) => ({ id, text: `criterion ${id} holds`, checks: [{ kind: 'command', name: `check ${id}`, command: 'node --version' }] })),
  })
}

test('every retry of a planning turn reaches onRetry with its class: nare resends, and the compact re-ask after a cut-off (#545)', async () => {
  const runner = new FakeAgentRunner([
    { ...CUT_OFF, retries: [transport(1, 3, 'status', 429)] },
    { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 }, output: planFor(['c1']), retries: [transport(1, 3, 'connection')] },
  ])
  const lines: string[] = []

  const plan = await planRun(runner, { criteria: [{ id: 'c1', text: 'criterion c1 holds' }], diff: 'diff --git a/a b/a', onRetry: (line) => lines.push(line) })

  expect(plan.criteria.map((criterion) => criterion.id)).toEqual(['c1'])
  expect(lines).toEqual([
    'planning c1: nare resent the model request after a passing failure (HTTP 429), retry 1 of 3 after 2s',
    'planning c1: the turn was cut off at max_tokens, so it is asked again once for a compact plan',
    'planning c1: nare resent the model request after a passing failure (connection), retry 1 of 3 after 2s',
  ])
  // Both turns' tokens count in the plan's cost (#51).
  expect(plan.usage).toEqual({ inputTokens: 200, outputTokens: 522 })
})

test('a planning turn that failed for good names its class, and is not asked again by qare (#545)', async () => {
  const runner = new FakeAgentRunner([failed({ reason: 'status', status: 403, transient: false, attempts: 1 })])

  await expect(planRun(runner, { criteria: [{ id: 'c1', text: 'criterion c1 holds' }], diff: 'diff --git a/a b/a' })).rejects.toThrow(
    'the planning run did not complete (stop reason error), so there is no plan: the model call failed (HTTP 403, not retried)',
  )
  expect(runner.requests).toHaveLength(1)
})

test('the UX review writes each retry nare made to the log, by class (#545)', async () => {
  const screen = 'flows/signup-form/0'
  const runner = new FakeAgentRunner([
    { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify({ findings: [] }), retries: [transport(1, 3, 'status', 502)] },
  ])
  const lines: string[] = []

  await runUxReview(runner, { screens: [{ screen, criterionId: 'signup-form', files: [`${screen}/actions.log`], screenshot: `${screen}/final.png` }], texts: {} }, { log: (line) => lines.push(line) })

  expect(lines).toEqual(['advisory: the UX review: nare resent the model request after a passing failure (HTTP 502), retry 1 of 3 after 2s'])
})
