import { expect, test } from 'vitest'

import { FakeAgentRunner, planRun, type AgentRunResult, type PlanInputs } from '../src/index.js'

// #503: two proving-ground criteria a correct run proves ended unverified
// because the planned flow checked less than the criterion names: it opened
// the Title link's target instead of clicking it, and it asserted "Log out"
// on three of the signed-in pages and never that "Sign out" was gone. Each
// shape is sent back to the planner once; the second answer stands.

const completed = (output: string): AgentRunResult => ({ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output })

const QA_MD = [
  '# QA for Taskboard',
  '',
  '## Signing in',
  '',
  'Open `/signin`.',
  '',
  '## Pages',
  '',
  '- `/tasks`, heading "Your tasks".',
  '- `/tasks/new`, heading "New task".',
  '- `/tasks/<id>`, the task\'s title as the heading.',
  '- `/exports`, heading "Exports".',
  '- `/account`, heading "Account".',
  '',
  '## Mail',
].join('\n')

function inputs(text: string): PlanInputs {
  return { criteria: [{ id: 'c1', text }], diff: 'diff --git a/src/app.js b/src/app.js', app: { address: ['http:', '//localhost:{{run.app_port}}'].join('') }, qaMd: QA_MD }
}

function answer(text: string, actions: unknown[], proofNote?: string): string {
  return JSON.stringify({
    schemaVersion: '1',
    criteria: [{ id: 'c1', text, checks: [{ kind: 'flow', name: 'flow', actions }], ...(proofNote === undefined ? {} : { proofNote }) }],
  })
}

async function asked(text: string, actions: unknown[], proofNote?: string): Promise<string[]> {
  const runner = new FakeAgentRunner([completed(answer(text, actions, proofNote)), completed(answer(text, actions, proofNote))])
  const plan = await planRun(runner, inputs(text))
  // A nudge never costs the plan: the second answer stands.
  expect(plan.criteria[0]).toMatchObject({ checks: [{ kind: 'flow' }] })
  return runner.requests.slice(1).map((request) => request.prompt)
}

const SORT = 'Signed in as the owner, clicking "Title" under "Sort" on `/tasks` shows "Book the room for the planning day" in the list.'
const SEEN = { action: 'assertText', text: 'Book the room for the planning day' }

test('a criterion that says to click a control whose flow never clicks it is asked about once (#503)', async () => {
  const [again] = await asked(SORT, [{ action: 'open', url: '/tasks?sort=title' }, SEEN])
  expect(again).toContain('criterion c1 says clicking "Title", and no flow of it clicks an element named "Title"')
  // Clicking it, or a proofNote saying why not, ends it.
  expect(await asked(SORT, [{ action: 'open', url: '/tasks' }, { action: 'click', element: { role: 'link', name: 'Title' } }, SEEN])).toEqual([])
  expect(await asked(SORT, [{ action: 'open', url: '/tasks?sort=title' }, SEEN], 'the link is drawn on a canvas')).toEqual([])
})

const EVERY = 'Every signed-in page\'s header shows the button "Log out".'
const signIn = [{ action: 'open', url: '/signin' }, { action: 'click', element: { role: 'button', name: 'Sign in' } }]
const visit = (path: string) => [{ action: 'open', url: path }, { action: 'assertText', text: 'Log out' }]

test('a criterion about every page whose flows reach fewer of the pages QA.md lists is asked about once, naming them (#503)', async () => {
  const [again] = await asked(EVERY, [...signIn, ...visit('/tasks'), ...visit('/exports'), ...visit('/account')])
  expect(again).toContain('criterion c1 is about every page, and its flows reach none of /tasks/new, /tasks/<id> of the pages QA.md lists')
  // A page with a placeholder is reached by the path it lands on, an open or an assertUrl, by the full address too.
  const all = [
    ...signIn,
    ...visit('/tasks'),
    ...visit(['http:', '//localhost:{{run.app_port}}/tasks/new'].join('')),
    { action: 'click', element: { role: 'link', name: 'Renew the team\'s domain' } },
    { action: 'assertUrl', path: '/tasks/1' },
    ...visit('/exports'),
    ...visit('/account?tab=token'),
  ]
  expect(await asked(EVERY, all)).toEqual([])
  expect(await asked('The header shows the button "Log out" on `/tasks`.', visit('/tasks'))).toEqual([])
})

