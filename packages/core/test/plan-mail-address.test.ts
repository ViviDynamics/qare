import { expect, test } from 'vitest'

import { FakeAgentRunner, mailCatcherInStack, planRun, type AgentRunResult, type PlanInputs, type QaProfile } from '../src/index.js'

// #494: Taskboard mails only the signed-in user's own address, and QA.md says
// so; a mail check could wait only at the run's minted address, so the export
// mail criterion could never be proven. Where the catcher is the run's own, a
// QA user's address is no person's inbox.

const completed = (output: string): AgentRunResult => ({ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output })
const CRITERION = { id: 'c1', text: 'Clicking "Export my tasks" sends a message to owner@taskboard.test with the subject "Your task export is ready".' }
const QA_MD = 'The app sends only to the signed-in user\'s own address. The member is `member@taskboard.test`.'

function inputs(catcher: boolean): PlanInputs {
  return {
    criteria: [CRITERION],
    diff: 'diff --git a/src/jobs.js b/src/jobs.js',
    qaMd: QA_MD,
    login: { role: 'owner', identifier: 'owner@taskboard.test' },
    ...(catcher ? { mail: { catcher: true as const } } : {}),
  }
}

const waitsAt = (address: string): string =>
  JSON.stringify({ schemaVersion: '1', criteria: [{ ...CRITERION, checks: [{ kind: 'mail', name: 'export mail', address, subject: 'Your task export is ready' }] }] })

test('with the run\'s own catcher, the planner is told it may wait at a QA user\'s address, and such a check stands (#494)', async () => {
  for (const address of ['owner@taskboard.test', 'Member@Taskboard.test', '{{run.mail_address}}']) {
    const runner = new FakeAgentRunner([completed(waitsAt(address))])
    const plan = await planRun(runner, inputs(true))
    expect(runner.requests, address).toHaveLength(1)
    expect(plan.criteria[0], address).toMatchObject({ checks: [{ kind: 'mail', address }] })
  }
  const runner = new FakeAgentRunner([completed(waitsAt('owner@taskboard.test'))])
  await planRun(runner, inputs(true))
  const prompt = runner.requests[0]?.prompt ?? ''
  expect(prompt).toContain('a catcher in the stack this run boots')
  expect(prompt).toContain('owner@taskboard.test, member@taskboard.test')
})

test('any other fixed address is corrected once, then refused, and without the run\'s own catcher only the minted address stands (#494)', async () => {
  for (const [catcher, address, said] of [
    [true, 'ceo@example.com', 'waits at ceo@example.com, which is neither the minted address nor a QA user\'s (owner@taskboard.test, member@taskboard.test)'],
    [false, 'owner@taskboard.test', 'waits at owner@taskboard.test, and only the address minted for this run, {{run.mail_address}}, may be waited at'],
  ] as const) {
    const corrected = new FakeAgentRunner([completed(waitsAt(address)), completed(waitsAt('{{run.mail_address}}'))])
    await planRun(corrected, inputs(catcher))
    expect(corrected.requests, said).toHaveLength(2)
    expect(corrected.requests[1]?.prompt, said).toContain(said)

    const refused = new FakeAgentRunner([completed(waitsAt(address)), completed(waitsAt(address))])
    await expect(planRun(refused, inputs(catcher)), said).rejects.toThrow(said)
  }
  // Without the catcher the planner is told the old rule.
  const runner = new FakeAgentRunner([completed(waitsAt('{{run.mail_address}}'))])
  await planRun(runner, inputs(false))
  expect(runner.requests[0]?.prompt).toContain('never the address of a person or a shared inbox')
})

test('the catcher is the run\'s own only when the profile boots its app and reads a Mailpit catcher (#494)', () => {
  const app = { boot: { compose: 'compose.qa.yaml', service: 'web' }, health: { http: 'h', timeout: '1s' } } as QaProfile['app']
  const base = { stubs: [], visual: { widths: [], themes: [] }, suites: [] } as unknown as QaProfile
  expect(mailCatcherInStack({ ...base, app, mail: { source: { kind: 'mailpit', url: 'u' } } } as QaProfile)).toBe(true)
  expect(mailCatcherInStack({ ...base, app, mail: { source: { kind: 'inbox', url: 'u' } } } as QaProfile)).toBe(false)
  expect(mailCatcherInStack({ ...base, app, mail: { inbox: 'u' } } as QaProfile)).toBe(false)
  expect(mailCatcherInStack({ ...base, app } as QaProfile)).toBe(false)
  expect(mailCatcherInStack({ ...base, target: { url: 'u' }, mail: { source: { kind: 'mailpit', url: 'u' } } } as unknown as QaProfile)).toBe(false)
})
