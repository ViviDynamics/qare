import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  BROWSER_FLOW_DRIVER,
  ELECTRON_FLOW_DRIVER,
  FakeAgentRunner,
  normaliseAriaSnapshot,
  orderMismatch,
  parsePlan,
  planRun,
  prepareVerifierInputs,
  runFlowCheck,
  runJob,
  validateProfileConfig,
  type AgentRunResult,
  type FlowAction,
  type FlowPage,
  type FlowTrace,
  type Job,
  type SnapshotNode,
} from '../src/index.js'

// #498: on the proving ground's planted-regression scenario the head made
// title order the default, and a criterion that named the first and second
// rows was checked by two assertElements, one per row, which held in any
// order. assertOrder asserts where named items sit, judged by the harness
// from the snapshot the driver reports.

const ORIGIN = ['https:', '//app.example.test'].join('')

const made: string[] = []

afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}

/** The task table as the browser's ARIA snapshot gives it: a header row, then one row per task, in `titles` order. */
function tasksTable(titles: readonly string[]): string {
  return [
    '- main:',
    '  - heading "Your tasks" [level=1]',
    '  - table "Tasks":',
    '    - rowgroup:',
    '      - row "Title Due Status":',
    '        - columnheader "Title"',
    '        - columnheader "Due"',
    '        - columnheader "Status"',
    '    - rowgroup:',
    ...titles.flatMap((title) => [
      `      - row ${JSON.stringify(`${title} 2026-12-15 Open`)}:`,
      `        - cell ${JSON.stringify(title)}:`,
      `          - link ${JSON.stringify(title)}:`,
      '            - /url: /tasks/1',
      '        - cell "2026-12-15"',
      '        - cell "Open"',
    ]),
  ].join('\n')
}

const BASE_ORDER = ["Renew the team's domain", 'Write the release notes', 'Order new laptop chargers', 'Book the room for the planning day']
const TITLE_ORDER = ['Book the room for the planning day', 'Order new laptop chargers', "Renew the team's domain", 'Write the release notes']

function snap(yaml: string): SnapshotNode {
  return normaliseAriaSnapshot(yaml)
}

const FIRST_TWO = { role: 'row', names: ["Renew the team's domain", 'Write the release notes'], position: 1 } as const

function planWith(action: unknown): unknown {
  return { schemaVersion: '1', criteria: [{ id: 'c1', text: 'soonest due first', checks: [{ kind: 'flow', name: 'order', actions: [action] }] }] }
}

function refused(action: unknown): string {
  try {
    parsePlan(planWith(action), [], BROWSER_FLOW_DRIVER)
  } catch (error) {
    return String(error)
  }
  throw new Error(`the plan loaded ${JSON.stringify(action)}`)
}

test('the plan loads an assertOrder with a role and names, and a container and a position beside them (#498)', () => {
  const full = { action: 'assertOrder', role: 'row', names: ['A', 'B'], within: { role: 'table', name: 'Tasks' }, position: 1 }
  const plan = parsePlan(planWith(full), [], BROWSER_FLOW_DRIVER)
  expect((plan.criteria[0] as { checks: Array<{ actions: unknown[] }> }).checks[0]?.actions).toEqual([full])
  const bare = parsePlan(planWith({ action: 'assertOrder', role: 'listitem', names: ['A', 'B'] }), [], BROWSER_FLOW_DRIVER)
  expect((bare.criteria[0] as { checks: Array<{ actions: unknown[] }> }).checks[0]?.actions).toEqual([{ action: 'assertOrder', role: 'listitem', names: ['A', 'B'] }])
  // One name is an order only with a position: "the third row is C".
  const one = parsePlan(planWith({ action: 'assertOrder', role: 'row', names: ['C'], position: 3 }), [], BROWSER_FLOW_DRIVER)
  expect((one.criteria[0] as { checks: Array<{ actions: unknown[] }> }).checks[0]?.actions).toEqual([{ action: 'assertOrder', role: 'row', names: ['C'], position: 3 }])
})

