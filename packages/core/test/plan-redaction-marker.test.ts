import { expect, test } from 'vitest'

import { FakeAgentRunner, planRun, type AgentRunResult, type PlanInputs } from '../src/index.js'

// #517: the planner reads QA.md and the diff with the login password swept
// (#488), so the redaction marker is all it has seen of the password. A flow
// that typed it signed nobody in, at the head and at the base alike.

const completed = (output: string): AgentRunResult => ({ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output })
const CRITERION = { id: 'c2', text: 'A signed-in owner sees "Your tasks" on /tasks.' }
const PASSWORD = { role: 'textbox', name: 'Password' }

function inputs(login: boolean): PlanInputs {
  return {
    criteria: [CRITERION],
    diff: 'diff --git a/src/app.js b/src/app.js',
    app: { address: ['http:', '//localhost:{{run.app_port}}'].join('') },
    ...(login ? { login: { role: 'owner', identifier: 'owner@taskboard.test' } } : {}),
  }
}

const planWith = (check: Record<string, unknown>): string => JSON.stringify({ schemaVersion: '1', criteria: [{ ...CRITERION, checks: [check] }] })

const signIn = (last: Record<string, unknown>): string =>
  planWith({
    kind: 'flow',
    name: 'sign in',
    actions: [
      { action: 'open', url: '/login' },
      { action: 'type', element: { role: 'textbox', name: 'Email' }, value: 'owner@taskboard.test' },
      last,
      { action: 'click', element: { role: 'button', name: 'Sign in' } },
      { action: 'assertText', text: 'Your tasks' },
    ],
  })

const typesMarker = signIn({ action: 'type', element: PASSWORD, value: '[redacted]' })
const typesPassword = signIn({ action: 'password', element: PASSWORD })

test('a type action that sends the redaction marker is corrected once, naming the password action, and refused after that (#517)', async () => {
  const corrected = new FakeAgentRunner([completed(typesMarker), completed(typesPassword)])
  const plan = await planRun(corrected, inputs(true))
  expect(corrected.requests).toHaveLength(2)
  const correction = corrected.requests[1]?.prompt ?? ''
  expect(correction).toContain('criterion c2 flow check "sign in" types "[redacted]" into the textbox "Password"')
  expect(correction).toContain('{"action":"password","element":{"role":"textbox","name":"Password"}}')
  expect(plan.criteria[0]).toMatchObject({ checks: [{ actions: expect.arrayContaining([{ action: 'password', element: PASSWORD }]) }] })

  const refused = new FakeAgentRunner([completed(typesMarker), completed(typesMarker)])
  await expect(planRun(refused, inputs(true))).rejects.toThrow('types "[redacted]" into the textbox "Password"')
})

test('the marker is caught in any case and inside a longer value, and without a login fixture no password action is offered (#517)', async () => {
  const runner = new FakeAgentRunner([completed(signIn({ action: 'type', element: PASSWORD, value: 'pw-[REDACTED]' })), completed(planWith({ kind: 'command', name: 'ok', command: 'node --version' }))])
  await planRun(runner, inputs(false))
  const correction = runner.requests[1]?.prompt ?? ''
  expect(correction).toContain('types "pw-[REDACTED]" into the textbox "Password"')
  expect(correction).toContain('send only values you were shown, or mark the criterion unplannable')
  expect(correction).not.toContain('"action":"password"')
})

test('the marker is refused wherever else a value is sent: an http header or body, a command\'s arguments, a chosen option (#517)', async () => {
  const http = { kind: 'http', name: 'api', method: 'POST', path: '/api/tasks', expect: { status: 200 } }
  for (const [check, said] of [
    [{ ...http, headers: { authorization: 'Bearer [redacted]' } }, 'http check "api" sends the header authorization as "Bearer [redacted]"'],
    [{ ...http, body: '{"password":"[redacted]"}' }, 'http check "api" sends a body that carries it'],
    [{ kind: 'command', name: 'cli', command: 'node scripts/login.js --password [redacted]' }, 'command check "cli" runs "node scripts/login.js --password [redacted]"'],
    [{ kind: 'flow', name: 'pick', actions: [{ action: 'open', url: '/tasks' }, { action: 'choose', element: { role: 'combobox', name: 'Owner' }, value: '[redacted]' }] }, 'flow check "pick" chooses "[redacted]" in the combobox "Owner"'],
  ] as const) {
    const refused = new FakeAgentRunner([completed(planWith(check)), completed(planWith(check))])
    await expect(planRun(refused, inputs(true)), said).rejects.toThrow(said)
    expect(refused.requests[1]?.prompt, said).toContain(said)
  }
})

test('a plan that sends no marker is not held up, and the planner is told what the marker is (#517)', async () => {
  const runner = new FakeAgentRunner([completed(typesPassword)])
  await planRun(runner, inputs(true))
  expect(runner.requests).toHaveLength(1)
  expect(runner.requests[0]?.prompt).toContain('[redacted] in what you read is a value swept out before you saw it')
})
