import { describe, expect, test } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FakeAgentRunner,
  MODEL_FAILURES,
  NO_DIFF,
  NareRunnerError,
  PlanStepError,
  RESULT_SCHEMA_VERSION,
  checkCriteria,
  judgeExecuted,
  modelCallFailure,
  planRun,
  renderComment,
  reviewJudged,
  runUxReview,
  runVerifier,
  type AgentRunResult,
  type AgentRunner,
  type PlanBatchReport,
  type RunResult,
} from '../src/index.js'

// What a model proxy says when a call fails names the model and the proxy
// (#469). Invented placeholders: neither may ever reach a published field.
const MODEL = 'example-model-7b'
// Joined, so the offline scanner (runner.test.ts) does not read it as a network call.
const PROXY = ['https:', '//proxy.example.test/v1/chat/completions'].join('')
const PROVIDER_ERROR = `HTTP 502 from ${PROXY}: model ${MODEL} is overloaded`

function leaks(text: string): string[] {
  return [MODEL, PROXY, 'proxy.example.test'].filter((secret) => text.includes(secret))
}

const failedRun: AgentRunResult = {
  status: 'failed',
  stopReason: 'error',
  usage: { inputTokens: 3, outputTokens: 0 },
  output: undefined,
  error: PROVIDER_ERROR,
}

function throwing(error: Error): AgentRunner {
  return {
    run: async () => {
      throw error
    },
  }
}

const executed: RunResult = {
  schemaVersion: RESULT_SCHEMA_VERSION,
  verdict: 'passed',
  criteria: [{ id: 'c1', outcome: 'proven', evidence: ['checks/c1/0/stdout.txt'] }],
}

describe('the judge publishes a fixed failure class, never the provider text (#469)', () => {
  const runners: [string, () => AgentRunner, string][] = [
    ['a run that ended with the provider error', () => new FakeAgentRunner([failedRun]), `the run stopped (error): ${MODEL_FAILURES.failed}`],
    ['a runner that throws the provider error', () => throwing(new Error(PROVIDER_ERROR)), MODEL_FAILURES.failed],
    ['nare that could not start, quoting its stderr', () => throwing(new NareRunnerError(`nare exited 2: the run never started, so nothing was judged. ${PROVIDER_ERROR}`, 'notStarted')), MODEL_FAILURES.notStarted],
  ]
  for (const [name, runner, reason] of runners)
    test(`${name}: neither the model nor the proxy is in the result or the comment, and the log keeps both`, async () => {
      const logged: string[] = []
      const { result } = await judgeExecuted(executed, {
        texts: { c1: 'Totals convert to the viewer currency.' },
        diff: NO_DIFF,
        verifier: runner(),
        log: (line) => logged.push(line),
      })

      expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: `verifier did not answer: ${reason}` })
      expect(leaks(JSON.stringify(result))).toEqual([])
      expect(leaks(renderComment(result))).toEqual([])
      expect(logged.join('\n')).toContain(MODEL)
      expect(logged.join('\n')).toContain(PROXY)
    })

  test('a verifier setting that cannot be read is named by class, and its text goes to the log', async () => {
    const logged: string[] = []
    const proven = { criterionId: 'c1', outcome: 'proven' as const, regression: false, reason: 'proven at head' }
    const { verdicts } = await runVerifier(
      new FakeAgentRunner([]),
      { instructions: '', criteria: [proven], claims: [{ criterionId: 'c1', text: 'it works', evidence: [] }], diff: NO_DIFF, batchSize: 0 },
      {},
      (line) => logged.push(line),
    )

    expect(verdicts[0]).toMatchObject({ outcome: 'unverified', reason: 'verifier did not answer: the verifier batch size (QARE_VERIFY_BATCH_SIZE) could not be read' })
    expect(logged.join('\n')).toContain('the verifier batch size is 0')
  })
})