test('the plan refuses an assertOrder the harness could not judge (#498)', () => {
  expect(refused({ action: 'assertOrder', names: ['A', 'B'] })).toMatch(/role/)
  expect(refused({ action: 'assertOrder', role: 'row' })).toMatch(/names/)
  expect(refused({ action: 'assertOrder', role: 'row', names: 'A, B' })).toMatch(/names/)
  expect(refused({ action: 'assertOrder', role: 'row', names: ['A'] })).toMatch(/two names, or a position/)
  expect(refused({ action: 'assertOrder', role: 'row', names: ['A', ''] })).toMatch(/names\[1\]/)
  expect(refused({ action: 'assertOrder', role: 'row', names: ['A', 'A'] })).toMatch(/more than once/)
  expect(refused({ action: 'assertOrder', role: 'row', names: ['A', 'B'], position: 0 })).toMatch(/position/)
  expect(refused({ action: 'assertOrder', role: 'row', names: ['A', 'B'], position: 1.5 })).toMatch(/position/)
  expect(refused({ action: 'assertOrder', role: 'row', names: ['A', 'B'], position: '1' })).toMatch(/position/)
  expect(refused({ action: 'assertOrder', role: 'row', names: ['A', 'B'], within: { testId: 'tasks' } })).toMatch(/within/)
  expect(refused({ action: 'assertOrder', role: 'row', names: ['A', 'B'], within: { role: 'table' } })).toMatch(/within/)
})

test('the snapshot keeps the text a node carries inline, so a list item without a name still has its words (#498)', () => {
  const root = snap(['- list:', '  - listitem: First thing', '  - listitem:', '    - link "Second thing"'].join('\n'))
  const list = root.children[0]
  expect(list?.children[0]).toMatchObject({ role: 'listitem', text: 'First thing', path: 'document/list/listitem[1]' })
  expect(list?.children[1]?.text).toBeUndefined()
})

test('rows in the asserted positions hold; the header row is not counted (#498)', () => {
  const base = orderMismatch(snap(tasksTable(BASE_ORDER)), FIRST_TWO)
  expect(base.verdict).toBe('held')
  expect(base.observed[0]).toBe("Renew the team's domain 2026-12-15 Open")
  expect(base.observed).toHaveLength(4)
})

test('the planted regression fails: Renew still precedes Write, but it is not the first row (#498)', () => {
  const head = orderMismatch(snap(tasksTable(TITLE_ORDER)), FIRST_TWO)
  expect(head.verdict).toBe('failed')
  expect(head.detail).toContain(`row 1 is "Book the room for the planning day 2026-12-15 Open", not the one "Renew the team's domain" names`)
  // Relative order alone would not have caught it, which is why position is there.
  expect(orderMismatch(snap(tasksTable(TITLE_ORDER)), { role: 'row', names: FIRST_TWO.names }).verdict).toBe('held')
})

test('without a position the names must appear in that relative order, others allowed between (#498)', () => {
  const held = orderMismatch(snap(tasksTable(TITLE_ORDER)), { role: 'row', names: ['Book the room', 'Write the release notes'] })
  expect(held.verdict).toBe('held')
  const reversed = orderMismatch(snap(tasksTable(TITLE_ORDER)), { role: 'row', names: ['Write the release notes', 'Book the room'] })
  expect(reversed.verdict).toBe('failed')
  expect(reversed.detail).toContain('"Book the room" names row 1, which comes before row 4, the one "Write the release notes" names')
})

test('a name no item answers fails, naming the items that are there (#498)', () => {
  const missing = orderMismatch(snap(tasksTable(BASE_ORDER)), { role: 'row', names: ['Renew', 'Archive the old logs'] })
  expect(missing.verdict).toBe('failed')
  expect(missing.detail).toContain('no row answers "Archive the old logs"')
})

test('a name two items answer equally is undecided; one answered exactly wins over one only containing it (#498)', () => {
  const twice = snap(['- list:', '  - listitem: Pay rent', '  - listitem: Pay rent late fee', '  - listitem: Buy milk'].join('\n'))
  expect(orderMismatch(twice, { role: 'listitem', names: ['Pay rent', 'Buy milk'] }).verdict).toBe('held')
  const ambiguous = orderMismatch(twice, { role: 'listitem', names: ['Pay', 'Buy milk'] })
  expect(ambiguous.verdict).toBe('undecided')
  expect(ambiguous.detail).toContain('2 listitems answer "Pay"')
})

