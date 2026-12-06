import { expect, test } from 'vitest'
import {
  holdUnaskedBase,
  judgeExecuted,
  prepareVerifierInputs,
  renderComment,
  replayRun,
  runVerifier,
  FakeAgentRunner,
  NO_DIFF,
  RESULT_SCHEMA_VERSION,
  VERIFIER_OUTPUT_SCHEMA,
  type Plan,
  type RunResult,
} from '../src/index.js'

// #493: a base-side proven is held to the head's standard. The verifier sees
// the base's evidence for it, a finding makes the base `not-compared` with the
// reason, and only a base proof that survived is named a regression. A base
// finding can never raise the run's verdict: the waiver rule still reads what
// the checks did at both sides.

const answers = (...outputs: unknown[]): FakeAgentRunner =>
  new FakeAgentRunner(
    outputs.map((output) => ({ status: 'completed' as const, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify(output) })),
  )

const TEXT = 'The API answers 422 for a due date of 2026-02-30 and saves nothing.'
const TEXTS = { c1: TEXT }
const DIFF = 'diff --git a/src/tasks.js b/src/tasks.js\n+  if (!validDate(due)) return res.status(422)'

/** A two-sided run: what each side's checks decided for c1. */
function twoSided(head: 'proven' | 'failed' | 'unverified', base: 'proven' | 'failed', waived = false): RunResult {
  const evidence = ['head/checks/c1/0/stdout.txt']
  const baseSide = { outcome: base, evidence: ['base/checks/c1/0/stdout.txt'] }
  const criterion =
    head === 'unverified'
      ? { id: 'c1', outcome: 'unverified' as const, reason: 'the stack did not answer', base: baseSide }
      : head === 'failed'
        ? { id: 'c1', outcome: 'failed' as const, evidence, reason: 'suite unit exited 1', base: baseSide, ...(base === 'proven' ? { regression: true } : {}) }
        : { id: 'c1', outcome: 'proven' as const, evidence, base: baseSide }
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: head === 'proven' ? 'passed' : head === 'failed' ? 'failed' : 'blocked',
    criteria: [criterion],
    base: { ref: 'abc123', status: 'executed' },
    ...(waived ? { waived: [{ criterionId: 'c1', by: 'octocat' }] } : {}),
  }
}

test('a base proven the verifier rejects is not named a regression, and the base is not compared, with the reason (#493)', async () => {
  const verifier = answers({ findings: [{ criterionId: 'c1', side: 'base', problem: 'the base suite holds no test for 2026-02-30' }] })
  const { result, baseChanged } = await judgeExecuted(twoSided('failed', 'proven'), { texts: TEXTS, diff: DIFF, verifier })

  expect(result.verdict).toBe('failed')
  expect(result.criteria[0]).toMatchObject({ id: 'c1', outcome: 'failed' })
  expect(result.criteria[0]).not.toHaveProperty('regression')
  expect(result.criteria[0]?.base).toEqual({
    outcome: 'not-compared',
    reason: 'verifier: the base suite holds no test for 2026-02-30',
    evidence: ['base/checks/c1/0/stdout.txt'],
  })
  expect(baseChanged).toEqual([{ criterionId: 'c1', reason: 'verifier: the base suite holds no test for 2026-02-30' }])
  // The verifier was asked about the base, with the base's evidence and the diff.
  expect(verifier.requests).toHaveLength(1)
  const prompt = verifier.requests[0]?.prompt ?? ''
  expect(prompt).toContain('"side":"base"')
  expect(prompt).toContain('base/checks/c1/0/stdout.txt')
  expect(prompt).not.toContain('head/checks/c1/0/stdout.txt')
  expect(prompt).toContain('validDate')
  const comment = renderComment(result)
  expect(comment).not.toContain('regression: proven at the base')
  expect(comment).toContain('not compared with the base: verifier: the base suite holds no test for 2026-02-30')
})