describe('the plan step publishes a fixed failure class, never the provider text (#469)', () => {
  const criteria = [
    { id: 'c1', text: 'the login form rejects an empty password' },
    { id: 'c2', text: 'the dashboard renders on a phone' },
  ]
  const plan = JSON.stringify({
    schemaVersion: '1',
    criteria: [{ id: 'c2', text: criteria[1]!.text, checks: [{ kind: 'command', name: 'phone', command: 'node --version' }] }],
  })
  const completed: AgentRunResult = { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: plan }

  test('a batch lost to the provider error is unplannable by class, and the batch report carries the text for the log', async () => {
    const reports: PlanBatchReport[] = []
    const planned = await planRun(new FakeAgentRunner([failedRun, completed]), {
      criteria,
      diff: NO_DIFF,
      batchSize: 1,
      onBatch: (report) => reports.push(report),
    })

    expect(planned.criteria[0]).toMatchObject({ id: 'c1', unplannable: expect.stringContaining(MODEL_FAILURES.failed) })
    expect(leaks(JSON.stringify(planned))).toEqual([])
    expect(leaks(reports[0]?.reason ?? '')).toEqual([])
    expect(reports[0]?.detail).toContain(PROVIDER_ERROR)
  })

  test('a batch whose nare could not run is unplannable by class', async () => {
    const reports: PlanBatchReport[] = []
    let calls = 0
    const runner: AgentRunner = {
      run: async () => {
        calls += 1
        if (calls === 1) throw new NareRunnerError(`nare wrote a line that is not JSON, so its output cannot be read as an outcome: ${PROVIDER_ERROR}`, 'unreadable')
        return completed
      },
    }
    const planned = await planRun(runner, { criteria, diff: NO_DIFF, batchSize: 1, onBatch: (report) => reports.push(report) })

    expect(planned.criteria[0]).toMatchObject({ id: 'c1', unplannable: `planning failed (${MODEL_FAILURES.unreadable})` })
    expect(leaks(JSON.stringify(planned))).toEqual([])
    expect(reports[0]?.detail).toContain(PROVIDER_ERROR)
  })

  test('a plan of one batch lost to the provider error raises a message without it, and the detail carries it', async () => {
    const error = await planRun(new FakeAgentRunner([failedRun]), { criteria, diff: NO_DIFF, batchSize: 2 }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(PlanStepError)
    expect((error as PlanStepError).message).toContain(MODEL_FAILURES.failed)
    expect(leaks((error as PlanStepError).message)).toEqual([])
    expect((error as PlanStepError).detail).toContain(PROVIDER_ERROR)
  })

  test('several batches all lost name each criterion by class', async () => {
    const error = await planRun(new FakeAgentRunner([failedRun, failedRun]), { criteria, diff: NO_DIFF, batchSize: 1 }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(PlanStepError)
    expect(leaks((error as PlanStepError).message)).toEqual([])
    expect(leaks(JSON.stringify((error as PlanStepError).unplanned))).toEqual([])
  })
})

describe('a one-off check publishes a fixed failure class (#469)', () => {
  test('a planner that throws the provider error leaves the criterion unverified by class, and the notes keep the text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qare-model-failure-'))
    await mkdir(join(dir, '.qa'))
    await writeFile(join(dir, '.qa', 'QA.md'), '# QA\n')
    await writeFile(join(dir, '.qa', 'config.yml'), `target:\n  url: ${['https:', '//wiki.example.test'].join('')}\n  health: { http: /health, timeout: 1s }\n`)
    const outcome = await checkCriteria({
      criteria: ['the home page loads'],
      profileDir: join(dir, '.qa'),
      repoPath: dir,
      evidenceDir: join(dir, 'evidence'),
      planner: throwing(new NareRunnerError(`nare exited 2: the run never started, so nothing was judged. ${PROVIDER_ERROR}`, 'notStarted')),
      verifier: 'none',
      run: { probe: async () => ({ ok: true }), pollIntervalMs: 1 },
    })

    expect(outcome.judged.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining(`planning failed (${MODEL_FAILURES.notStarted})`) })
    expect(leaks(JSON.stringify(outcome.judged))).toEqual([])
    expect(leaks(await readFile(join(dir, 'evidence', 'plan.json'), 'utf8'))).toEqual([])
    expect(outcome.notes.join('\n')).toContain(MODEL)
  })
})

describe('the advisory UX review publishes a fixed failure class (#469)', () => {
  const screens = [{ screen: 'checks/c1/0', criterionId: 'c1', files: ['checks/c1/0/final.png'] }]

  test('a run that ended with the provider error is unavailable by class', async () => {
    const logged: string[] = []
    const advisory = await runUxReview(new FakeAgentRunner([failedRun]), { screens, texts: {} }, { log: (line) => logged.push(line) })

    expect(advisory).toMatchObject({ status: 'unavailable', reason: `the run stopped (error): ${MODEL_FAILURES.failed}` })
    expect(leaks(JSON.stringify(advisory))).toEqual([])
    expect(logged.join('\n')).toContain(PROVIDER_ERROR)
  })

  test('a runner that throws the provider error is unavailable by class', async () => {
    const logged: string[] = []
    const advisory = await runUxReview(throwing(new Error(PROVIDER_ERROR)), { screens, texts: {} }, { log: (line) => logged.push(line) })

    expect(advisory).toMatchObject({ status: 'unavailable', reason: MODEL_FAILURES.failed })
    expect(leaks(JSON.stringify(advisory))).toEqual([])
    expect(logged.join('\n')).toContain(PROVIDER_ERROR)
  })

  test('reviewJudged hands its log to the review', async () => {
    const logged: string[] = []
    const shot: RunResult = {
      schemaVersion: RESULT_SCHEMA_VERSION,
      verdict: 'passed',
      criteria: [{ id: 'c1', outcome: 'proven', evidence: ['checks/c1/0/actions.log', 'checks/c1/0/final.png'] }],
    }
    const reviewed = await reviewJudged(shot, { reviewer: throwing(new Error(PROVIDER_ERROR)), texts: {}, log: (line) => logged.push(line) })

    expect(leaks(JSON.stringify(reviewed))).toEqual([])
    expect(leaks(renderComment(reviewed))).toEqual([])
    expect(logged.join('\n')).toContain(PROVIDER_ERROR)
  })
})

describe('modelCallFailure', () => {
  test('a NareRunnerError is named by its class, with its own text as the detail', () => {
    expect(modelCallFailure(new NareRunnerError(`could not run nare (nare): ${PROVIDER_ERROR}`, 'notStarted'))).toEqual({
      reason: MODEL_FAILURES.notStarted,
      detail: `NareRunnerError: could not run nare (nare): ${PROVIDER_ERROR}`,
    })
  })

  test('an abort is a call stopped before it answered', () => {
    const abort = new Error('The operation was aborted')
    abort.name = 'AbortError'
    expect(modelCallFailure(abort).reason).toBe(MODEL_FAILURES.stopped)
  })

  test('anything else is a failed call, named by its error class when that is a plain name', () => {
    expect(modelCallFailure(new TypeError(PROVIDER_ERROR))).toEqual({ reason: `${MODEL_FAILURES.failed} (TypeError)`, detail: `TypeError: ${PROVIDER_ERROR}` })
    const odd = new Error(PROVIDER_ERROR)
    odd.name = PROXY
    expect(modelCallFailure(odd).reason).toBe(MODEL_FAILURES.failed)
    expect(modelCallFailure(PROVIDER_ERROR)).toEqual({ reason: MODEL_FAILURES.failed, detail: PROVIDER_ERROR })
  })
})
