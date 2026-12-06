import { expect, test } from 'vitest'

import { FakeAgentRunner, planRun, type AgentRunResult, type PlanInputs } from '../src/index.js'

// #497: on the proving ground's unplannable-criterion scenario, a criterion
// about the owner's phone's lock screen, which nothing the profile declares
// can show, was planned with an inferred run of the unit suite on
// test/jobs.test.js: the test criterion 1 already used to show the mail's
// greeting. A criterion whose only evidence is another criterion's check is
// planned again once, told so, and refused if it still leans on it.

const completed = (output: string): AgentRunResult => ({ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 }, output })

const MAIL = { id: 'c1', text: 'Clicking "Export my tasks" sends a message whose body begins "Hello Olive Owner,".' }
const PHONE = { id: 'c2', text: 'On the owner\'s phone, the lock-screen notification previews the greeting.' }
const JOBS_TEST = { kind: 'flow', name: 'jobs test', suite: 'unit', filter: 'test/jobs.test.js' }

const INPUTS: PlanInputs = {
  criteria: [MAIL, PHONE],
  diff: 'diff --git a/src/jobs.js b/src/jobs.js',
  suites: [{ name: 'unit', kind: 'command', command: 'node --test {{test}}', filter: 'test' }],
  batchSize: 1,
}

const one = (criterion: { id: string; text: string }, body: Record<string, unknown>): string =>
  JSON.stringify({ schemaVersion: '1', criteria: [{ id: criterion.id, text: criterion.text, ...body }] })

const MAIL_PLAN = one(MAIL, { checks: [{ kind: 'mail', name: 'greeting', address: '{{run.mail_address}}', subject: 'export' }, JOBS_TEST] })
const PHONE_LEANS = one(PHONE, { checks: [{ ...JOBS_TEST, inferred: true }] })
const PHONE_UNPLANNABLE = one(PHONE, { unplannable: 'no phone, lock screen or notification service is declared, so nothing can show the preview; the unit suite has no test of it' })

test('the planner is told an inferred check shows its own criterion, and an undeclared device makes a criterion unplannable (#497)', async () => {
  const runner = new FakeAgentRunner([completed(MAIL_PLAN), completed(PHONE_UNPLANNABLE)])
  await planRun(runner, INPUTS)
  expect(runner.requests[0]?.prompt).toContain("An inferred check must show this criterion's own subject")
  expect(runner.requests[0]?.prompt).toMatch(/a device, a client or a service the profile does not declare.*unplannable.*name what is missing/s)
})

test('a criterion whose only evidence is an inferred check another criterion uses is planned again once, told whose check it is (#497)', async () => {
  const runner = new FakeAgentRunner([completed(MAIL_PLAN), completed(PHONE_LEANS), completed(PHONE_UNPLANNABLE)])
  const plan = await planRun(runner, INPUTS)
  expect(runner.requests).toHaveLength(3)
  const again = runner.requests[2]?.prompt ?? ''
  // Asked about alone, with why.
  expect(again).toContain(`- c2: ${PHONE.text}`)
  expect(again).not.toContain(`- c1: ${MAIL.text}`)
  expect(again).toContain('criterion c2 leans only on suite unit with filter test/jobs.test.js, inferred, which criterion c1 uses to show its own subject')
  expect(plan.criteria.map((criterion) => criterion.id)).toEqual(['c1', 'c2'])
  expect(plan.criteria[0]).toMatchObject({ checks: [{ kind: 'mail' }, { suite: 'unit' }] })
  expect(plan.criteria[1]).toMatchObject({ unplannable: expect.stringContaining('no phone') })
  // The second turn is paid for and timed like any other.
  expect(plan.usage).toEqual({ inputTokens: 30, outputTokens: 6 })
  expect(plan.timing?.map((entry) => entry.criteria)).toEqual([['c1'], ['c2'], ['c2']])
})

test('an answer that still leans on the other criterion\'s check is refused: the criterion is unplannable, naming why (#497)', async () => {
  const runner = new FakeAgentRunner([completed(MAIL_PLAN), completed(PHONE_LEANS), completed(PHONE_LEANS)])
  const plan = await planRun(runner, INPUTS)
  expect(runner.requests).toHaveLength(3)
  expect(plan.criteria[1]).not.toHaveProperty('checks')
  expect((plan.criteria[1] as { unplannable?: string }).unplannable).toContain('after one correction')
  expect((plan.criteria[1] as { unplannable?: string }).unplannable).toContain('which criterion c1 uses to show its own subject')
})

test('a check the criterion states, a different test, or evidence of its own beside the shared check is left as planned (#497)', async () => {
  for (const phone of [
    one(PHONE, { checks: [JOBS_TEST] }),
    one(PHONE, { checks: [{ ...JOBS_TEST, filter: 'test/web.test.js', inferred: true }] }),
    one(PHONE, { checks: [{ ...JOBS_TEST, inferred: true }, { kind: 'flow', name: 'notify', suite: 'unit', filter: 'test/notify.test.js', inferred: true }] }),
  ]) {
    const runner = new FakeAgentRunner([completed(MAIL_PLAN), completed(phone)])
    const plan = await planRun(runner, INPUTS)
    expect(runner.requests, phone).toHaveLength(2)
    expect(plan.criteria[1], phone).toHaveProperty('checks')
  }
})

test('two criteria in one batch leaning on one check: only the later is sent back (#497)', async () => {
  const both = JSON.stringify({
    schemaVersion: '1',
    criteria: [
      { id: 'c1', text: MAIL.text, checks: [{ ...JOBS_TEST, inferred: true }] },
      { id: 'c2', text: PHONE.text, checks: [{ ...JOBS_TEST, inferred: true }] },
    ],
  })
  const runner = new FakeAgentRunner([completed(both), completed(PHONE_UNPLANNABLE)])
  const plan = await planRun(runner, { ...INPUTS, batchSize: 2 })
  expect(runner.requests).toHaveLength(2)
  expect(plan.criteria[0]).toHaveProperty('checks')
  expect(plan.criteria[1]).toHaveProperty('unplannable')
})

test('a criterion leaning on a later criterion\'s stated check is sent back too: order decides only between two that lean on each other (#497)', async () => {
  const runner = new FakeAgentRunner([completed(one(MAIL, { checks: [{ ...JOBS_TEST, inferred: true }] })), completed(one(PHONE, { checks: [JOBS_TEST] })), completed(one(MAIL, { checks: [{ kind: 'mail', name: 'greeting', address: '{{run.mail_address}}', subject: 'export' }] }))])
  const plan = await planRun(runner, INPUTS)
  expect(runner.requests).toHaveLength(3)
  expect(runner.requests[2]?.prompt).toContain('criterion c1 leans only on suite unit with filter test/jobs.test.js, inferred, which criterion c2 uses')
  expect(plan.criteria[0]).toMatchObject({ checks: [{ kind: 'mail' }] })
})
