import { expect, test } from 'vitest'

import { FakeAgentRunner, planRun, type AgentRunResult, type ExploredPage, type PlanInputs } from '../src/index.js'

// The bridge's address, assembled at runtime as the other tests do.
const BRIDGE = ['http:', '//127.0.0.1:47001/'].join('')
const CRITERIA = [{ id: 'c1', text: 'saving the settings shows a confirmation' }]
const SAVE_AT = 'document/main/button "Save"'
const EXPLORED: ExploredPage[] = [{ page: '/settings', paths: ['document', 'document/main', SAVE_AT] }]

function inputs(explored: ExploredPage[] = EXPLORED): PlanInputs {
  return {
    criteria: CRITERIA,
    diff: 'diff --git a/settings.ts b/settings.ts',
    app: { address: ['http:', '//localhost:{{run.app_port}}'].join('') },
    exploration: { endpoint: BRIDGE, tools: ['observe', 'snapshot', 'navigate'], explored: () => explored },
  }
}

function flowPlan(element: Record<string, unknown>): string {
  return JSON.stringify({
    schemaVersion: '1',
    criteria: [
      {
        id: 'c1',
        text: CRITERIA[0].text,
        checks: [
          {
            kind: 'flow',
            name: 'save settings',
            actions: [
              { action: 'open', url: '/settings' },
              { action: 'click', element },
              { action: 'assertText', text: 'Saved' },
            ],
          },
        ],
      },
    ],
  })
}

const completed = (output: string): AgentRunResult => ({ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output })
const SEEN = { role: 'button', name: 'Save', at: SAVE_AT, page: '/settings' }

test('a planned flow names elements read from an explored page, and the plan keeps the page each came from (#377)', async () => {
  const runner = new FakeAgentRunner([completed(flowPlan(SEEN))])
  const plan = await planRun(runner, inputs())
  expect(plan.criteria[0]?.checks?.[0]).toMatchObject({ kind: 'flow', actions: [{ action: 'open' }, { action: 'click', element: SEEN }, { action: 'assertText' }] })
  expect(runner.requests).toHaveLength(1)
  const prompt = runner.requests[0]?.prompt ?? ''
  // The model is told the tools by the names it calls them by, and the rule its elements are held to.
  expect(prompt).toContain('explore__snapshot')
  expect(prompt).toContain('"page"')
  expect(prompt).not.toContain(BRIDGE)
})

test('an element the session never saw is corrected once, naming why, then its criterion is unplannable (#377, #464)', async () => {
  for (const [element, said] of [
    [{ role: 'button', name: 'Save' }, 'carries no page'],
    [{ role: 'button', name: 'Save', at: SAVE_AT, page: '/billing' }, 'was never snapshotted'],
    [{ role: 'button', name: 'Delete', at: 'document/main/button "Delete"', page: '/settings' }, 'is not in the snapshot'],
    [{ testId: 'save' }, 'test id'],
  ] as const) {
    const corrected = new FakeAgentRunner([completed(flowPlan(element)), completed(flowPlan(SEEN))])
    await planRun(corrected, inputs())
    expect(corrected.requests, JSON.stringify(element)).toHaveLength(2)
    expect(corrected.requests[1]?.prompt).toContain(said)

    const refused = new FakeAgentRunner([completed(flowPlan(element)), completed(flowPlan(element))])
    const plan = await planRun(refused, inputs())
    expect(refused.requests, JSON.stringify(element)).toHaveLength(2)
    // The flow is refused: the criterion carries no check, and says why.
    expect(plan.criteria[0], JSON.stringify(element)).not.toHaveProperty('checks')
    expect((plan.criteria[0] as { unplannable?: string }).unplannable, JSON.stringify(element)).toContain(said)
  }
})

test('a session that snapshotted nothing cannot plan a flow against the app (#377)', async () => {
  const runner = new FakeAgentRunner([completed(flowPlan(SEEN)), completed(flowPlan(SEEN))])
  const plan = await planRun(runner, inputs([]))
  expect((plan.criteria[0] as { unplannable?: string }).unplannable).toMatch(/no page was snapshotted/)
})

