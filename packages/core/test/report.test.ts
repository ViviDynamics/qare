import { expect, test } from 'vitest'
import { RESULT_SCHEMA_VERSION, type CriterionResult, type RunResult } from '../src/result.js'
import { CHECK_RUN_SUMMARY_LIMIT, escapeWorkflowData, escapeWorkflowProperty, renderBlockedAnnotation, renderCheckRun, renderComment, renderReport } from '../src/evidence.js'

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
  expect(cells(row).map((cell) => cell.trim())).toEqual(['`boot`', 'unverified', '`could not verify (environment): compose never came up`<br>**Next** Inspect the run log and restore the missing prerequisite before rerunning.', ''])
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

test('a criterion whose check ran nothing keeps its reason as it is, and is not blamed on the environment (#529)', () => {
  const reason = 'the check ran nothing: it exited 77, which its declared command names as running nothing, and said: unit-test: no test ran, so this proves nothing: no build'
  const result = run('blocked', [{ id: 'c-1', text: 'The unit test passes', outcome: 'unverified', reason }])
  for (const body of [renderComment(result, { kind: 'artifact', url: ARTIFACT }), renderReport(result, { kind: 'artifact', url: ARTIFACT })]) {
    expect(body).toContain(`\`${reason}\``)
    expect(body).not.toContain('(environment)')
  }
  expect(renderComment(result, { kind: 'artifact', url: ARTIFACT })).toContain(
    'Criteria whose check ran nothing say why in their reason: the check found nothing to run here, so nothing was disproven, and that is not a code defect.',
  )
})

// #476: a blocked run stays green, so the publish job says so on the run with
// one warning annotation that carries the verdict, the counts and the comment.
test('a blocked verdict gives one warning annotation with the verdict, the counts and the comment (#476)', () => {
  const line = renderBlockedAnnotation(blocked, COMMENT)
  expect(line).toBe(`::warning title=QARE verdict::QARE verdict: blocked, 1 proven, 0 failed, 1 unverified. The report is the pull request comment: ${COMMENT}`)
  // One line, so the runner reads one command.
  expect(line?.split('\n')).toHaveLength(1)
})

test('a passed, failed, refused or waived verdict gives no annotation (#476)', () => {
  for (const verdict of ['passed', 'failed', 'refused', 'waived'] as const)
    expect(renderBlockedAnnotation({ ...blocked, verdict }, COMMENT)).toBeUndefined()
})

test('the annotation carries no criterion text or reason, whatever they hold (#476)', () => {
  const hostile = run('blocked', [
    { id: 'c-1', text: 'evil\n::error::injected %0A', outcome: 'unverified', reason: 'x\r\n::add-mask::y' },
    { id: 'c-2', text: '::stop-commands::t', outcome: 'failed', evidence: [], reason: 'boom' },
  ])
  const line = renderBlockedAnnotation(hostile, COMMENT) ?? ''
  expect(line).toBe(`::warning title=QARE verdict::QARE verdict: blocked, 0 proven, 1 failed, 1 unverified. The report is the pull request comment: ${COMMENT}`)
  for (const word of ['evil', 'injected', 'add-mask', 'stop-commands', 'boom', 'c-1']) expect(line).not.toContain(word)
})

test('the comment URL is escaped as workflow command data, and one that is not an https URL is left out (#476)', () => {
  // A % in the URL is escaped, so it never decodes to a line break.
  const line = renderBlockedAnnotation(blocked, `${COMMENT}%0A::error::x`) ?? ''
  expect(line.split('\n')).toHaveLength(1)
  expect(line).toContain(`${COMMENT}%250A::error::x`)
  expect(line).not.toMatch(/[^5]0A::error/)
  // A URL with a line break, a space, or no https is not a comment URL at all.
  for (const odd of [`${COMMENT}\r\n::error::x`, `${COMMENT} y`, 'javascript:alert(1)', EVIL.replace('https:', 'http:')]) {
    const text = renderBlockedAnnotation(blocked, odd) ?? ''
    expect(text).toContain('The pull request comment was not posted')
    expect(text).not.toMatch(/error|javascript|evil|\r/)
  }
})

test('a blocked run whose comment was not posted says where the report is instead (#476)', () => {
  expect(renderBlockedAnnotation(blocked, undefined)).toBe(
    "::warning title=QARE verdict::QARE verdict: blocked, 1 proven, 0 failed, 1 unverified. The pull request comment was not posted; the report is in this job's summary.",
  )
})

