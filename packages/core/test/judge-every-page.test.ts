import { expect, test } from 'vitest'
import { judgeExecuted, prepareVerifierInputs, qaMdPages, FakeAgentRunner, RESULT_SCHEMA_VERSION, type CriterionVerdict, type RunResult } from '../src/index.js'

// #516: on the proving ground's renamed-label scenario the flow reached every
// page QA.md lists, and the verifier still argued "every signed-in page" down
// for /tasks?status=open, /tasks/2 and /tasks/3. The plan step holds such a
// criterion to the pages QA.md lists (#503, #512); the verifier is told the
// same reading, and may still argue it down for anything else.

const EVERY = 'Every signed-in page\'s header shows the button "Log out" where it showed "Sign out".'
const OTHER = 'The tasks page lists the owner\'s tasks.'
const QA_MD = [
  '# Taskboard',
  '',
  '## Pages',
  '',
  '- `/tasks`: the signed-in user\'s tasks',
  '- `/tasks/new`: a form for a new task',
  '- `/tasks/<id>`: one task',
  '- `/exports`: the user\'s exports',
  '- `/account`: the user\'s account',
].join('\n')
const PAGES = ['/tasks', '/tasks/new', '/tasks/<id>', '/exports', '/account']

const proven = (id: string): CriterionVerdict => ({ criterionId: id, outcome: 'proven' }) as CriterionVerdict

test('the verifier is told what a criterion about every page is held to, naming the pages QA.md lists (#516)', () => {
  expect(qaMdPages(QA_MD)).toEqual(PAGES)
  const { instructions } = prepareVerifierInputs({ criteria: [proven('c1')], texts: { c1: EVERY }, evidence: { c1: ['actions.log'] }, diff: 'd', imageInput: false, pages: PAGES })
  expect(instructions).toContain('A criterion about every page of a kind is held to the pages QA.md lists, /tasks, /tasks/new, /tasks/<id>, /exports, /account.')
  expect(instructions).toContain('A page with a placeholder segment (such as /tasks/<id>) is shown by any one page of it')
  expect(instructions).toContain('a page with a query string (such as /tasks?status=open) is the same page as without it')
  expect(instructions).toContain('do not report it for other instances or query strings of those pages')
  // It may still argue the criterion down for anything else.
  expect(instructions).toContain('Report it, as for any criterion, for anything else the evidence does not show.')
})

test('without a page list the reading is still given, and a run with no criterion about every page is not told it (#516)', () => {
  const unlisted = prepareVerifierInputs({ criteria: [proven('c1')], texts: { c1: EVERY }, evidence: {}, diff: 'd', imageInput: false })
  expect(unlisted.instructions).toContain('A criterion about every page of a kind is held to the pages QA.md lists. A page with a placeholder segment')
  const other = prepareVerifierInputs({ criteria: [proven('c2')], texts: { c2: OTHER }, evidence: {}, diff: 'd', imageInput: false, pages: PAGES })
  expect(other.instructions).not.toContain('every page of a kind is held to')
  // A criterion about every page that is not proven is not asked about, so it says nothing.
  const failed = prepareVerifierInputs({ criteria: [{ criterionId: 'c1', outcome: 'failed', reason: 'x' } as CriterionVerdict], texts: { c1: EVERY }, evidence: {}, diff: 'd', imageInput: false, pages: PAGES })
  expect(failed.instructions).not.toContain('every page of a kind is held to')
})

test('judging hands the pages to the verifier, and its finding still only lowers the criterion, decided in code (#516)', async () => {
  const executed: RunResult = { schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'passed', criteria: [{ id: 'c1', outcome: 'proven', evidence: ['head/checks/c1/0/actions.log'] }] }
  const held = new FakeAgentRunner([{ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify({ findings: [] }) }])
  const upheld = await judgeExecuted(executed, { texts: { c1: EVERY }, diff: 'd', verifier: held, pages: PAGES })
  expect(held.requests[0]?.prompt ?? held.requests[0]?.system ?? '').toContain('/tasks, /tasks/new, /tasks/<id>, /exports, /account')
  expect(upheld.result.criteria[0]).toMatchObject({ id: 'c1', outcome: 'proven' })

  const doubting = new FakeAgentRunner([
    { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify({ findings: [{ criterionId: 'c1', problem: 'the log shows no header on /account' }] }) },
  ])
  const lowered = await judgeExecuted(executed, { texts: { c1: EVERY }, diff: 'd', verifier: doubting, pages: PAGES })
  expect(lowered.result.criteria[0]).toMatchObject({ id: 'c1', outcome: 'unverified', reason: 'verifier: the log shows no header on /account' })
})