test('a base proven the verifier supports still labels a head failure a regression (#493)', async () => {
  const verifier = answers({ findings: [] })
  const { result, baseChanged } = await judgeExecuted(twoSided('failed', 'proven'), { texts: TEXTS, diff: DIFF, verifier })

  expect(result.verdict).toBe('failed')
  expect(result.criteria[0]).toMatchObject({ outcome: 'failed', regression: true, base: { outcome: 'proven' } })
  expect(baseChanged).toEqual([])
  expect(renderComment(result)).toContain('regression: proven at the base, failed at the head')
})

test('a criterion proven at both sides is asked about once, its base claim beside its head claim in the same turn (#493)', async () => {
  const verifier = answers({ findings: [{ criterionId: 'c1', side: 'base', problem: 'the base answered 201' }] })
  const { result, judgeUsage } = await judgeExecuted(twoSided('proven', 'proven'), { texts: TEXTS, diff: DIFF, verifier })

  expect(verifier.requests).toHaveLength(1)
  const prompt = verifier.requests[0]?.prompt ?? ''
  expect(prompt).toContain('head/checks/c1/0/stdout.txt')
  expect(prompt).toContain('base/checks/c1/0/stdout.txt')
  expect(judgeUsage).toEqual({ inputTokens: 1, outputTokens: 1 })
  expect(result.criteria[0]).toMatchObject({ outcome: 'proven', base: { outcome: 'not-compared', reason: 'verifier: the base answered 201' } })
  expect(result.verdict).toBe('passed')
})

test('when the verifier leaves the head unverified for thin evidence, the same checks do not stand as proven at the base (#493)', async () => {
  // The finding names no side: it is about the head, and the base was not flagged.
  const verifier = answers({ findings: [{ criterionId: 'c1', problem: 'the unit suite does not show the API answer' }] })
  const { result } = await judgeExecuted(twoSided('proven', 'proven'), { texts: TEXTS, diff: DIFF, verifier })

  expect(verifier.requests).toHaveLength(1)
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: 'verifier: the unit suite does not show the API answer' })
  expect(result.criteria[0]?.base).toMatchObject({
    outcome: 'not-compared',
    reason: 'verifier: the same checks left it unverified at the head: the unit suite does not show the API answer',
  })
})

test('a verifier that does not answer leaves a base proven not compared, so no regression rests on it (#493)', async () => {
  const { result } = await judgeExecuted(twoSided('failed', 'proven'), { texts: TEXTS, diff: DIFF, verifier: new FakeAgentRunner([]) })
  expect(result.verdict).toBe('failed')
  expect(result.criteria[0]).not.toHaveProperty('regression')
  expect(result.criteria[0]?.base).toMatchObject({ outcome: 'not-compared', reason: expect.stringMatching(/^verifier did not answer: /) })
})

test('a waived criterion the base\'s checks passed and the head failed still fails the run when the verifier rejects the base proof (#493)', async () => {
  const verifier = answers({ findings: [{ criterionId: 'c1', side: 'base', problem: 'the base evidence is a passing file with no such test' }] })
  const { result } = await judgeExecuted(twoSided('failed', 'proven', true), { texts: TEXTS, diff: DIFF, verifier })

  // No model output raises a verdict: the waiver does not cover what the checks did at both sides.
  expect(result.verdict).toBe('failed')
  expect(result.criteria[0]).toMatchObject({ outcome: 'failed', base: { outcome: 'not-compared' } })
  expect(result.criteria[0]).not.toHaveProperty('regression')
  expect(result.criteria[0]).toHaveProperty('reason', expect.stringContaining('suite unit exited 1'))
  expect(result.criteria[0]).toHaveProperty('reason', expect.stringContaining('a waiver does not cover a criterion its checks passed at the base and failed at the head'))
  expect(renderComment(result)).toContain('Criteria: 0 proven, 1 failed, 0 unverified.')
})

test('a waived criterion keeps failing the run when the verifier does not answer about its base (#493)', async () => {
  const { result } = await judgeExecuted(twoSided('failed', 'proven', true), { texts: TEXTS, diff: DIFF, verifier: new FakeAgentRunner([]) })
  expect(result.verdict).toBe('failed')
  expect(result.criteria[0]).toMatchObject({ outcome: 'failed' })
})