test('workflow command data escapes %, CR and LF, and a property also escapes : and , (#476)', () => {
  expect(escapeWorkflowData('100% a\r\nb')).toBe('100%25 a%0D%0Ab')
  expect(escapeWorkflowProperty('a: b, c%\n')).toBe('a%3A b%2C c%25%0A')
})

test('a posted comment and job report give each unverified criterion its own next step for empty selection and thin evidence (#603)', () => {
  const selection = 'the check ran nothing: filter matched zero tests'
  const finding = 'the receipt does not show the amount'
  const result = run('blocked', [
    { id: 'filter', outcome: 'unverified', reason: selection },
    { id: 'receipt', outcome: 'unverified', reason: 'verifier: ' + finding, evidence: ['receipt/page.png'] },
    { id: 'paid', outcome: 'proven', evidence: ['paid/response.json'] },
  ])
  const before = structuredClone(result)
  const links = { kind: 'artifact', url: ARTIFACT } as const
  const check = renderCheckRun(result, { links })
  for (const markdown of [renderComment(result, links), renderReport(result, links), check.summary]) {
    const rows = tableRows(markdown)
    expect(rows[1]).toContain(selection)
    expect(rows[1]).toContain('**Next** Check the test filter')
    expect(rows[2]).toContain(finding)
    expect(rows[2]).toContain('**Next** Add an assertion')
    expect(rows[2]).toContain('[1 file](<' + ARTIFACT + '>)')
    expect(rows[3]).not.toContain('**Next**')
    expect(rows.slice(1).map(row => cells(row).length)).toEqual([4, 4, 4])
  }
  expect(check.conclusion).toBe('neutral')
  expect(result).toEqual(before)
})

test('a failed model call during planning gets different guidance from a missing check and preserves redaction and evidence (#603)', () => {
  const reason = 'the planner could not plan it: planning failed (the model call failed)'
  const token = ['ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('')
  const result = run('blocked', [
    { id: 'model', outcome: 'unverified', reason },
    { id: 'command', outcome: 'unverified', reason: 'the planner could not plan it: no declared command runs this test' },
    { id: 'review', outcome: 'unverified', reason: 'verifier did not answer: ' + token, evidence: ['review/stdout.txt'] },
  ])
  const before = structuredClone(result)
  const links = { kind: 'artifact', url: ARTIFACT } as const
  const comment = renderComment(result, links)
  const report = renderReport(result, links)
  const check = renderCheckRun(result, { links })
  expect(comment.split('\n')).toContain('## QARE run: blocked')
  expect(report.split('\n')[0]).toBe('## QARE verdict: blocked')
  expect(check.summary.split('\n')[0]).toBe('verdict blocked: 0 proven, 0 failed, 3 unverified')
  expect(check.conclusion).toBe('neutral')
  for (const markdown of [comment, report, check.summary]) {
    const rows = tableRows(markdown)
    expect(rows[1]).toContain(reason)
    expect(rows[1]).toContain('**Next** Check model availability')
    expect(rows[2]).toContain('**Next** Identify a runnable check')
    expect(rows[3]).toContain('**Next** Check the judge log')
    expect(rows[3]).toContain('[1 file](<' + ARTIFACT + '>)')
    expect(markdown).not.toContain(token)
    expect(markdown).toContain('[redacted]')
  }
  expect(result).toEqual(before)
})

test.each([
  ['compose build exited 1: the model call failed', 'build log'],
  ['the planner could not plan it: planning failed (PlanStepError: the planning run did not complete (stop reason max_tokens))', 'smaller batch'],
  ["the planner could not plan it (outside a pull request's reach: release): requires publishing", 'named stage'],
  ['  ', 'original run log'],
  ['check timed out after 90000ms', 'last completed step'],
  ["the planner could not plan it: its only check is another criterion's, after one correction", 'distinct assertion'],
  ['refused: missing stub', 'declared boundary'],
  ['the check ran nothing: the model call failed', 'test filter'],
  ['verifier: the model call failed to show the value', 'Add an assertion'],
  ['quarantined (flaky)', 'flaky check'],
  ['waived by reviewer', 'human confirmation'],
])('next steps follow the recorded cause of %s (#603)', (reason, fragment) => {
  const result = run('blocked', [{ id: 'one', outcome: 'unverified', reason }])
  const row = tableRows(renderReport(result, { kind: 'artifact' }))[1]!
  expect(row.split('**Next** ')[1]).toContain(fragment)
})
