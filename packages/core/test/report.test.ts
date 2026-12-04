import { expect, test } from 'vitest'
import { RESULT_SCHEMA_VERSION, type CriterionResult, type RunResult } from '../src/result.js'
import { CHECK_RUN_SUMMARY_LIMIT, renderCheckRun, renderComment, renderReport } from '../src/evidence.js'

// The report a reader finds on the run page, the check run and the comment (#472).

const ARTIFACT = ['https:', '//github.com/octocat/app/actions/runs/1/artifacts/2'].join('')
const COMMENT = ['https:', '//github.com/octocat/app/pull/7#issuecomment-9'].join('')
const EVIL = ['https:', '//evil.example'].join('')

function run(verdict: RunResult['verdict'], criteria: CriterionResult[]): RunResult {
  return { schemaVersion: RESULT_SCHEMA_VERSION, verdict, criteria }
}

const blocked = run('blocked', [
  {
    id: 'c-37b1fc031c7257f5',
    text: 'A model or proxy error that ends a verifier batch is published as a fixed reason that names the failure class and nothing else',
    outcome: 'unverified',
    reason: 'the planner could not plan it: no declared command runs this test',
  },
  {
    id: 'c-9f688d18739ea18e',
    text: 'The check run says what was found',
    outcome: 'proven',
    evidence: ['checks/c-9f688d18739ea18e/0/stdout.txt', 'checks/c-9f688d18739ea18e/0/command.json', 'checks/c-9f688d18739ea18e/1/stdout.txt'],
  },
])

/** The cells of a Markdown table row, split on the pipes GitHub splits on (unescaped ones). */
function cells(row: string): string[] {
  return row.replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/)
}

function tableRows(markdown: string): string[] {
  return markdown.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| ---'))
}

test('the report is headed by the verdict and has one row per criterion: its text, outcome, reason and evidence (#472)', () => {
  const report = renderReport(blocked, { kind: 'artifact', url: ARTIFACT }, { commentUrl: COMMENT })
  expect(report.split('\n')[0]).toBe('## QARE verdict: blocked')
  expect(report).toContain('Criteria: 1 proven, 0 failed, 1 unverified.')
  const rows = tableRows(report)
  expect(rows[0]).toBe('| criterion | outcome | reason | evidence |')
  expect(rows).toHaveLength(3)
  // The text comes first, shortened as the comment shortens it, with the id beside it.
  expect(rows[1]).toContain('`A model or proxy error that ends a verifier batch is published as a fixed reason that names the fai…` (`c-37b1fc031c7257f5`)')
  // The reason in plain words, not the rule that chose the verdict.
  expect(rows[1]).toContain('`the planner could not plan it: no declared command runs this test`')
  expect(rows[1]).not.toContain('(environment)')
  // One evidence link per criterion, to the artifact, naming where in it the files are.
  expect(rows[2]).toContain(`[3 files](<${ARTIFACT}>) in \`checks/c-9f688d18739ea18e/\``)
  expect(report).toContain(`[the pull request comment](<${COMMENT}>)`)
})

test('a run that recorded no criterion has no table, only the verdict and the counts', () => {
  const report = renderReport(run('refused', []), { kind: 'artifact' })
  expect(report).toContain('## QARE verdict: refused')
  expect(report).toContain('Criteria: 0 proven, 0 failed, 0 unverified.')
  expect(report).not.toContain('| criterion |')
})

test('a criterion with no text is named by its id, and one with no evidence has an empty evidence cell', () => {
  const report = renderReport(run('blocked', [{ id: 'boot', outcome: 'unverified', reason: 'compose never came up' }]), { kind: 'artifact' })
  const row = tableRows(report)[1] ?? ''
  expect(cells(row).map((cell) => cell.trim())).toEqual(['`boot`', 'unverified', '`could not verify (environment): compose never came up`', ''])
})

