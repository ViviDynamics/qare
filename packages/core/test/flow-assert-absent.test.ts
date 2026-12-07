import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  BROWSER_FLOW_DRIVER,
  ELECTRON_FLOW_DRIVER,
  absenceMatches,
  normaliseAriaSnapshot,
  parsePlan,
  runFlowCheck,
  type FlowAction,
  type FlowPage,
  type FlowTrace,
} from '../src/index.js'

// #503: renamed-label's criterion 1 says the header shows "Log out" where it
// showed "Sign out", and nothing could assert "Sign out" was gone. assertAbsent
// asserts a text is not on the page, judged by the harness from the snapshot.

const ORIGIN = ['https:', '//app.example.test'].join('')
const made: string[] = []
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const header = (label: string): string => ['- banner:', '  - navigation "Main":', '    - link "Tasks"', `    - button ${JSON.stringify(label)}`, '- main:', '  - heading "Your tasks" [level=1]'].join('\n')

function planWith(actions: unknown[]): unknown {
  return { schemaVersion: '1', criteria: [{ id: 'c1', text: 'the header says Log out', checks: [{ kind: 'flow', name: 'header', actions }] }] }
}

function refused(actions: unknown[]): string {
  try {
    parsePlan(planWith(actions), [], BROWSER_FLOW_DRIVER)
  } catch (error) {
    return String(error)
  }
  throw new Error(`the plan loaded ${JSON.stringify(actions)}`)
}

const OPEN = { action: 'open', url: '/tasks' }
const SEEN = { action: 'assertText', text: 'Log out' }

test('the plan loads an assertAbsent of a text, narrowed to a role or not, after something the page was seen to show (#503)', () => {
  for (const absent of [{ action: 'assertAbsent', text: 'Sign out' }, { action: 'assertAbsent', text: 'Sign out', role: 'button' }]) {
    const plan = parsePlan(planWith([OPEN, SEEN, absent]), [], BROWSER_FLOW_DRIVER)
    expect((plan.criteria[0] as { checks: Array<{ actions: unknown[] }> }).checks[0]?.actions).toEqual([OPEN, SEEN, absent])
  }
  // Every kind of positive assertion settles the page for it.
  for (const seen of [{ action: 'assertElement', element: { role: 'button', name: 'Log out' } }, { action: 'assertOrder', role: 'row', names: ['A', 'B'] }])
    expect(() => parsePlan(planWith([OPEN, seen, { action: 'assertAbsent', text: 'Sign out' }]), [], BROWSER_FLOW_DRIVER)).not.toThrow()
  expect(ELECTRON_FLOW_DRIVER.actions).toContain('assertAbsent')
  expect(BROWSER_FLOW_DRIVER.actions).toContain('assertAbsent')
})

test('the plan refuses an assertAbsent it could not judge, or one read off a page nothing was seen on yet (#503)', () => {
  expect(refused([OPEN, SEEN, { action: 'assertAbsent' }])).toMatch(/text/)
  expect(refused([OPEN, SEEN, { action: 'assertAbsent', text: '' }])).toMatch(/text/)
  expect(refused([OPEN, SEEN, { action: 'assertAbsent', text: 'x', role: '' }])).toMatch(/role/)
  expect(refused([OPEN, { action: 'assertAbsent', text: 'Sign out' }])).toMatch(/an assertAbsent follows an assertion that the page shows something/)
  expect(refused([OPEN, SEEN, { action: 'click', element: { role: 'link', name: 'Tasks' } }, { action: 'assertAbsent', text: 'Sign out' }])).toMatch(
    /an assertAbsent follows an assertion that the page shows something/,
  )
})

test('a text is absent when no node holds it in its name, its text or its value, case and spacing aside (#503)', () => {
  const root = normaliseAriaSnapshot(header('Log out'))
  expect(absenceMatches(root, { text: 'Sign out' })).toEqual([])
  expect(absenceMatches(root, { text: 'log  OUT' }).map((node) => node.path)).toEqual(['document/banner/navigation "Main"/button "Log out"'])
  // A role narrows it.
  expect(absenceMatches(root, { text: 'Log out', role: 'link' })).toEqual([])
})

const TRACE: FlowTrace = { start: async () => 'trace', stop: async () => {} }

async function assertOn(snapshots: readonly string[], action: FlowAction) {
  const dir = await mkdtemp(join(tmpdir(), 'qare-assert-absent-'))
  made.push(dir)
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
    snapshot: async () => normaliseAriaSnapshot(snapshots[Math.min(reads++, snapshots.length - 1)] as string),
  }
  const result = await runFlowCheck({
    outDir: dir,
    page,
    trace: TRACE,
    recording: false,
    assertTimeoutMs: 40,
    pollIntervalMs: 1,
    actions: [{ action: 'open', url: `${ORIGIN}/tasks` }, { action: 'assertText', text: 'Your tasks' }, action],
  })
  return { result, log: await readFile(join(dir, 'actions.log'), 'utf8'), dir }
}

test('an absent text holds, and the snapshot it was judged from is saved as evidence (#503)', async () => {
  const { result, log, dir } = await assertOn([header('Log out')], { action: 'assertAbsent', text: 'Sign out' })
  expect(result.outcome).toBe('passed')
  expect(log).toContain('assert the text "Sign out" is not on the page: it is not')
  const record = JSON.parse(await readFile(join(dir, 'assert-2.json'), 'utf8')) as { assertedAbsent: unknown; found: unknown[] }
  expect(record.assertedAbsent).toEqual({ text: 'Sign out' })
  expect(record.found).toEqual([])
  expect(result.evidence).toContain('assert-2.json')
})

test('a text still there fails, naming where; one that goes away while it is waited for holds (#503)', async () => {
  const stays = await assertOn([header('Sign out')], { action: 'assertAbsent', text: 'Sign out', role: 'button' })
  expect(stays.result.outcome).toBe('failed')
  expect(stays.result.reason).toContain('assert failed: the text "Sign out" is on the page, at document/banner/navigation "Main"/button "Sign out"')
  const goes = await assertOn([header('Sign out'), header('Log out')], { action: 'assertAbsent', text: 'Sign out' })
  expect(goes.result.outcome).toBe('passed')
})

test('assertAbsent keeps its case aside while assertText holds the letter case as written: the text in another case still fails it (#536)', async () => {
  // An absence asserted with case aside is the stricter reading: "sign out"
  // left on the page is "Sign out" not gone.
  const lower = await assertOn([header('sign out')], { action: 'assertAbsent', text: 'Sign out' })
  expect(lower.result.outcome).toBe('failed')
  expect(lower.result.reason).toContain('assert failed: the text "Sign out" is on the page, at document/banner/navigation "Main"/button "sign out"')
  const upper = await assertOn([header('SIGN OUT')], { action: 'assertAbsent', text: 'Sign out' })
  expect(upper.result.outcome).toBe('failed')
})