test('only the criterion whose flow names an unseen element ends unplannable: the rest of its batch keeps its plan (#464)', async () => {
  const two = [...CRITERIA, { id: 'c2', text: 'signing in through the identity provider shows the account page' }]
  const answer = (signIn: Record<string, unknown>): string => {
    const plan = JSON.parse(flowPlan(SEEN)) as { criteria: unknown[] }
    plan.criteria.push({
      id: 'c2',
      text: two[1]!.text,
      checks: [{ kind: 'flow', name: 'sign in', actions: [{ action: 'open', url: '/' }, { action: 'click', element: signIn }, { action: 'assertText', text: 'Account' }] }],
    })
    return JSON.stringify(plan)
  }
  const signIn = { role: 'link', name: 'Sign in', at: 'document/main/link "Sign in"', page: '/settings' }
  const runner = new FakeAgentRunner([completed(answer(signIn)), completed(answer(signIn))])
  const plan = await planRun(runner, { ...inputs(), criteria: two, batchSize: 2 })
  expect(runner.requests).toHaveLength(2)
  expect(runner.requests[1]?.prompt).toContain('criterion "c2"')
  expect(plan.criteria.map((criterion) => criterion.id)).toEqual(['c1', 'c2'])
  expect(plan.criteria[0]).toMatchObject({ id: 'c1', checks: [{ kind: 'flow' }] })
  expect(plan.criteria[1]).toMatchObject({ id: 'c2', text: two[1]!.text })
  const reason = (plan.criteria[1] as { unplannable?: string }).unplannable ?? ''
  expect(reason).toContain('"link" "Sign in"')
  expect(reason).toContain('is not in the snapshot of /settings')
})

test('the planner is told to mark a criterion unplannable when no page it was shown has what the flow needs (#464)', async () => {
  const runner = new FakeAgentRunner([completed(flowPlan(SEEN))])
  await planRun(runner, inputs())
  expect(runner.requests[0]?.prompt).toMatch(/no page you were shown .*mark that criterion unplannable/s)
})

test('without exploration an element needs no page, as before (#377)', async () => {
  const { exploration: _exploration, ...blind } = inputs()
  void _exploration
  const runner = new FakeAgentRunner([completed(flowPlan({ role: 'button', name: 'Save' }))])
  const plan = await planRun(runner, blind)
  expect(runner.requests).toHaveLength(1)
  expect(runner.requests[0]?.tools).toBeUndefined()
  expect(plan.criteria[0]?.checks?.[0]).toMatchObject({ kind: 'flow' })
})

test('a grounded answer held back for a nudge is kept over a second answer that names an unseen element (#464)', async () => {
  const two = [...CRITERIA, { id: 'c2', text: 'the billing export matches the ledger' }]
  const first = JSON.parse(flowPlan(SEEN)) as { criteria: unknown[] }
  // Unplannable without naming the filtered suite: the plan step nudges once.
  first.criteria.push({ id: 'c2', text: two[1]!.text, unplannable: 'no check reaches the export' })
  const second = JSON.parse(flowPlan({ role: 'button', name: 'Delete', at: 'document/main/button "Delete"', page: '/settings' })) as { criteria: unknown[] }
  second.criteria.push({ id: 'c2', text: two[1]!.text, unplannable: 'no check reaches the export' })
  const runner = new FakeAgentRunner([completed(JSON.stringify(first)), completed(JSON.stringify(second))])
  const plan = await planRun(runner, { ...inputs(), criteria: two, batchSize: 2, suites: [{ name: 'unit', kind: 'flow', command: 'pnpm vitest run', filter: '-t {{filter}}' }] })
  expect(runner.requests).toHaveLength(2)
  expect(plan.criteria[0]).toMatchObject({ id: 'c1', checks: [{ kind: 'flow', actions: [{ action: 'open' }, { action: 'click', element: SEEN }, { action: 'assertText' }] }] })
})

// #504: the explored app runs the base, and the change renames its header button.
const SIGN_OUT_AT = 'document/banner/navigation "Main"/button "Sign out"'
const HEADER: ExploredPage[] = [{ page: '/tasks', paths: ['document', 'document/banner', 'document/banner/navigation "Main"', SIGN_OUT_AT] }]
const RENAME_DIFF = [
  'diff --git a/src/app.js b/src/app.js',
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -70,3 +70,3 @@',
  '-        <form method="post" action="/signout"><button type="submit">Sign out</button></form>',
  '+        <form method="post" action="/signout"><button type="submit">Log out</button></form>',
].join('\n')
const LOG_OUT = { role: 'button', name: 'Log out', at: 'document/banner/navigation "Main"/button "Log out"', page: '/tasks', renamedFrom: 'Sign out' }