test('names match as part of the label, case and spacing aside; an unnamed item is labelled by its text (#498)', () => {
  const list = snap(['- list:', '  - listitem:', '    - link "Newest  Post"', '  - listitem:', '    - link "Older post"'].join('\n'))
  expect(orderMismatch(list, { role: 'listitem', names: ['newest post', 'OLDER'], position: 1 }).verdict).toBe('held')
})

test('within narrows the items to one container, and a container not there fails (#498)', () => {
  const page = snap(
    ['- list "Pinned":', '  - listitem: Zebra', '  - listitem: Apple', '- list "Recent":', '  - listitem: Apple', '  - listitem: Zebra'].join('\n'),
  )
  expect(orderMismatch(page, { role: 'listitem', names: ['Apple', 'Zebra'], within: { role: 'list', name: 'Recent' }, position: 1 }).verdict).toBe('held')
  expect(orderMismatch(page, { role: 'listitem', names: ['Apple', 'Zebra'], within: { role: 'list', name: 'Pinned' } }).verdict).toBe('failed')
  const gone = orderMismatch(page, { role: 'listitem', names: ['Apple', 'Zebra'], within: { role: 'list', name: 'Archived' } })
  expect(gone.verdict).toBe('failed')
  expect(gone.detail).toContain('no list answers "Archived"')
})

test('a nested list\'s items are not counted among the outer list\'s (#498)', () => {
  const nested = snap(['- list:', '  - listitem:', '    - text: One', '    - list:', '      - listitem: One point five', '  - listitem: Two'].join('\n'))
  const outcome = orderMismatch(nested, { role: 'listitem', names: ['One', 'Two'], position: 1 })
  expect(outcome.verdict).toBe('held')
  expect(outcome.observed).toHaveLength(2)
})

// #518: on the proving ground's planted-regression scenario, a position with
// no within was counted among every link on the page, so the first task, the
// table's first link, was link 11 behind the header's and the filters' links.
// The tasks table has no name, so within could not have named it.
function signedInTasks(titles: readonly string[]): string {
  return [
    '- banner:',
    '  - link "Taskboard":',
    '    - /url: /',
    '  - navigation "Main":',
    '    - link "Tasks":',
    '      - /url: /tasks',
    '    - link "Exports":',
    '      - /url: /exports',
    '- main:',
    '  - heading "Your tasks" [level=1]',
    '  - paragraph:',
    '    - text: "Sort:"',
    '    - link "Due date":',
    '      - /url: /tasks?sort=due',
    '    - link "Title":',
    '      - /url: /tasks?sort=title',
    '  - table:',
    '    - rowgroup:',
    '      - row "Title Due Status":',
    '        - columnheader "Title":',
    '          - link "Title":',
    '            - /url: /tasks?sort=title',
    '        - columnheader "Due"',
    '    - rowgroup:',
    ...titles.flatMap((title, index) => [
      `      - row ${JSON.stringify(`${title} Open`)}:`,
      `        - cell ${JSON.stringify(title)}:`,
      `          - link ${JSON.stringify(title)}:`,
      `            - /url: /tasks/${index + 1}`,
      '        - cell "Open"',
    ]),
  ].join('\n')
}

test('a position with no within is counted in the list, table or landmark holding the named items, not on the whole page (#518)', () => {
  const titleLinks = { role: 'link', names: [...TITLE_ORDER], position: 1 }
  const head = orderMismatch(snap(signedInTasks(TITLE_ORDER)), titleLinks)
  expect(head.detail).toBe('')
  expect(head.verdict).toBe('held')
  expect(head.observed).toEqual(TITLE_ORDER)
  expect(head.countedIn).toBe('document/main/table/rowgroup[2]')
  // The planted regression still fails, counted in the same place.
  const base = orderMismatch(snap(signedInTasks(BASE_ORDER)), titleLinks)
  expect(base.verdict).toBe('failed')
  expect(base.detail).toContain('link 1 is "Renew the team\'s domain", not the one "Book the room for the planning day" names, which is link 4')
  // One name is held to its place in the same way.
  expect(orderMismatch(snap(signedInTasks(TITLE_ORDER)), { role: 'link', names: ['Order new laptop chargers'], position: 2 }).verdict).toBe('held')
  // Links in the navigation are counted in the navigation.
  const nav = orderMismatch(snap(signedInTasks(TITLE_ORDER)), { role: 'link', names: ['Tasks', 'Exports'], position: 1 })
  expect(nav.verdict).toBe('held')
  expect(nav.countedIn).toBe('document/banner/navigation "Main"')
})