test('a waived regression the verifier upholds is reported as before: waived, a regression the waiver does not cover (#493)', async () => {
  const { result } = await judgeExecuted(twoSided('failed', 'proven', true), { texts: TEXTS, diff: DIFF, verifier: answers({ findings: [] }) })
  expect(result.verdict).toBe('failed')
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: 'waived by human', regression: true, base: { outcome: 'proven' } })
})

test('with no verifier (--runner none, replay) a base proven stands as its checks decided, as the head does (#493)', async () => {
  const { result } = await judgeExecuted(twoSided('failed', 'proven'), { texts: TEXTS, diff: NO_DIFF })
  expect(result.criteria[0]).toMatchObject({ outcome: 'failed', regression: true, base: { outcome: 'proven' } })
})

test('a base proven whose criterion names a host the run refused is not compared, with or without a verifier (#493)', async () => {
  const executed = twoSided('failed', 'proven')
  executed.base = { ref: 'abc123', status: 'executed', egress: { containment: 'contained', declared: [], undeclared: ['status.uptime.test'] } }
  const texts = { c1: 'The web app pings `status.uptime.test/ping` once a minute.' }
  for (const verifier of [undefined, answers()]) {
    const { result } = await judgeExecuted(executed, { texts, diff: NO_DIFF, ...(verifier === undefined ? {} : { verifier }) })
    expect(result.criteria[0]).not.toHaveProperty('regression')
    expect(result.criteria[0]?.base).toMatchObject({ outcome: 'not-compared', reason: expect.stringContaining('refused: missing stub: status.uptime.test') })
    if (verifier !== undefined) expect(verifier.requests).toHaveLength(0)
  }
})

test('a base proven with no plan text cannot be checked, so it is not compared (#493)', async () => {
  const { result } = await judgeExecuted(twoSided('failed', 'proven'), { texts: {}, diff: DIFF, verifier: answers() })
  expect(result.criteria[0]).not.toHaveProperty('regression')
  expect(result.criteria[0]?.base).toMatchObject({ outcome: 'not-compared', reason: expect.stringContaining('the plan has no text') })
})

test('a base proven beside a head the checks left unverified is asked about too, and a finding takes it away (#493)', async () => {
  const verifier = answers({ findings: [{ criterionId: 'c1', side: 'base', problem: 'nothing shows the 422' }] })
  const { result } = await judgeExecuted(twoSided('unverified', 'proven'), { texts: TEXTS, diff: DIFF, verifier })
  expect(verifier.requests).toHaveLength(1)
  expect(result.criteria[0]?.base).toMatchObject({ outcome: 'not-compared', reason: 'verifier: nothing shows the 422' })
  expect(result.verdict).toBe('blocked')
})

test('a finding with no side, about a criterion asked only at the base, is about the base (#493)', async () => {
  const verifier = answers({ findings: [{ criterionId: 'c1', problem: 'the base answered 201' }] })
  const { result } = await judgeExecuted(twoSided('failed', 'proven'), { texts: TEXTS, diff: DIFF, verifier })
  expect(result.criteria[0]).not.toHaveProperty('regression')
  expect(result.criteria[0]?.base).toMatchObject({ outcome: 'not-compared', reason: 'verifier: the base answered 201' })
})

test('a finding marked for the base never touches the head, and one for the head never the base (#493)', async () => {
  const verifier = answers({ findings: [{ criterionId: 'c1', side: 'head', problem: 'head gap' }] })
  const { result } = await judgeExecuted(twoSided('failed', 'proven'), { texts: TEXTS, diff: DIFF, verifier })
  // The head was not asked (it failed), so a head finding changes nothing, and the base was upheld.
  expect(result.criteria[0]).toMatchObject({ outcome: 'failed', regression: true, base: { outcome: 'proven' } })
})

