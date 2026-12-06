import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { atBaseLabels, runJob, type BootOpts, type FlowAction, type FlowElement, type FlowSessionFactory, type Job, type JobCriterion, type QaProfile } from '../src/index.js'

// #504: the change renames the header's button, and the plan names it as the head shows it.
const LOG_OUT = { role: 'button', name: 'Log out', at: 'document/banner/button "Log out"', page: '/tasks', renamedFrom: 'Sign out' }
const SIGN_OUT = { role: 'button', name: 'Sign out', at: 'document/banner/button "Sign out"', page: '/tasks' }

test('at the base a renamed control is reached by its old label, and an assertion keeps the new one (#504)', () => {
  const actions: FlowAction[] = [
    { action: 'open', url: '/tasks' },
    { action: 'assertElement', element: LOG_OUT },
    { action: 'click', element: LOG_OUT },
    { action: 'waitFor', element: LOG_OUT },
    { action: 'type', element: { ...LOG_OUT, role: 'textbox' , at: 'document/banner/textbox "Log out"' }, value: 'x' },
    { action: 'click', element: { role: 'button', name: 'Save' } },
  ]
  expect(atBaseLabels(actions)).toEqual([
    { action: 'open', url: '/tasks' },
    { action: 'assertElement', element: LOG_OUT },
    { action: 'click', element: SIGN_OUT },
    { action: 'waitFor', element: SIGN_OUT },
    { action: 'type', element: { ...SIGN_OUT, role: 'textbox', at: 'document/banner/textbox "Sign out"' }, value: 'x' },
    { action: 'click', element: { role: 'button', name: 'Save' } },
  ])
  // Without a path, only the name changes.
  expect(atBaseLabels([{ action: 'click', element: { role: 'button', name: 'Log out', renamedFrom: 'Sign out' } }])).toEqual([
    { action: 'click', element: { role: 'button', name: 'Sign out' } },
  ])
})

const HEALTH_URL = ['http:', '//localhost:3000/up'].join('')
const PROFILE: QaProfile = {
  app: { boot: { compose: 'compose.qa.yaml', service: 'web' }, health: { http: HEALTH_URL, timeout: '120s' }, seed: { command: 'true' } },
  stubs: [],
  visual: { widths: [], themes: [] },
  suites: [],
  base: { criteria: 'all' },
}
const BOOT: BootOpts = { runCompose: async () => ({ code: 0, stdout: '', stderr: '' }), probe: async () => ({ ok: true }), pollIntervalMs: 1 }

/** The first app the browser opens is the base, which says "Sign out"; the second, the head, says "Log out". */
function browser(): { session: FlowSessionFactory; clicked: string[] } {
  const origins: string[] = []
  const clicked: string[] = []
  return {
    clicked,
    session: async () => {
      let side: 'base' | 'head' = 'base'
      const shown = (element: FlowElement): void => {
        const label = side === 'base' ? 'Sign out' : 'Log out'
        if ('testId' in element || element.name !== label || (element.at !== undefined && !element.at.endsWith(`"${label}"`)))
          throw new Error(`the element ${JSON.stringify(element)} is not visible`)
      }
      return {
        page: {
          open: async (url) => {
            const origin = new URL(url).origin
            if (!origins.includes(origin)) origins.push(origin)
            side = origins.indexOf(origin) === 0 ? 'base' : 'head'
          },
          click: async (element) => {
            shown(element)
            clicked.push(`${side}:${'testId' in element ? element.testId : element.name}`)
          },
          type: async () => undefined,
          choose: async () => undefined,
          waitFor: async (element) => shown(element),
          assertText: async () => undefined,
          assertElement: async (element) => shown(element),
          screenshot: async (path) => writeFile(path, 'png'),
        },
        dispose: async () => undefined,
        outbound: () => [],
      }
    },
  }
}

function flow(id: string, actions: FlowAction[]): JobCriterion {
  return { id, text: `${id} holds`, checks: [{ kind: 'flow', name: id, actions }] }
}

test('a two-sided run clicks the renamed control by each side\'s own label, so the base still compares (#504)', async () => {
  const head = await mkdtemp(join(tmpdir(), 'qare-renamed-head-'))
  const base = await mkdtemp(join(tmpdir(), 'qare-renamed-base-'))
  const job: Job = {
    id: 'job-504',
    repoPath: head,
    baseRef: 'origin/main',
    headRef: 'HEAD',
    profile: { inline: PROFILE },
    criteria: [
      // Label-agnostic: logging out works on both sides.
      flow('logs-out', [{ action: 'open', url: '/tasks' }, { action: 'click', element: LOG_OUT }]),
      // About the new label: an assertion is never relabelled, so the base fails it.
      flow('says-log-out', [{ action: 'open', url: '/tasks' }, { action: 'assertElement', element: LOG_OUT }]),
    ],
    evidenceDir: join(head, 'evidence'),
    post: 'none',
  }
  const seen = browser()
  const { result } = await runJob(job, { ...BOOT, flowSession: seen.session, base: { repoPath: base } })
  const logsOut = result.criteria.find((criterion) => criterion.id === 'logs-out')
  const saysLogOut = result.criteria.find((criterion) => criterion.id === 'says-log-out')
  expect(logsOut).toMatchObject({ outcome: 'proven', base: { outcome: 'proven' } })
  expect(saysLogOut).toMatchObject({ outcome: 'proven', base: { outcome: 'failed' } })
  expect(seen.clicked).toEqual(['base:Sign out', 'head:Log out'])
  expect(result.verdict).toBe('passed')
})