/** null plans a one-off check, with no change under test. */
function renamedInputs(diff: string | null = RENAME_DIFF): PlanInputs {
  const { diff: _diff, ...rest } = inputs(HEADER)
  void _diff
  return { ...rest, criteria: [{ id: 'c1', text: 'logging out from the header of /tasks returns to the sign-in page' }], ...(diff === null ? {} : { diff }) }
}

function logOutPlan(element: Record<string, unknown>): string {
  return JSON.stringify({
    schemaVersion: '1',
    criteria: [
      {
        id: 'c1',
        text: 'logging out from the header of /tasks returns to the sign-in page',
        checks: [{ kind: 'flow', name: 'log out', actions: [{ action: 'open', url: '/tasks' }, { action: 'click', element }, { action: 'assertUrl', path: '/signin' }] }],
      },
    ],
  })
}

test('a control the change renames is named by its new label, held to the snapshot under its old one and to the diff (#504)', async () => {
  const runner = new FakeAgentRunner([completed(logOutPlan(LOG_OUT))])
  const plan = await planRun(runner, renamedInputs())
  expect(runner.requests).toHaveLength(1)
  expect(plan.criteria[0]?.checks?.[0]).toMatchObject({ actions: [{ action: 'open' }, { action: 'click', element: LOG_OUT }, { action: 'assertUrl' }] })
  // The planner is told how to name a renamed control.
  expect(runner.requests[0]?.prompt).toContain('"renamedFrom"')
})

test('a label also escaped in the diff, as markup or JSON writes it, backs the rename (#504)', async () => {
  const diff = ['diff --git a/l.json b/l.json', '-  "signout": "Don\\"t stay"', '+  "signout": "Leave &amp; forget"'].join('\n')
  const element = { role: 'button', name: 'Leave & forget', at: 'document/banner/navigation "Main"/button "Leave & forget"', page: '/tasks', renamedFrom: 'Don"t stay' }
  const explored: ExploredPage[] = [{ page: '/tasks', paths: [...HEADER[0]!.paths, 'document/banner/navigation "Main"/button "Don\\"t stay"'] }]
  const runner = new FakeAgentRunner([completed(logOutPlan(element))])
  await planRun(runner, { ...renamedInputs(diff), exploration: { ...inputs().exploration!, explored: () => explored } })
  expect(runner.requests).toHaveLength(1)
})

test('a rename the snapshot or the diff does not back is corrected once, naming why, then its criterion is unplannable (#504)', async () => {
  const unrelated = ['diff --git a/src/app.js b/src/app.js', '-  title: "Tasks"', '+  title: "Your tasks"'].join('\n')
  for (const [element, diff, said] of [
    [{ ...LOG_OUT, renamedFrom: 'Leave' }, RENAME_DIFF, 'is not in the snapshot of /tasks under its old label "Leave"'],
    [LOG_OUT, unrelated, 'the change removes no line that holds "Sign out"'],
    [LOG_OUT, ['diff --git a/src/app.js b/src/app.js', '-  <button>Sign out</button>', '+  <button>Leave</button>'].join('\n'), 'the change adds no line that holds "Log out"'],
    [LOG_OUT, null, 'there is no change under test to rename it'],
  ] as const) {
    const corrected = new FakeAgentRunner([completed(logOutPlan(element)), completed(logOutPlan(LOG_OUT))])
    await planRun(corrected, renamedInputs(diff))
    expect(corrected.requests, said).toHaveLength(2)
    expect(corrected.requests[1]?.prompt, said).toContain(said)

    const refused = new FakeAgentRunner([completed(logOutPlan(element)), completed(logOutPlan(element))])
    const plan = await planRun(refused, renamedInputs(diff))
    expect((plan.criteria[0] as { unplannable?: string }).unplannable, said).toContain(said)
  }
})