const REPLACED = 'The header of `/tasks` shows the button "Log out" where it showed "Sign out".'

test('a criterion that says one text replaces another whose flows never assert the old one gone is asked about once (#503)', async () => {
  const [again] = await asked(REPLACED, visit('/tasks'))
  expect(again).toContain('criterion c1 says "Sign out" is replaced, and no flow of it asserts "Sign out" absent with an assertAbsent')
  expect(await asked(REPLACED, [...visit('/tasks'), { action: 'assertAbsent', text: 'Sign out' }])).toEqual([])
  for (const said of ['shows "Log out" instead of "Sign out"', 'says "Log out" rather than "Sign out"', 'shows "Log out" in place of "Sign out"']) {
    const [nudged] = await asked(`The header ${said}.`, visit('/tasks'))
    expect(nudged, said).toContain('"Sign out" is replaced')
  }
})

test('the verifier is told what a flow that falls short of its criterion leaves unshown (#503)', async () => {
  const { prepareVerifierInputs } = await import('../src/index.js')
  const { instructions } = prepareVerifierInputs({ criteria: [], texts: {}, evidence: {}, diff: '', imageInput: false })
  expect(instructions).toContain('opening the page a control leads to does not show that clicking the control works')
  expect(instructions).toContain('a criterion about every page of a kind')
  expect(instructions).toContain('unless an assertAbsent held the old text gone')
})

// #512: a proofNote that skips a page ends the every-page nudge, unless a page
// the planner was shown links to the page it skips.
const NOTE = 'The flow does not visit a task detail page, because no seeded task id is named in the criterion.'
const FOUR = [...visit('/tasks'), ...visit('/tasks/new'), ...visit('/exports'), ...visit('/account')]

async function askedExplored(links: string[], proofNote = NOTE): Promise<string[]> {
  const runner = new FakeAgentRunner([completed(answer(EVERY, FOUR, proofNote)), completed(answer(EVERY, FOUR, proofNote))])
  const explored = () => [{ page: '/tasks', paths: ['document'], links }, { page: '/account', paths: ['document'] }]
  const plan = await planRun(runner, { ...inputs(EVERY), exploration: { endpoint: ['http:', '//127.0.0.1:41000/'].join(''), explored } })
  // Asked once more at most: the second answer stands, its proofNote with it.
  expect(plan.criteria[0]).toMatchObject({ checks: [{ kind: 'flow' }], proofNote })
  return runner.requests.slice(1).map((request) => request.prompt)
}

test('a proofNote that skips a page an explored page links to does not end the every-page nudge: it is asked once more, naming the link (#512)', async () => {
  const [again] = await askedExplored(['/tasks/new', '/tasks/1', '/tasks/2'])
  expect(again).toContain(
    'criterion c1 is about every page, and its proofNote leaves out /tasks/<id> of the pages QA.md lists, but the explored page /tasks links to /tasks/1: open it (or click its link and assertUrl the path) and assert what the criterion says there',
  )
})

test('a proofNote that skips a page no explored page links to still ends the nudge (#512)', async () => {
  expect(await askedExplored(['/tasks/new', '/exports'])).toEqual([])
  expect(await askedExplored([])).toEqual([])
})

test('a page QA.md lists by its own path never stands in for a placeholder page, so a flow that skips the task page is asked about (#512)', async () => {
  const [again] = await asked(EVERY, FOUR)
  expect(again).toContain('criterion c1 is about every page, and its flows reach none of /tasks/<id> of the pages QA.md lists')
})