test('without a position, or with within, an order is judged as before (#518)', () => {
  const page = snap(signedInTasks(TITLE_ORDER))
  const relative = orderMismatch(page, { role: 'link', names: ['Book the room', 'Write the release notes'] })
  expect(relative.verdict).toBe('held')
  expect(relative.countedIn).toBeUndefined()
  expect(relative.observed[0]).toBe('Taskboard')
  const named = snap(
    ['- banner:', '  - link "Home"', '- list "Recent":', '  - listitem: Apple', '  - listitem: Zebra'].join('\n'),
  )
  const within = orderMismatch(named, { role: 'listitem', names: ['Apple'], within: { role: 'list', name: 'Recent' }, position: 1 })
  expect(within.verdict).toBe('held')
  expect(within.countedIn).toBe('document/list "Recent"')
})

test('a flow logs and records where a position was counted (#518)', async () => {
  const { result, log, dir } = await assertOn([signedInTasks(TITLE_ORDER)], { action: 'assertOrder', role: 'link', names: [...TITLE_ORDER], position: 1 })
  expect(result.outcome).toBe('passed')
  expect(log).toContain('4 links in document/main/table/rowgroup[2] read in order')
  const record = JSON.parse(await readFile(join(dir, 'assert-1.json'), 'utf8')) as { countedIn?: string }
  expect(record.countedIn).toBe('document/main/table/rowgroup[2]')
})

/** A page whose snapshot is each of `snapshots` in turn, then the last for good. */
function pageShowing(snapshots: readonly string[], opts: { unreadable?: boolean; noSnapshot?: boolean } = {}): { page: FlowPage; reads: () => number } {
  let reads = 0
  const page: FlowPage = {
    open: async () => {},
    click: async () => {},
    type: async () => {},
    choose: async () => {},
    waitFor: async () => {},
    assertText: async () => {},
    assertElement: async () => {},
    screenshot: async (path) => writeFile(path, 'png'),
    ...(opts.noSnapshot === true
      ? {}
      : {
          snapshot: async () => {
            if (opts.unreadable === true) throw new Error('Target page, context or browser has been closed')
            const yaml = snapshots[Math.min(reads, snapshots.length - 1)] as string
            reads += 1
            return snap(yaml)
          },
        }),
  }
  return { page, reads: () => reads }
}

const TRACE: FlowTrace = { start: async () => 'trace', stop: async () => {} }

async function assertOn(snapshots: readonly string[], action: FlowAction, opts: { unreadable?: boolean; noSnapshot?: boolean } = {}) {
  const dir = await tempDir('qare-assert-order-')
  const { page, reads } = pageShowing(snapshots, opts)
  const result = await runFlowCheck({
    outDir: dir,
    page,
    trace: TRACE,
    recording: false,
    assertTimeoutMs: 40,
    pollIntervalMs: 1,
    actions: [{ action: 'open', url: `${ORIGIN}/tasks` }, action],
  })
  const log = await readFile(join(dir, 'actions.log'), 'utf8')
  return { result, log, reads: reads(), dir }
}

const ORDER_ACTION: FlowAction = { action: 'assertOrder', ...FIRST_TWO, names: [...FIRST_TWO.names], within: { role: 'table', name: 'Tasks' } }

test('a flow whose rows hold the asserted order passes, and saves the snapshot and the order it read (#498)', async () => {
  const { result, log, dir } = await assertOn([tasksTable(BASE_ORDER)], ORDER_ACTION)

  expect(result.outcome).toBe('passed')
  expect(result.evidence).toContain('assert-1.json')
  expect(log).toContain(`action 1: assert the rows "Renew the team's domain", "Write the release notes" are rows 1 to 2 within table "Tasks": they are`)
  const record = JSON.parse(await readFile(join(dir, 'assert-1.json'), 'utf8')) as { assertedOrder: unknown; observed: string[]; snapshot: SnapshotNode }
  expect(record.assertedOrder).toEqual({ role: 'row', names: FIRST_TWO.names, within: { role: 'table', name: 'Tasks' }, position: 1 })
  expect(record.observed[1]).toBe('Write the release notes 2026-12-15 Open')
  // The evidence is the container the order was read in, not the whole page.
  expect(record.snapshot.role).toBe('document')
  expect(JSON.stringify(record.snapshot)).not.toContain('Your tasks')
})