test('the batch size counts criteria: a criterion\'s head and base claims ride one turn (#493)', async () => {
  const executed: RunResult = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'passed',
    criteria: [
      { id: 'c1', outcome: 'proven', evidence: ['head/a.txt'], base: { outcome: 'proven', evidence: ['base/a.txt'] } },
      { id: 'c2', outcome: 'proven', evidence: ['head/b.txt'], base: { outcome: 'proven', evidence: ['base/b.txt'] } },
    ],
    base: { ref: 'abc123', status: 'executed' },
  }
  const verifier = answers({ findings: [] }, { findings: [] })
  await judgeExecuted(executed, { texts: { c1: 'One.', c2: 'Two.' }, diff: DIFF, verifier })
  expect(verifier.requests).toHaveLength(2)
  expect(verifier.requests[0]?.prompt).toContain('base/a.txt')
  expect(verifier.requests[0]?.prompt).toContain('head/a.txt')
  expect(verifier.requests[0]?.prompt).not.toContain('b.txt')
})

test('the verifier is told what a base claim is only when there is one, and its answer may name the side (#493)', () => {
  const criteria = [{ criterionId: 'c1', outcome: 'proven' as const, regression: false, reason: '' }]
  const oneSided = prepareVerifierInputs({ criteria, texts: TEXTS, evidence: { c1: ['a.txt'] }, diff: DIFF, imageInput: false })
  const twoSidedInputs = prepareVerifierInputs({ criteria, texts: TEXTS, evidence: { c1: ['a.txt'] }, base: { c1: ['base/a.txt'] }, diff: DIFF, imageInput: false })
  expect(oneSided.instructions).not.toMatch(/"side": "base"/)
  expect(twoSidedInputs.instructions).toMatch(/"side": "base"/)
  expect(twoSidedInputs.claims).toEqual([
    { criterionId: 'c1', text: TEXT, evidence: ['a.txt'] },
    { criterionId: 'c1', side: 'base', text: TEXT, evidence: ['base/a.txt'] },
  ])
  expect(VERIFIER_OUTPUT_SCHEMA.properties.findings.items.properties).toHaveProperty('side')
})

test('runVerifier reports the base claims it did not uphold, a batch at a time (#493)', async () => {
  const criteria = [
    { criterionId: 'c1', outcome: 'failed' as const, regression: true, reason: '' },
    { criterionId: 'c2', outcome: 'failed' as const, regression: true, reason: '' },
  ]
  const inputs = prepareVerifierInputs({ criteria, texts: { c1: 'One.', c2: 'Two.' }, evidence: {}, base: { c1: ['base/a.txt'], c2: ['base/b.txt'] }, diff: DIFF, imageInput: false })
  // The first turn answers nothing readable; the second upholds its claim.
  const runner = answers('not json', { findings: [] })
  const { baseHeld } = await runVerifier(runner, { ...inputs, batchSize: 1 })
  expect([...baseHeld]).toEqual([['c1', 'verifier did not answer: its answer was not a findings list']])
})

test('holdUnaskedBase: a base proven the verifier was not asked about is held, saying so (#493)', () => {
  const held = holdUnaskedBase(['asked', 'unasked', 'already'], new Set(['asked']), new Map([['already', 'verifier: thin']]))
  expect([...held]).toEqual([
    ['already', 'verifier: thin'],
    ['unasked', 'the verifier was not asked about the base\'s proof, so nothing checked it'],
  ])
})

test('replay without a model explains a base the stored verdict took away as the verifier\'s doing (#493)', async () => {
  const executed = twoSided('failed', 'proven')
  const { result: stored } = await judgeExecuted(executed, {
    texts: TEXTS,
    diff: DIFF,
    verifier: answers({ findings: [{ criterionId: 'c1', side: 'base', problem: 'no such test at the base' }] }),
  })
  const plan = { schemaVersion: 1, criteria: [{ id: 'c1', text: TEXT, checks: [] }] } as unknown as Plan
  const report = await replayRun({ plan, executed, stored: { bytes: `${JSON.stringify(stored, null, 2)}\n`, result: stored } })
  expect(report.identical).toBe(false)
  expect(report.differences).toContainEqual({ criterionId: 'c1', field: 'base', stored: 'not-compared', replayed: 'proven' })
  expect(report.explanation).toMatch(/verifier model/)
})
