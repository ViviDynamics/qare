import { expect, test } from 'vitest'
import { FakeAgentRunner, planOutputSchema, planRun, type AgentRunResult, type PlanInputs } from '../src/index.js'

// #492: an http check can carry the login role's API credential, which the
// run reads from the profile's fixture. The planner is told it may ask for
// it by name, and never sees or writes its value.

const APP = { address: ['http:', '//localhost:{{run.app_port}}'].join('') }
const CRITERIA = [{ id: 'c1', text: 'POST /api/tasks with the owner\'s token and a date of 2026-02-30 answers 422' }]
const SUITE = { kind: 'flow', name: 'api tests', suite: 'unit', filter: 'test/api.test.js' }
const BASE: PlanInputs = {
  criteria: CRITERIA,
  diff: 'diff --git a/x b/x',
  app: APP,
  suites: [{ name: 'unit', kind: 'command', command: 'node --test {{test}}', filter: 'test', report: 'junit-xml' }],
}
const WITH_CREDENTIAL: PlanInputs = { ...BASE, credential: { role: 'owner' } }

const HTTP = {
  kind: 'http',
  name: 'an impossible date is refused',
  method: 'POST',
  path: '/api/tasks',
  headers: { 'content-type': 'application/json' },
  body: '{"title":"Pay rent","due_on":"2026-02-30"}',
  expect: { status: 422 },
}

function completed(criterion: Record<string, unknown>): AgentRunResult {
  return {
    status: 'completed',
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1 },
    output: JSON.stringify({ schemaVersion: '1', criteria: [{ id: 'c1', text: CRITERIA[0]?.text, ...criterion }] }),
  }
}

test('with a credential in the fixture the planner is told to ask for it by name, and the schema carries the field', async () => {
  const runner = new FakeAgentRunner([completed({ checks: [{ ...HTTP, credential: 'login' }] })])

  const plan = await planRun(runner, WITH_CREDENTIAL)

  expect(plan.criteria[0]).toMatchObject({ checks: [{ kind: 'http', credential: 'login' }] })
  const prompt = runner.requests[0]?.prompt ?? ''
  expect(prompt).toContain('"credential":"login"')
  expect(prompt).toContain("the API credential of the profile's login role, owner")
  expect(prompt).toContain('as a bearer token in the authorization header')
  expect(prompt).not.toMatch(/The run adds no credential to a request/)
  const schema = JSON.parse(runner.requests[0]?.outputSchema ?? '{}') as ReturnType<typeof planOutputSchema>
  expect(schema.properties.criteria.items.properties.checks.items.properties).toHaveProperty('credential')
})

test('a credential in a named header is described by that header', async () => {
  const runner = new FakeAgentRunner([completed({ checks: [{ ...HTTP, credential: 'login' }] })])
  await planRun(runner, { ...BASE, credential: { role: 'owner', header: 'X-Api-Key' } })
  expect(runner.requests[0]?.prompt).toContain('in the X-Api-Key header')
})

test('without a credential the planner is told none is added, and a check that asks for one is corrected', async () => {
  const runner = new FakeAgentRunner([completed({ checks: [{ ...HTTP, credential: 'login' }] }), completed({ checks: [SUITE] })])

  const plan = await planRun(runner, BASE)

  expect(runner.requests[0]?.prompt).toMatch(/The run adds no credential to a request/)
  expect(runner.requests[0]?.prompt).not.toContain('"credential":"login"')
  expect(runner.requests).toHaveLength(2)
  expect(runner.requests[1]?.prompt).toContain(
    'criterion c1 http check "an impossible date is refused" asks for the login credential, and the profile\'s login fixture gives its role no api_token',
  )
  expect(plan.criteria[0]).toMatchObject({ checks: [SUITE] })
})

test.each([
  ['a proofNote', { checks: [SUITE], proofNote: "An http check cannot show this: it would need the owner's bearer token, and the run adds no credential to a request." }],
  ['an unplannable reason', { unplannable: 'Only a signed-in request with the token can show the status, and no request may carry a credential.' }],
])('with a credential offered, %s that says no request can carry one is asked once to use it', async (_label, first) => {
  const runner = new FakeAgentRunner([completed(first), completed({ checks: [{ ...HTTP, credential: 'login' }] })])

  const plan = await planRun(runner, WITH_CREDENTIAL)

  expect(runner.requests).toHaveLength(2)
  expect(runner.requests[1]?.prompt).toContain(
    'criterion c1 says a request would need a credential, and the profile gives one: plan an http check with "credential": "login" for the request it describes',
  )
  expect(plan.criteria[0]).toMatchObject({ checks: [{ kind: 'http', credential: 'login' }] })
})

test('the nudge is asked once: a second answer that keeps the note stands', async () => {
  const note = { checks: [SUITE], proofNote: 'The token-guarded request is shown by the suite.' }
  const runner = new FakeAgentRunner([completed(note), completed(note)])

  const plan = await planRun(runner, WITH_CREDENTIAL)

  expect(runner.requests).toHaveLength(2)
  expect(plan.criteria[0]).toMatchObject(note)
})