test('a flow on the planted regression fails, naming the row that is first instead (#498)', async () => {
  const { result, dir } = await assertOn([tasksTable(TITLE_ORDER)], ORDER_ACTION)

  expect(result.outcome).toBe('failed')
  expect(result.reason).toContain('assert failed: row 1 is "Book the room for the planning day 2026-12-15 Open"')
  expect(result.evidence).toContain('assert-1.json')
  expect(result.evidence).toContain('failure.png')
  const record = JSON.parse(await readFile(join(dir, 'assert-1.json'), 'utf8')) as { observed: string[] }
  expect(record.observed[0]).toBe('Book the room for the planning day 2026-12-15 Open')
})

test('a list still sorting is read again until it settles in the asserted order (#498)', async () => {
  const { result, reads } = await assertOn([tasksTable(TITLE_ORDER), tasksTable(TITLE_ORDER), tasksTable(BASE_ORDER)], ORDER_ACTION)

  expect(result.outcome).toBe('passed')
  expect(reads).toBe(3)
})

test('a snapshot that cannot be read, an ambiguous name and a driver with no snapshot leave the check unverified (#498)', async () => {
  const unreadable = await assertOn([], ORDER_ACTION, { unreadable: true })
  expect(unreadable.result.outcome).toBe('unverified')
  expect(unreadable.result.reason).toContain('has been closed')

  const noSeam = await assertOn([], ORDER_ACTION, { noSnapshot: true })
  expect(noSeam.result.outcome).toBe('unverified')
  expect(noSeam.result.reason).toContain('the driver exposes no accessibility snapshot')

  const ambiguous = await assertOn([tasksTable(BASE_ORDER)], { action: 'assertOrder', role: 'row', names: ['2026-12-15', 'Write'] })
  expect(ambiguous.result.outcome).toBe('unverified')
  expect(ambiguous.result.reason).toContain('4 rows answer "2026-12-15"')
})

test('the browser and electron drivers declare assertOrder, both judged from their snapshots (#498)', () => {
  expect(BROWSER_FLOW_DRIVER.actions).toContain('assertOrder')
  expect(ELECTRON_FLOW_DRIVER.actions).toContain('assertOrder')
  expect(() => parsePlan(planWith({ action: 'assertOrder', role: 'row', names: ['A', 'B'] }), [], ELECTRON_FLOW_DRIVER)).not.toThrow()
})

function completed(output: string): AgentRunResult {
  return { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output }
}

const ORDER_CRITERION = 'Signed in as the owner, opening `/tasks` with no sort chosen still lists the tasks soonest due first: "Renew the team\'s domain" in the first row and "Write the release notes" in the second.'

function planned(actions: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ schemaVersion: '1', criteria: [{ id: 'c2', text: ORDER_CRITERION, checks: [{ kind: 'flow', name: 'order', actions }], ...extra }] })
}

const PRESENCE_ONLY = [
  { action: 'open', url: '/tasks' },
  { action: 'assertElement', element: { role: 'row', name: "Renew the team's domain 2026-12-15 Open" } },
  { action: 'assertElement', element: { role: 'row', name: 'Write the release notes 2027-01-10 Open' } },
]
const WITH_ORDER = [{ action: 'open', url: '/tasks' }, { action: 'assertOrder', role: 'row', names: ["Renew the team's domain", 'Write the release notes'], position: 1 }]

function actionsOf(plan: { criteria: unknown[] }): unknown[] {
  return (plan.criteria[0] as { checks: Array<{ actions: unknown[] }> }).checks[0]?.actions ?? []
}

