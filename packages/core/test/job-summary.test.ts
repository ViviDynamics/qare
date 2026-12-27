import { expect, test } from 'vitest'
import type { Plan } from '../src/plan.js'
import { RESULT_SCHEMA_VERSION, type RunResult } from '../src/result.js'
import { renderPlanSummary, renderRunSummary } from '../src/job-summary.js'

// The plan and execute jobs' summaries (#472): each criterion by its words,
// what was planned for it or why nothing was, and how it came out.

const ARTIFACT = ['https:', '//github.com/octocat/app/actions/runs/1/artifacts/3'].join('')

const plan: Plan = {
  schemaVersion: '1',
  criteria: [
    {
      id: 'c-37b1fc031c7257f5',
      text: 'The health endpoint answers 200 with the version',
      checks: [
        { kind: 'http', name: 'health', request: { method: 'GET', path: '/health' }, expect: { status: 200 } } as never,
        { kind: 'flow', name: 'unit', suite: 'unit', filter: 'health' },
      ],
      proofNote: 'the version is only shown to a signed-in request',
    },
    { id: 'c-9f688d18739ea18e', text: 'The sign-in page | renders `fast`', checks: [{ kind: 'a11y', name: 'audit-signin' } as never] },
    { id: 'c-51d4fa0ed05be1dc', text: 'The judge never quotes a provider error', unplannable: 'no declared command runs this test' },
    { id: 'c-0', text: 'A flow', checks: [{ kind: 'flow', name: 'sign-in', actions: [] }, { kind: 'command', name: 'lint', command: 'pnpm lint' }] },
  ],
  timing: [
    { criteria: ['c-37b1fc031c7257f5', 'c-9f688d18739ea18e'], outcome: 'planned', durationMs: 12345, turns: 4 },
    { criteria: ['c-51d4fa0ed05be1dc', 'c-0'], outcome: 'failed', durationMs: 30000, turns: 9 },
  ],
}

function rows(markdown: string): string[] {
  return markdown.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| ---'))
}

test('the plan summary names each criterion by its words and gives the kind of check planned, or why it is unplannable (#472)', () => {
  const summary = renderPlanSummary(plan)
  expect(summary.split('\n')[0]).toBe('## QARE plan: 4 criteria, 3 planned, 1 unplannable')
  const table = rows(summary)
  expect(table[0]).toBe('| # | criterion | planned check | why |')
  expect(table[1]).toBe('| 1 | `The health endpoint answers 200 with the version` (`c-37b1fc031c7257f5`) | http `health`, suite `unit` | `the version is only shown to a signed-in request` |')
  expect(table[2]).toBe('| 2 | `` The sign-in page \\| renders `fast` `` (`c-9f688d18739ea18e`) | audit `audit-signin` |  |')
  expect(table[3]).toBe('| 3 | `The judge never quotes a provider error` (`c-51d4fa0ed05be1dc`) | none: unplannable | `no declared command runs this test` |')
  expect(table[4]).toBe('| 4 | `A flow` (`c-0`) | flow `sign-in`, command `lint` |  |')
})

test('the planning time table names criteria by their row, never by id alone (#472)', () => {
  const summary = renderPlanSummary(plan)
  const table = rows(summary)
  expect(table).toContain('| criteria | outcome | seconds | model turns |')
  expect(table).toContain('| 1, 2 | planned | 12.3 | 4 |')
  expect(table).toContain('| 3, 4 | failed | 30 | 9 |')
  expect(summary).toContain('Slowest: criteria 3, 4, 30 s over 9 model turns.')
  expect(summary.split('\n').filter((line) => line.startsWith('| 1, 2') || line.startsWith('| 3, 4')).join('\n')).not.toContain('c-')
  // A plan made without a model has no timing, and the summary has no time table.
  expect(renderPlanSummary({ ...plan, timing: undefined } as Plan)).not.toContain('model turns')
})

test('a plan summary is published redacted', () => {
  const token = ['ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('')
  const summary = renderPlanSummary({ schemaVersion: '1', criteria: [{ id: 'c', text: `uses ${token}`, unplannable: `needs ${token}` }] })
  expect(summary).not.toContain(token)
})

const executed: RunResult = {
  schemaVersion: RESULT_SCHEMA_VERSION,
  verdict: 'blocked',
  criteria: [
    { id: 'c-51d4fa0ed05be1dc', text: 'The judge never quotes a provider error', outcome: 'unverified', reason: 'the planner could not plan it: no declared command runs this test' },
    { id: 'c-0', text: 'A flow', outcome: 'proven', evidence: ['checks/c-0/0/stdout.txt'] },
  ],
}

test('the execute summary gives the counts and, per criterion, its words and the reason in plain words, not the verdict rule (#472)', () => {
  const summary = renderRunSummary(executed, ARTIFACT)
  expect(summary.split('\n')[0]).toBe('## QARE run, before the judge reviews it: blocked')
  expect(summary).toContain('Criteria: 1 proven, 0 failed, 1 unverified.')
  const table = rows(summary)
  expect(table[1]).toBe('| `The judge never quotes a provider error` (`c-51d4fa0ed05be1dc`) | unverified | `the planner could not plan it: no declared command runs this test`<br>**Next** Identify a runnable check and declare it in the QA profile. |  |')
  expect(table[2]).toContain(`[1 file](<${ARTIFACT}>) in \`checks/c-0/0/\``)
  expect(summary).not.toContain('every criterion left unverified')
  expect(summary).toContain('The judge reviews this evidence next')
  // Without an uploaded artifact nothing is linked.
  expect(renderRunSummary(executed, undefined)).not.toContain('](<')
})