test('a flow that names a control by a label the change only takes away is asked about once, and the second answer stands (#504)', async () => {
  const OLD = { role: 'button', name: 'Sign out', at: SIGN_OUT_AT, page: '/tasks' }
  const runner = new FakeAgentRunner([completed(logOutPlan(OLD)), completed(logOutPlan(OLD))])
  const plan = await planRun(runner, renamedInputs())
  expect(runner.requests).toHaveLength(2)
  expect(runner.requests[1]?.prompt).toContain('names "button" "Sign out", a label the change removes and adds nowhere')
  expect(runner.requests[1]?.prompt).toContain('"renamedFrom":"Sign out"')
  // A nudge, not a refusal: the second answer stands.
  expect(plan.criteria[0]?.checks?.[0]).toMatchObject({ actions: [{ action: 'open' }, { action: 'click', element: OLD }, { action: 'assertUrl' }] })

  // A label the change moves (removed on one line, added on another) is still there.
  const moved = [RENAME_DIFF, '+        <p>Sign out of every device</p>', '+        <button type="submit">Sign out</button>'].join('\n')
  const kept = new FakeAgentRunner([completed(logOutPlan(OLD))])
  await planRun(kept, renamedInputs(moved))
  expect(kept.requests).toHaveLength(1)
})

// #503: the change adds a "Title" link under "Sort"; the base snapshot has only the column header.
const TASKS: ExploredPage[] = [{ page: '/tasks', paths: ['document', 'document/main', 'document/main/table "Tasks"/row/columnheader "Title"'] }]
const SORT_DIFF = [
  'diff --git a/src/app.js b/src/app.js',
  '+<p class="filters">Sort: ${order(\'Due date\', \'due\')} ${order(\'Title\', \'title\')}</p>',
].join('\n')
const TITLE_LINK = { role: 'link', name: 'Title', page: '/tasks', added: true }

function sortInputs(diff = SORT_DIFF, explored = TASKS): PlanInputs {
  return { ...inputs(explored), diff, criteria: [{ id: 'c1', text: 'clicking "Title" under "Sort" shows "Book the room" first' }] }
}

function sortPlan(element: Record<string, unknown>): string {
  return JSON.stringify({
    schemaVersion: '1',
    criteria: [
      {
        id: 'c1',
        text: 'clicking "Title" under "Sort" shows "Book the room" first',
        checks: [{ kind: 'flow', name: 'sort', actions: [{ action: 'open', url: '/tasks' }, { action: 'click', element }, { action: 'assertText', text: 'Book the room' }] }],
      },
    ],
  })
}

test('a control the change adds is named with "added", held to the diff and to a snapshot that does not show it yet (#503)', async () => {
  const runner = new FakeAgentRunner([completed(sortPlan(TITLE_LINK))])
  const plan = await planRun(runner, sortInputs())
  expect(runner.requests).toHaveLength(1)
  expect(plan.criteria[0]?.checks?.[0]).toMatchObject({ actions: [{ action: 'open' }, { action: 'click', element: TITLE_LINK }, { action: 'assertText' }] })
  expect(runner.requests[0]?.prompt).toContain('"added":true')
})

test('an added control the diff does not add, or the snapshot already shows, is corrected once and then unplannable (#503)', async () => {
  const shown: ExploredPage[] = [{ page: '/tasks', paths: [...TASKS[0]!.paths, 'document/main/link "Title"'] }]
  for (const [diff, explored, said] of [
    ['diff --git a/src/app.js b/src/app.js\n+<p>Sort: Due date</p>', TASKS, 'the change adds no line that holds "Title"'],
    [SORT_DIFF, shown, 'the snapshot of /tasks already shows a link "Title"'],
  ] as const) {
    const corrected = new FakeAgentRunner([completed(sortPlan(TITLE_LINK)), completed(sortPlan(TITLE_LINK))])
    const plan = await planRun(corrected, sortInputs(diff, explored as ExploredPage[]))
    expect(corrected.requests, said).toHaveLength(2)
    expect(corrected.requests[1]?.prompt, said).toContain(said)
    expect((plan.criteria[0] as { unplannable?: string }).unplannable, said).toContain(said)
  }
  // A page that was never snapshotted may be one the change adds, so only the diff holds it.
  const fresh = new FakeAgentRunner([completed(sortPlan({ ...TITLE_LINK, page: '/tasks/sorted' }))])
  await planRun(fresh, sortInputs())
  expect(fresh.requests).toHaveLength(1)
})