test('a hostile criterion text cannot break the table, inject HTML, links or mentions, or end its code span (#472)', () => {
  const hostile = run('failed', [
    {
      id: 'c-1',
      text: `pipes | break \`rows\` \`\`\` <script>alert(1)</script> [click](${EVIL}) @octocat\n| injected | row |`,
      outcome: 'failed',
      evidence: ['checks/c-1/0/stdout.txt'],
      reason: 'it said | no <img src=x onerror=alert(1)> `` and\nmore',
    },
  ])
  for (const markdown of [
    renderReport(hostile, { kind: 'artifact', url: ARTIFACT }),
    renderCheckRun(hostile, { links: { kind: 'artifact', url: ARTIFACT } }).summary,
    renderComment(hostile, { kind: 'artifact', url: ARTIFACT }),
  ]) {
    const rows = tableRows(markdown)
    expect(rows[0]).toBe('| criterion | outcome | reason | evidence |')
    // Header and one row: the newline in the text injected no row of its own.
    expect(rows).toHaveLength(2)
    expect(cells(rows[1] ?? '')).toHaveLength(4)
    const [criterion, , reason] = cells(rows[1] ?? '')
    // Every piece of untrusted text sits inside one code span, where nothing renders.
    for (const cell of [criterion ?? '', reason ?? '']) {
      const spans = cell.trim().match(/^(`+)[^`]?[\s\S]*?\1/)
      expect(spans, cell).not.toBeNull()
    }
    expect(criterion).toMatch(/^ ````/)
    expect(markdown).not.toMatch(/^<script>/m)
    // Outside its code spans, the only link left is the uploaded artifact.
    const rendered = markdown.replace(/(`+)[\s\S]*?\1/g, '')
    expect(rendered).not.toContain('<script>')
    expect(rendered).not.toContain('<img')
    expect(rendered).not.toContain('@octocat')
    expect(new Set([...rendered.matchAll(/\]\(([^)]*)\)/g)].map((match) => match[1]))).toEqual(new Set([`<${ARTIFACT}>`]))
  }
})

test('reasons are published redacted in the report and the check run', () => {
  const secret = run('failed', [{ id: 'c-1', outcome: 'failed', evidence: [], reason: 'login with Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789 failed' }])
  expect(renderReport(secret, { kind: 'artifact' })).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
  expect(renderCheckRun(secret).summary).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
})

test('the check run carries the verdict line and the same table as the report (#472)', () => {
  const links = { kind: 'artifact', url: ARTIFACT } as const
  const checkRun = renderCheckRun(blocked, { links, commentUrl: COMMENT })
  expect(checkRun.summary.split('\n')[0]).toBe('verdict blocked: 1 proven, 0 failed, 1 unverified')
  expect(checkRun.conclusion).toBe('neutral')
  expect(tableRows(checkRun.summary)).toEqual(tableRows(renderReport(blocked, links, { commentUrl: COMMENT })))
  expect(checkRun.summary).toContain(`[the pull request comment](<${COMMENT}>)`)
})

test('a check run summary past GitHub limit is cut by rows, with a note that links to the comment (#472)', () => {
  const many = run(
    'failed',
    Array.from({ length: 400 }, (_, index) => ({
      id: `c-${index}`,
      text: `criterion ${index}`,
      outcome: 'failed' as const,
      evidence: [`checks/c-${index}/0/stdout.txt`],
      reason: `failure ${index}: ${'x'.repeat(300)}`,
    })),
  )
  const summary = renderCheckRun(many, { links: { kind: 'artifact', url: ARTIFACT }, commentUrl: COMMENT }).summary
  expect(summary.length).toBeLessThanOrEqual(CHECK_RUN_SUMMARY_LIMIT)
  expect(CHECK_RUN_SUMMARY_LIMIT).toBeLessThanOrEqual(65535)
  const shown = tableRows(summary).length - 1
  expect(shown).toBeGreaterThan(0)
  expect(shown).toBeLessThan(400)
  expect(summary).toContain(`The table is cut at ${shown} of 400 criteria to fit a check run; every criterion is in [the pull request comment](<${COMMENT}>).`)
  // Rows are whole: the last one shown ends its row.
  expect(tableRows(summary).at(-1)).toMatch(/\|$/)
  // A summary that fits is never cut.
  expect(renderCheckRun(blocked).summary).not.toContain('The table is cut')
})

test('a criterion the planner could not plan is not blamed on the environment (#472)', () => {
  const body = renderComment(blocked, { kind: 'artifact', url: ARTIFACT })
  expect(body).not.toContain('could not verify (environment): the planner')
  expect(body).toContain('a gap in what this run could check, not a code defect')
})