test('the planner is offered assertOrder and told to use it for a criterion about order or position (#498)', async () => {
  const runner = new FakeAgentRunner([completed(planned(WITH_ORDER))])
  const plan = await planRun(runner, { criteria: [{ id: 'c2', text: ORDER_CRITERION }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })

  const [request] = runner.requests
  expect(request?.prompt).toContain('assertOrder asserts where named items of one role sit')
  expect(request?.prompt).toContain('A criterion about order or position')
  // #518: how a position with no container is counted.
  expect(request?.prompt).toContain('Without "within", a position is counted in the innermost list, table, row group or landmark')
  const action = (JSON.parse(request?.outputSchema ?? '{}') as { properties: { criteria: { items: { properties: { checks: { items: { properties: { actions: { items: { properties: Record<string, unknown> } } } } } } } } } })
    .properties.criteria.items.properties.checks.items.properties.actions.items.properties
  expect(action.role).toEqual({ type: 'string' })
  expect(action.names).toEqual({ type: 'array', items: { type: 'string' } })
  expect(action.position).toEqual({ type: 'integer' })
  expect(action.within).toMatchObject({ type: 'object' })
  expect(runner.requests).toHaveLength(1)
  expect(actionsOf(plan)).toEqual(WITH_ORDER)
})

test('a flow that only asserts presence for a criterion about order is sent back once, and the corrected flow stands (#498)', async () => {
  const runner = new FakeAgentRunner([completed(planned(PRESENCE_ONLY)), completed(planned(WITH_ORDER))])
  const plan = await planRun(runner, { criteria: [{ id: 'c2', text: ORDER_CRITERION }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })

  expect(runner.requests).toHaveLength(2)
  expect(runner.requests[1]?.prompt).toContain('criterion c2 is about order or position')
  expect(runner.requests[1]?.prompt).toContain('assertOrder')
  expect(actionsOf(plan)).toEqual(WITH_ORDER)
})

test('the correction is a nudge: a second answer still presence-only stands, and a refused one keeps the first (#498)', async () => {
  const stillPresence = new FakeAgentRunner([completed(planned(PRESENCE_ONLY)), completed(planned(PRESENCE_ONLY))])
  const kept = await planRun(stillPresence, { criteria: [{ id: 'c2', text: ORDER_CRITERION }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })
  expect(stillPresence.requests).toHaveLength(2)
  expect(actionsOf(kept)).toEqual(PRESENCE_ONLY)

  const broken = new FakeAgentRunner([completed(planned(PRESENCE_ONLY)), completed('not json')])
  const first = await planRun(broken, { criteria: [{ id: 'c2', text: ORDER_CRITERION }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })
  expect(actionsOf(first)).toEqual(PRESENCE_ONLY)
})

test('a criterion not about order, one with a proofNote, and a driver without assertOrder are not sent back (#498)', async () => {
  const notOrder = new FakeAgentRunner([
    completed(JSON.stringify({ schemaVersion: '1', criteria: [{ id: 'c1', text: 'After signing in, the "Order new laptop chargers" task is listed', checks: [{ kind: 'flow', name: 'n', actions: PRESENCE_ONLY }] }] })),
  ])
  await planRun(notOrder, { criteria: [{ id: 'c1', text: 'After signing in, the "Order new laptop chargers" task is listed, in order to remind the owner' }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })
  expect(notOrder.requests).toHaveLength(1)

  const noted = new FakeAgentRunner([completed(planned(PRESENCE_ONLY, { proofNote: 'the rows carry no stable names' }))])
  await planRun(noted, { criteria: [{ id: 'c2', text: ORDER_CRITERION }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })
  expect(noted.requests).toHaveLength(1)

  const withoutOrder = { ...BROWSER_FLOW_DRIVER, actions: BROWSER_FLOW_DRIVER.actions.filter((kind) => kind !== 'assertOrder') }
  const undeclared = new FakeAgentRunner([completed(planned(PRESENCE_ONLY))])
  await planRun(undeclared, { criteria: [{ id: 'c2', text: ORDER_CRITERION }], diff: 'diff --git a/a b/a', driver: withoutOrder })
  expect(undeclared.requests).toHaveLength(1)
  expect(undeclared.requests[0]?.prompt).not.toContain('assertOrder')
})

test('the order words are read from the criterion as asked, outside its quotes (#498)', async () => {
  const cases: Array<[string, boolean]> = [
    ['lists the tasks in title order', true],
    ['the newest post is at the top', true],
    ['results are sorted by price', true],
    ['the third item is "Milk"', true],
    ['the list is alphabetical', true],
    ['the "Sort" menu opens the "Order history" page', false],
    ['signing in first shows the dashboard', false],
    ['the order form saves the order', false],
  ]
  for (const [text, nudged] of cases) {
    const runner = new FakeAgentRunner([
      completed(JSON.stringify({ schemaVersion: '1', criteria: [{ id: 'c1', text, checks: [{ kind: 'flow', name: 'n', actions: PRESENCE_ONLY }] }] })),
      completed(JSON.stringify({ schemaVersion: '1', criteria: [{ id: 'c1', text, checks: [{ kind: 'flow', name: 'n', actions: PRESENCE_ONLY }] }] })),
    ])
    await planRun(runner, { criteria: [{ id: 'c1', text }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })
    expect([text, runner.requests.length]).toEqual([text, nudged ? 2 : 1])
  }
})

test('the verifier is told a presence-only check does not show an order criterion (#498)', () => {
  const { instructions } = prepareVerifierInputs({ criteria: [], texts: {}, evidence: {}, diff: '', imageInput: false })
  expect(instructions).toContain('a criterion about order or position')
  expect(instructions).toContain('assertOrder')
})

async function targetJob(names: string[]): Promise<Job> {
  const repoPath = await tempDir('qare-assert-order-target-')
  return {
    id: 'job-assert-order',
    repoPath,
    baseRef: 'main',
    headRef: 'HEAD',
    profile: { inline: validateProfileConfig({ target: { url: ORIGIN, health: { http: '/up', timeout: '1s' } } }) },
    criteria: [{ id: 'c1', text: 'its own task is first', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '/tasks' }, { action: 'assertOrder', role: 'row', names, position: 1 }] }] }],
    evidenceDir: join(repoPath, 'evidence'),
    post: 'none',
  }
}

test('a run value in an asserted name is filled in before it is judged (#498)', async () => {
  const job = await targetJob(['Task {{run.id}}', 'Later task'])
  const page: FlowPage = { ...pageShowing([]).page, snapshot: async () => snap(tasksTable(['Some other task'])) }

  const { result } = await runJob(job, {
    runCompose: async () => {
      throw new Error('a target run must not boot anything')
    },
    probe: async () => ({ ok: true }),
    pollIntervalMs: 1,
    flowSession: async () => ({ page, trace: TRACE, dispose: async () => {}, outbound: () => [] }),
  })

  // The page holds neither name, so the check fails, and its reason quotes
  // the name with the run's own id filled in, never the reference.
  const reason = (result.criteria[0] as { reason?: string }).reason ?? ''
  expect(reason).not.toContain('{{run.id}}')
  expect(reason).toMatch(/no row answers "Task [0-9a-f-]{36}"/)
}, 15_000)

// #541: on the proving ground's worker-job scenario the criterion asked that
// the new export's row show "Ready" and "4 tasks". Both assertTexts held, but
// the planner also added an assertOrder on those two names, which the
// criterion never asked for. Two rows held "Ready", so the order came out
// undecided and left a true criterion unverified.
const WORKER_CRITERION =
  'Signed in as the owner, clicking "Export my tasks" on `/exports` leaves the page, with no further click, showing the new export\'s row with the status "Ready" and "4 tasks" in its "Tasks" column.'
const WORKER_TEXTS = [
  { action: 'open', url: '/exports' },
  { action: 'click', element: { role: 'button', name: 'Export my tasks' } },
  { action: 'assertText', text: 'Ready' },
  { action: 'assertText', text: '4 tasks' },
]
const WORKER_UNASKED = [...WORKER_TEXTS, { action: 'assertOrder', role: 'row', names: ['Ready', '4 tasks'] }]

function workerPlan(actions: unknown[], text = WORKER_CRITERION): string {
  return JSON.stringify({ schemaVersion: '1', criteria: [{ id: 'c1', text, checks: [{ kind: 'flow', name: 'export', actions }] }] })
}

test('the planner is told to plan only the checks a criterion asks for, and an assertOrder only for an order, position or sequence (#541)', async () => {
  const runner = new FakeAgentRunner([completed(workerPlan(WORKER_TEXTS))])
  await planRun(runner, { criteria: [{ id: 'c1', text: WORKER_CRITERION }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })

  const [request] = runner.requests
  expect(request?.prompt).toContain("Plan only the checks a criterion's words ask for.")
  expect(request?.prompt).toContain('one that fails fails the criterion, and one that cannot decide leaves it unverified')
  expect(request?.prompt).toContain('Give an assertOrder only to a criterion whose words name an order, a position or a sequence')
  expect(runner.requests).toHaveLength(1)
})

test('an assertOrder the criterion never asks for is sent back once, and the plan without it stands (#541)', async () => {
  const runner = new FakeAgentRunner([completed(workerPlan(WORKER_UNASKED)), completed(workerPlan(WORKER_TEXTS))])
  const plan = await planRun(runner, { criteria: [{ id: 'c1', text: WORKER_CRITERION }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })

  expect(runner.requests).toHaveLength(2)
  expect(runner.requests[1]?.prompt).toContain('criterion c1 flow check "export" asserts an order with an assertOrder')
  expect(runner.requests[1]?.prompt).toContain("the criterion's words name no order, position or sequence")
  expect(runner.requests[1]?.prompt).toContain('drop the assertOrder')
  expect(actionsOf(plan)).toEqual(WORKER_TEXTS)
})

test('an assertOrder the criterion never asks for is refused when the correction still holds it (#541)', async () => {
  const runner = new FakeAgentRunner([completed(workerPlan(WORKER_UNASKED)), completed(workerPlan(WORKER_UNASKED))])
  await expect(planRun(runner, { criteria: [{ id: 'c1', text: WORKER_CRITERION }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })).rejects.toThrow(
    /the model could not produce a usable plan: criterion c1 flow check "export" asserts an order with an assertOrder/,
  )
  expect(runner.requests).toHaveLength(2)
})

test('the words are read from the criterion as asked, loosely, so any word of order, place or sequence lets an assertOrder stand (#541)', async () => {
  const cases: Array<[string, boolean]> = [
    [WORKER_CRITERION, false],
    ['the export row shows "Ready" and "4 tasks"', false],
    ['After signing in, the dashboard shows "Welcome back"', false],
    [ORDER_CRITERION, true],
    ['the newest export is listed first', true],
    ['"Ready" appears before "Queued" in the table', true],
    ['the pinned task sits above the others', true],
    ['the tasks keep their sequence after a reload', true],
    ['the third row is the export', true],
    ['the summary is placed between the header and the table', true],
    // Quotes count too: a doubtful word lets the check stand.
    ['the "Sort by due" menu shows both tasks', true],
  ]
  for (const [text, allowed] of cases) {
    const runner = new FakeAgentRunner([completed(workerPlan(WORKER_UNASKED, text)), completed(workerPlan(WORKER_TEXTS, text))])
    await planRun(runner, { criteria: [{ id: 'c1', text }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })
    expect([text, runner.requests.length]).toEqual([text, allowed ? 1 : 2])
  }

  // The model's copy of the criterion is not what is read.
  const rewritten = new FakeAgentRunner([completed(workerPlan(WORKER_UNASKED, 'the rows are in order')), completed(workerPlan(WORKER_TEXTS))])
  await planRun(rewritten, { criteria: [{ id: 'c1', text: WORKER_CRITERION }], diff: 'diff --git a/a b/a', driver: BROWSER_FLOW_DRIVER })
  expect(rewritten.requests).toHaveLength(2)
})

test('a failed check still fails its criterion, whether the criterion asked for it or not (#541)', async () => {
  const repoPath = await tempDir('qare-assert-order-unasked-')
  const job: Job = {
    id: 'job-assert-order-unasked',
    repoPath,
    baseRef: 'main',
    headRef: 'HEAD',
    profile: { inline: validateProfileConfig({ target: { url: ORIGIN, health: { http: '/up', timeout: '1s' } } }) },
    // Authored directly, so no plan step stands between the check and the run.
    criteria: [{ id: 'c1', text: 'the export row shows "Ready" and "4 tasks"', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '/tasks' }, { action: 'assertText', text: 'Ready' }, { action: 'assertOrder', role: 'row', names: ['Write the release notes', "Renew the team's domain"] }] }] }],
    evidenceDir: join(repoPath, 'evidence'),
    post: 'none',
  }
  const { page } = pageShowing([tasksTable(BASE_ORDER)])

  const { result } = await runJob(job, {
    runCompose: async () => {
      throw new Error('a target run must not boot anything')
    },
    probe: async () => ({ ok: true }),
    pollIntervalMs: 1,
    flowSession: async () => ({ page, trace: TRACE, dispose: async () => {}, outbound: () => [] }),
  })

  expect(result.criteria[0]?.outcome).toBe('failed')
  expect(result.verdict).toBe('failed')
}, 15_000)
