import { expect, test } from 'vitest'
import {
  RESULT_SCHEMA_VERSION,
  parseResult,
  type FailedCriterionResult,
  type RunResult,
  type UnverifiedCriterionResult,
} from '../src/result.js'
import {
  renderCheckRun,
  renderComment,
  type CheckRunPayload,
  type EvidencePoster,
} from '../src/evidence.js'

function result(
  verdict: RunResult['verdict'],
  criteria: RunResult['criteria'],
  jobId?: string,
): RunResult {
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict,
    criteria,
    ...(jobId === undefined ? {} : { job: { id: jobId } }),
  }
}

function failed(id: string, evidence: string[], reason?: string): FailedCriterionResult {
  return reason === undefined
    ? { id, outcome: 'failed', evidence }
    : { id, outcome: 'failed', evidence, reason } as FailedCriterionResult
}

function unverified(id: string, reason: string, evidence?: string[]): UnverifiedCriterionResult {
  return evidence === undefined
    ? { id, outcome: 'unverified', reason }
    : { id, outcome: 'unverified', reason, evidence }
}

const allProven = result('passed', [
  {
    id: 'payout-1099-notice',
    outcome: 'proven',
    evidence: ['checks/payout-1099-notice/1/stdout.txt', 'checks/payout-1099-notice/2/page.png'],
  },
], 'job-7')

const mixed = result('failed', [
  { id: 'payout-1099-notice', outcome: 'proven', evidence: ['checks/payout-1099-notice/1/stdout.txt'] },
  failed('ledger-export-csv', ['checks/ledger-export-csv/1/stdout.txt'], 'export wrote 0 rows | expected 3'),
  unverified('multi-currency-totals', 'staging unreachable | no vpn', ['checks/multi-currency-totals/1/attempt.log']),
], 'job-9')

const blocked = result('blocked', [
  unverified('boot-health', 'the app never became healthy under the pinned compose profile', ['evidence/boot/compose.log']),
])

test('an all-proven run renders the table, the passed verdict and a success check run', () => {
  const body = renderComment(allProven)
  expect(body).toContain('## QARE run: passed (job job-7)')
  expect(body).toContain('| criterion | outcome | reason |')
  expect(body).toContain('| payout-1099-notice | proven |  |')

  const checkRun = renderCheckRun(allProven)
  expect(checkRun.title).toBe('QARE')
  expect(checkRun.summary.split('\n')[0]).toBe('verdict passed: 1 proven, 0 failed, 0 unverified')
  expect(checkRun.conclusion).toBe('success')
})

test('a mixed run populates the reason column and maps failed to failure', () => {
  const body = renderComment(mixed)
  expect(body).toContain('| ledger-export-csv | failed | export wrote 0 rows \\| expected 3 |')
  expect(body).toContain(
    '| multi-currency-totals | unverified | could not verify (environment): staging unreachable \\| no vpn |',
  )

  const checkRun = renderCheckRun(mixed)
  expect(checkRun.title).toBe('QARE')
  expect(checkRun.summary.split('\n')[0]).toBe('verdict failed: 1 proven, 1 failed, 1 unverified')
  expect(checkRun.conclusion).toBe('failure')
})

test('blocked, refused and waived map to neutral check runs', () => {
  expect(renderCheckRun(blocked).conclusion).toBe('neutral')
  expect(renderCheckRun(result('refused', [])).conclusion).toBe('neutral')
  expect(renderCheckRun(result('waived', [])).conclusion).toBe('neutral')
})

test('a caller can opt in to a blocked verdict failing its check run, and nothing else moves (#380)', () => {
  expect(renderCheckRun(blocked, { blocked: 'neutral' }).conclusion).toBe('neutral')
  const gated = renderCheckRun(blocked, { blocked: 'failure' })
  expect(gated.conclusion).toBe('failure')
  // The summary says why a run that disproved nothing is red.
  expect(gated.summary).toContain('blocked is reported as failing by the caller')
  expect(renderCheckRun(blocked).summary).not.toContain('caller')
  for (const verdict of ['refused', 'waived'] as const)
    expect(renderCheckRun(result(verdict, []), { blocked: 'failure' }).conclusion).toBe('neutral')
  expect(renderCheckRun(allProven, { blocked: 'failure' }).conclusion).toBe('success')
  expect(renderCheckRun(mixed, { blocked: 'failure' }).conclusion).toBe('failure')
})

test('evidence links reference only files from the evidence arrays', () => {
  const body = renderComment(mixed)
  expect(body).toContain(
    '- payout-1099-notice: [stdout.txt](<checks/payout-1099-notice/1/stdout.txt>)',
  )
  expect(body).toContain('- ledger-export-csv: [stdout.txt](<checks/ledger-export-csv/1/stdout.txt>)')
  expect(body).toContain(
    '- multi-currency-totals: [attempt.log](<checks/multi-currency-totals/1/attempt.log>)',
  )
  const links = [...body.matchAll(/\]\(<([^)]+)>\)/g)].map(match => match[1])
  expect(links).toEqual([
    'checks/payout-1099-notice/1/stdout.txt',
    'checks/ledger-export-csv/1/stdout.txt',
    'checks/multi-currency-totals/1/attempt.log',
  ])
  expect(body).not.toMatch(/https?:\/\//)
})

test('a criterion with empty evidence renders no links', () => {
  const body = renderComment(result('blocked', [unverified('boot-health', 'compose never came up')]))
  expect(body).not.toContain('Details:')
  expect(body).not.toMatch(/\]\(/)
})

test('the comment never embeds environment secrets', () => {
  const previous = process.env.GITHUB_TOKEN
  process.env.GITHUB_TOKEN = 'ghs_supersecret_token'
  try {
    const body = renderComment(mixed)
    expect(body).not.toContain('ghs_supersecret_token')
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previous
  }
})

class FakeEvidencePoster implements EvidencePoster {
  readonly commentBodies: string[] = []
  readonly payloads: CheckRunPayload[] = []

  async postComment(body: string): Promise<void> {
    this.commentBodies.push(body)
  }

  async createCheckRun(payload: CheckRunPayload): Promise<void> {
    this.payloads.push(payload)
  }
}

test('nothing posts on its own; the fake poster records exactly the rendered output', async () => {
  const poster = new FakeEvidencePoster()
  const body = renderComment(mixed)
  const payload = renderCheckRun(mixed)
  await poster.postComment(body)
  await poster.createCheckRun(payload)
  expect(poster.commentBodies).toEqual([body])
  expect(poster.payloads).toEqual([payload])
})

test('the rendered comment is pinned in full: regressions to order or wording fail', () => {
  expect(renderComment(mixed)).toBe(
    '## QARE run: failed (job job-9)\n' +
      '\n' +
      'Criteria: 1 proven, 1 failed, 1 unverified.\n' +
      '\n' +
      'Model tokens: plan not recorded; judge not recorded.\n' +
      '\n' +
      '| criterion | outcome | reason |\n' +
      '| --- | --- | --- |\n' +
      '| payout-1099-notice | proven |  |\n' +
      '| ledger-export-csv | failed | export wrote 0 rows \\| expected 3 |\n' +
      '| multi-currency-totals | unverified | could not verify (environment): staging unreachable \\| no vpn |\n' +
      '\n' +
      'Details:\n' +
      '\n' +
      '- payout-1099-notice: [stdout.txt](<checks/payout-1099-notice/1/stdout.txt>)\n' +
      '- ledger-export-csv: [stdout.txt](<checks/ledger-export-csv/1/stdout.txt>)\n' +
      '- multi-currency-totals: [attempt.log](<checks/multi-currency-totals/1/attempt.log>)\n' +
      '\n' +
      'Unverified criteria could not verify (environment) — that is not a code defect.',
  )
})

test('a verifier that could not check is not blamed on the environment', () => {
  const body = renderComment({
    schemaVersion: '1',
    verdict: 'blocked',
    criteria: [{ id: 'c1', outcome: 'unverified', reason: 'verifier did not answer: HTTP 524', evidence: ['c1/out.txt'] }],
  })
  expect(body).toContain('| c1 | unverified | not independently checked: verifier did not answer: HTTP 524 |')
  expect(body).toContain('the verifier could not review them')
  expect(body).not.toContain('(environment)')
})

test('a check the verifier was never asked to review is unverified without an environment failure', () => {
  const reason = 'the verifier was not asked about it, so nothing checked the proof'
  const body = renderComment(result('blocked', [unverified('c1', reason)]))
  expect(body).toContain(`not independently checked: ${reason}`)
  expect(body).not.toContain('could not verify (environment)')
})

test('a verifier finding shows as the failed criterion reason', () => {
  const body = renderComment({
    schemaVersion: '1',
    verdict: 'failed',
    criteria: [{ id: 'c1', outcome: 'failed', evidence: ['c1/out.txt'], reason: 'verifier: 0 rows exported' }],
  })
  expect(body).toContain('| c1 | failed | verifier: 0 rows exported |')
})

// Posted on a pull request, a relative path resolves to nothing. Rule 4: the
// only link is to what was uploaded, the run's evidence artifact.
test('a posted comment names evidence files and links only to the uploaded artifact', () => {
  const url = ['https:', '//github.com/octocat/qare/actions/runs/1/artifacts/2'].join('')
  const body = renderComment(mixed, { kind: 'artifact', url })

  // One link per criterion (#472), to the artifact, naming where in it the files are.
  expect(body).toContain(`| \`payout-1099-notice\` | proven |  | [1 file](<${url}>) in \`checks/payout-1099-notice/1/\` |`)
  expect(body).toContain(`[evidence artifact](<${url}>)`)
  expect(body).not.toContain('Details:')
  expect(body).not.toContain('](<checks/')
  expect(new Set([...body.matchAll(/\]\(<([^>]+)>\)/g)].map((match) => match[1]))).toEqual(new Set([url]))
})

test('with no artifact uploaded, a posted comment links nothing and says so', () => {
  const body = renderComment(mixed, { kind: 'artifact' })

  expect(body).not.toContain('](')
  expect(body).toContain('named but not linked')
})

test('a backtick in an evidence path cannot break out of its code span', () => {
  const body = renderComment(
    result('passed', [{ id: 'c1', outcome: 'proven', evidence: [['checks/c1/a`](<https:', '//evil>)`.txt'].join('')] }]),
    { kind: 'artifact' },
  )

  // The directory is shown exactly, fenced by more backticks than it contains.
  expect(body).toContain(['| `c1` | proven |  | 1 file in ``checks/c1/a`](<https:', '//`` |'].join(''))
})

// A reason can carry text a model wrote. On a pull request it must not
// render as a link, HTML or a mention: rule 4 allows one link, the artifact.
test('posted reasons and ids are inert: no link, HTML or mention renders from them', () => {
  const evil = ['see [proof](https:', '//evil.example) <a href="x">y</a> @someone | tail'].join('')
  const body = renderComment(
    result('failed', [{ id: 'c1', outcome: 'failed', evidence: ['c1/out.txt'], reason: evil } as FailedCriterionResult]),
    { kind: 'artifact', url: ['https:', '//github.com/o/r/actions/runs/1/artifacts/2'].join('') },
  )

  const row = body.split('\n').find(line => line.startsWith('| `c1`')) ?? ''
  expect(row.startsWith(['| `c1` | failed | `see [proof](https:', '//evil.example) <a href="x">y</a> @someone \\| tail` | [1 file](<'].join(''))).toBe(true)
})

test('the uploaded artifact is linked even when no criterion lists a file', () => {
  const url = ['https:', '//github.com/o/r/actions/runs/1/artifacts/2'].join('')
  const body = renderComment(result('refused', []), { kind: 'artifact', url })

  expect(body).toContain(`[evidence artifact](<${url}>)`)
})

// A screenshot pushed to the qa-assets branch links there, so it keeps
// resolving after the artifact expires (ADR-0002). Files that were not pushed
// have no entry, so they stay named but never linked (rule 4).
test('a pushed screenshot links to the branch; a file that was not pushed does not', () => {
  const url = ['https:', '//github.com/octocat/qare/actions/runs/1/artifacts/2'].join('')
  const screenshot = ['https:', '//github.com/octocat/qare/raw/qa-assets/runs/2026-09-25/abc/page.png'].join('')
  const body = renderComment(allProven, {
    kind: 'artifact',
    url,
    screenshots: { 'checks/payout-1099-notice/2/page.png': screenshot },
  })

  expect(body).toContain(`[2 files](<${url}>) in \`checks/payout-1099-notice/\`, [\`page.png\`](<${screenshot}>) |`)
  expect(body).not.toContain('`checks/payout-1099-notice/2/page.png`')
  expect(body).not.toContain('`checks/payout-1099-notice/1/stdout.txt`')
})

test('a screenshot link text is escaped like the other link texts', () => {
  const screenshot = ['https:', '//github.com/octocat/qare/raw/qa-assets/runs/2026-09-25/x.png'].join('')
  const body = renderComment(
    result('failed', [failed('c1', ['checks/c1/0/pa[ge].png'])]),
    { kind: 'artifact', screenshots: { 'checks/c1/0/pa[ge].png': screenshot } },
  )

  expect(body).toContain(`[\`pa[ge].png\`](<${screenshot}>)`)
})

test('the comment names where the run executed', () => {
  const versions = { qare: '2026.9.0', node: '24.5.0', nareContract: 1 }
  const native = result('passed', [{ id: 'c1', outcome: 'proven', evidence: ['checks/c1/0/stdout.txt'] }])
  native.environment = { execution: 'native', versions }
  const body = renderComment(native)
  expect(body).toContain('Executed natively on a host with qare 2026.9.0, node 24.5.0, nare contract 1.')
  expect(body).not.toContain('Executed in a container')

  const containerised = result('passed', [{ id: 'c1', outcome: 'proven', evidence: ['checks/c1/0/stdout.txt'] }])
  containerised.environment = { execution: 'containerised', versions }
  expect(renderComment(containerised)).toContain('Executed in a container with qare 2026.9.0, node 24.5.0, nare contract 1.')
})

test('a result without an environment record says nothing about where it ran', () => {
  const body = renderComment(result('passed', [{ id: 'c1', outcome: 'proven', evidence: ['checks/c1/0/stdout.txt'] }]))
  expect(body).not.toContain('Executed')
})

test('the repairs a run made are named in its comment, applied and refused alike (#83)', () => {
  const run = result('passed', [
    {
      id: 'flow-83',
      outcome: 'proven',
      evidence: ['checks/flow-83/0/actions.log', 'checks/flow-83/0/repairs.json'],
      repairs: [
        {
          check: 'sign-in flow',
          action: 1,
          reference: 'role=button name=Save at=document/main/form "Log in"/button "Save"',
          repaired: 'role=button name=Save at=document/main/form "Sign in"/button "Save"',
          identity: 'same role, same accessible name, same landmark ancestry (main/form)',
          status: 'applied',
        },
        {
          check: 'sign-in flow',
          action: 2,
          reference: 'role=button name=Send at=document/main/form "Log in"/button "Send"',
          identity: 'same role, same accessible name, same landmark ancestry (main/form)',
          status: 'refused',
          refusedReason: 'the element sits under different landmarks',
        },
      ],
    },
  ])
  const body = renderComment(run)
  expect(body).toContain('## Locator repairs')
  expect(body).toContain(
    '| flow-83 | sign-in flow | 1 | role=button name=Save at=document/main/form "Log in"/button "Save" | role=button name=Save at=document/main/form "Sign in"/button "Save" | same role, same accessible name, same landmark ancestry (main/form) | applied |',
  )
  expect(body).toContain('| flow-83 | sign-in flow | 2 | role=button name=Send at=document/main/form "Log in"/button "Send" | the element sits under different landmarks | same role, same accessible name, same landmark ancestry (main/form) | refused |')
})

test('a run without repairs renders no repairs section (#83)', () => {
  expect(renderComment(allProven)).not.toContain('Locator repairs')
})

test('the comment lists what the accessibility audits found, existing violations included (#149)', () => {
  const run = result('failed', [
    { id: 'settings', outcome: 'proven', evidence: ['head/checks/settings/0/a11y.json'], a11y: { new: 0, existing: 2, accepted: 1, reported: 3, uncompared: 0 } },
    {
      id: 'billing',
      outcome: 'failed',
      evidence: ['head/checks/billing/0/a11y.json'],
      reason: '1 new accessibility violation: button-name on document/main/button (/billing)',
      a11y: { new: 1, existing: 0, accepted: 0, reported: 0, uncompared: 0 },
    },
    // Audited and clean: nothing to list.
    { id: 'about', outcome: 'proven', evidence: ['head/checks/about/0/a11y.json'], a11y: { new: 0, existing: 0, accepted: 0, reported: 0, uncompared: 0 } },
  ])
  const body = renderComment(run)
  expect(body).toContain('## Accessibility')
  expect(body).toContain('Only violations new at the head fail a criterion.')
  expect(body).toContain('| criterion | new | existing | accepted | reported | not compared | advisory |')
  expect(body).toContain('| settings | 0 | 2 | 1 | 3 | 0 | 0 |')
  expect(body).toContain('| billing | 1 | 0 | 0 | 0 | 0 | 0 |')
  expect(body).not.toContain('| about | 0 |')
  // The failure names the rule and the element in the table itself.
  expect(body).toContain('| billing | failed | 1 new accessibility violation: button-name on document/main/button (/billing) |')
})

test('the comment counts advisory violations and names why they decided nothing (#419)', () => {
  const reason = '4 accessibility violations reported as advisory (color-contrast on nav a (/)): the base revision has no usable .qa/ profile'
  const run = result('passed', [
    { id: 'signin', outcome: 'proven', evidence: ['head/checks/signin/1/a11y.json'], a11y: { new: 0, existing: 0, accepted: 0, reported: 0, uncompared: 0, advisory: 4 }, a11yAdvisory: reason },
  ])
  const body = renderComment(run)
  expect(body).toContain('| signin | 0 | 0 | 0 | 0 | 0 | 4 |')
  expect(body).toContain(`- signin, advisory: ${reason}`)
})

test('a run nothing audited, or whose audits found nothing, renders no accessibility section (#149)', () => {
  expect(renderComment(allProven)).not.toContain('Accessibility')
  const clean = result('passed', [{ id: 'about', outcome: 'proven', evidence: ['a11y.json'], a11y: { new: 0, existing: 0, accepted: 0, reported: 0, uncompared: 0 } }])
  expect(renderComment(clean)).not.toContain('## Accessibility')
})

const twoSided: RunResult = {
  ...result('failed', [
    {
      id: 'old-export',
      outcome: 'failed',
      evidence: ['head/checks/old-export/0/stdout.txt'],
      regression: true,
      base: { outcome: 'proven', evidence: ['base/checks/old-export/0/stdout.txt'] },
    },
    { id: 'new-filter', outcome: 'failed', evidence: ['head/checks/new-filter/0/stdout.txt'], regression: false, base: { outcome: 'failed', evidence: ['base/checks/new-filter/0/stdout.txt'] } },
    { id: 'new-page', outcome: 'proven', evidence: ['head/checks/new-page/0/stdout.txt'], base: { outcome: 'failed' } },
    {
      id: 'slow-report',
      outcome: 'proven',
      evidence: ['head/checks/slow-report/0/stdout.txt'],
      base: { outcome: 'not-compared', reason: "not run at the base: the base side's time budget of 10m was spent before this criterion ran" },
    },
  ]),
  base: { ref: 'origin/main', status: 'executed' },
}

test('a regression is named as one, apart from new behaviour that does not work yet (#147)', () => {
  const body = renderComment(twoSided)
  expect(body).toContain('The plan ran on both sides: at the base `origin/main` and at the head.')
  expect(body).toContain('| old-export | failed (regression) | regression: proven at the base, failed at the head |')
  expect(body).toContain('| new-filter | failed | not a regression: it failed at the base too, so this is behaviour that does not work yet |')
  // New behaviour that works says nothing more, and what was not run at the
  // base is not compared, never passed there.
  expect(body).toContain('| new-page | proven |  |')
  expect(body).toContain("| slow-report | proven | not compared with the base: not run at the base: the base side's time budget of 10m was spent before this criterion ran |")
})

test('a regression lists its base evidence beside its head evidence (#147)', () => {
  const body = renderComment(twoSided)
  expect(body).toContain('- old-export: [stdout.txt](<head/checks/old-export/0/stdout.txt>)')
  expect(body).toContain('- old-export at the base: [stdout.txt](<base/checks/old-export/0/stdout.txt>)')
  // Only a regression rests on the base's evidence, so only it lists any.
  expect(body).not.toContain('new-filter at the base')

  const posted = renderComment(twoSided, { kind: 'artifact', url: ['https:', '//example.test/artifact'].join('') })
  expect(posted).toContain('| `old-export` | failed (regression) | `regression: proven at the base, failed at the head` | [1 file](<')
  expect(posted).toContain('1 file at the base in `base/checks/old-export/0/` |')
  expect(posted).not.toContain('`new-filter` at the base')
})

test('a base side that did not run is said once, and no failure reads as compared (#147)', () => {
  const reason = 'the base side did not run: compose up exited 1'
  const body = renderComment({
    ...result('failed', [{ id: 'old-export', outcome: 'failed', evidence: ['head/checks/old-export/0/stdout.txt'], base: { outcome: 'not-compared', reason } }]),
    base: { ref: 'origin/main', status: 'not-executed', reason: 'compose up exited 1' },
  })
  expect(body).toContain('The base `origin/main` was not checked (compose up exited 1), so nothing was compared with it and no regression was looked for.')
  expect(body).toContain('| old-export | failed |  |')
  expect(body).not.toContain('regression:')

  // On a pull request the reason is text, never markup.
  const posted = renderComment(
    { ...result('failed', []), base: { ref: 'origin/main', status: 'not-executed', reason: 'see [here](x) <b>' } },
    { kind: 'artifact' },
  )
  expect(posted).toContain('was not checked (`see [here](x) <b>`)')
})

test('a waived criterion that regressed says why the run is still red (#147)', () => {
  const body = renderComment({
    ...result('failed', [{ id: 'old-export', outcome: 'unverified', reason: 'waived by human', regression: true, base: { outcome: 'proven' } }]),
    base: { ref: 'origin/main', status: 'executed' },
  })
  expect(body).toContain('| old-export | unverified (regression) | waived (human): waived by human; regression: proven at the base, failed at the head, which a waiver does not cover |')
})

test('the check run counts the regressions, and a one-sided run reads as it did (#147)', () => {
  expect(renderCheckRun(twoSided).summary.split('\n')[0]).toBe('verdict failed: 2 proven, 2 failed, 0 unverified; 1 regression against the base')
  expect(renderCheckRun(mixed).summary.split('\n')[0]).toBe('verdict failed: 1 proven, 1 failed, 1 unverified')
  expect(renderComment(mixed)).not.toContain('base')
})

test('the comment shows the message that proved a criterion: sender, subject, an excerpt and its links (#65)', () => {
  const link = ['https:', '//app.example.test/confirm?id=7'].join('')
  const run = result('passed', [
    {
      id: 'signup-mail',
      outcome: 'proven',
      evidence: ['checks/signup-mail/1/message.json'],
      mail: [
        {
          check: 'confirmation',
          from: 'App <no-reply@app.example.test>',
          subject: 'Confirm your account',
          excerpt: `Hello [redacted].\r\nOpen ${link} to confirm | or ignore this.`,
          links: [link, ['https:', '//app.example.test/help'].join('')],
        },
      ],
    },
    { id: 'no-mail', outcome: 'proven', evidence: ['checks/no-mail/0/stdout.txt'] },
  ])
  const body = renderComment(run, { kind: 'artifact' })
  expect(body).toContain('## Mail')
  expect(body).toContain('as the harness read it from the mail source')
  expect(body).toContain('| criterion | check | sender | subject | excerpt | links |')
  // Message text is a code span: a link, an @mention or a pipe in it renders
  // as text, and a link is only ever written for a file that was uploaded.
  expect(body).toContain(
    `| \`signup-mail\` | \`confirmation\` | \`App <no-reply@app.example.test>\` | \`Confirm your account\` | \`Hello [redacted].  Open ${link} to confirm \\| or ignore this.\` | \`${link}\` \`${['https:', '//app.example.test/help'].join('')}\` |`,
  )
  expect(body).not.toContain('| `no-mail` | `')
})

test('how a message was delivered sits beside it in the comment, in a column only a run that asserted it carries (#218)', () => {
  const run = result('passed', [
    {
      id: 'signup-mail',
      outcome: 'proven',
      evidence: ['checks/signup-mail/0/message.json'],
      mail: [
        {
          check: 'confirmation',
          from: 'App <no-reply@app.example.test>',
          subject: 'Confirm your account',
          excerpt: 'Hello.',
          links: [],
          delivery: 'spf=pass (app.example.test), dkim=pass (app.example.test), dmarc=pass (app.example.test), judged by mx.receiver.example; landed in inbox',
        },
        { check: 'receipt', from: 'App <no-reply@app.example.test>', subject: 'Your receipt', excerpt: 'Thanks.', links: [] },
      ],
    },
  ])
  const body = renderComment(run, { kind: 'artifact' })
  expect(body).toContain('| criterion | check | sender | subject | excerpt | links | delivery |')
  expect(body).toContain('| `Hello.` |  | `spf=pass (app.example.test), dkim=pass (app.example.test), dmarc=pass (app.example.test), judged by mx.receiver.example; landed in inbox` |')
  // A message whose check asserted nothing has an empty cell, not a claim.
  expect(body).toContain('| `signup-mail` | `receipt` | `App <no-reply@app.example.test>` | `Your receipt` | `Thanks.` |  |  |')
})

test('a run that read no mail renders no mail section (#65)', () => {
  expect(renderComment(allProven)).not.toContain('## Mail')
})

// Run metadata is result data, so a public comment must keep it inside text spans.
for (const field of ['qare', 'node', 'flavour', 'driver-name', 'driver-version', 'runner-detail'] as const) {
  test(`a posted comment keeps ${field} metadata inert`, () => {
    const text = ['v`1\n## extra @a-team [link](https:', '//example.test) <b>text</b> | tail'].join('')
    const run: RunResult = {
      ...allProven,
      environment: {
        execution: 'containerised',
        versions: { qare: field === 'qare' ? text : '1', node: field === 'node' ? text : '22', nareContract: 1 },
        image: {
          name: 'qare-web', ref: 'image:1', digest: 'image@sha256:abc',
          flavour: field === 'flavour' ? text : 'web',
          drivers: { [field === 'driver-name' ? text : 'chromium']: field === 'driver-version' ? text : '1' },
          versions: { qare: '1', node: '22', nare: '1' },
        },
        ...(field === 'runner-detail' ? { runnerSafety: [{ checklist: 'docker' as const, status: 'finding' as const, detail: text }] } : {}),
      },
    }
    // The loader accepts this free-form metadata: rendering must still be safe.
    const loaded = parseResult(run)
    const body = renderComment(loaded, { kind: 'artifact' })
    const expected = ['``v`1 ## extra @a-team [link](https:', '//example.test) <b>text</b> | tail``'].join('')
    expect(body).toContain(field === 'runner-detail' ? expected.replace('|', '\\|') : expected)
    expect(body).not.toContain('\n## extra')
    expect(body).toContain('## QARE run: passed')
  })
}

test('a posted profile name cannot render a mention or HTML', () => {
  const loaded = parseResult({ ...allProven, profiles: [{ name: 'profile` @a-team <b>text', verdict: 'passed', criteria: ['payout-1099-notice'] }] })
  expect(renderComment(loaded, { kind: 'artifact' })).toContain('### ``profile` @a-team <b>text``')
})

for (const provision of ['launched', 'installed', 'stopped'] as const) {
  test(`a posted ${provision} client driver cannot add markup`, () => {
    const run = parseResult({
      ...allProven,
      ...(provision === 'stopped' ? { verdict: 'blocked', criteria: [unverified('c1', 'build failed', ['provision.log'])] } : {}),
      client: {
        driver: 'driver`\n## extra @a-team <b>', executable: 'app', comparison: 'none',
        ...(provision === 'launched' ? {} : { artefact: { path: 'app.zip', source: 'prebuilt', kind: 'zip' } }),
      },
    })
    const body = renderComment(run, { kind: 'artifact' })
    expect(body).toContain('``driver` ## extra @a-team <b>`` build')
    expect(body).not.toContain('\n## extra')
  })
}

test('an empty driver name cannot consume the version code span fence', () => {
  const run = parseResult({ ...allProven, environment: {
    execution: 'containerised', versions: { qare: '1', node: '22', nareContract: 1 },
    image: { name: 'qare', ref: 'image:1', digest: 'image@sha256:abc', drivers: { '': 'v`1 @a-team <b>' }, versions: { qare: '1', node: '22', nare: '1' } },
  } })
  expect(renderComment(run, { kind: 'artifact' })).toContain('Drivers it ships:  ``v`1 @a-team <b>``.')
})

test('an uploaded screenshot filename remains text in both evidence and advisory links', () => {
  const path = 'checks/c1/0/pic` @a-team <b>\n.png'
  const url = ['https:', `//example.test/raw/${path}`].join('')
  const run = parseResult({
    ...allProven,
    criteria: [{ id: 'c1', outcome: 'proven', evidence: [path] }],
    advisory: { status: 'reviewed', screens: ['checks/c1/0'], findings: [{
      id: 'deadbeef', criterionId: 'c1', screen: 'checks/c1/0', category: 'label', severity: 'high', saw: 'a label', why: 'unclear', screenshot: path,
    }] },
  })
  const body = renderComment(run, { kind: 'artifact', screenshots: { [path]: url } })
  expect(body.split('[``pic` @a-team <b> .png``]')).toHaveLength(3)
  expect(body).toContain(['(<https:', '//example.test/raw/checks/c1/0/pic`%20@a-team%20%3Cb%3E%0A.png>)'].join(''))
  expect(body).not.toContain('<b>\n.png>')
})

test('each row shows the criterion text on one line beside its id (#373)', () => {
  const long = `Exporting the ledger writes every row,\nwith   totals ${'and more detail '.repeat(10)}`
  const body = renderComment(
    result('passed', [
      { id: 'c1', outcome: 'proven', evidence: [], text: 'The ledger exports to CSV.' },
      { id: 'c2', outcome: 'proven', evidence: [], text: long },
      { id: 'c3', outcome: 'proven', evidence: [] },
    ]),
  )
  expect(body).toContain('| c1: The ledger exports to CSV. | proven |  |')
  const row = body.split('\n').find((line) => line.startsWith('| c2: ')) ?? ''
  const shown = row.slice('| c2: '.length, row.indexOf(' | proven'))
  expect(shown.startsWith('Exporting the ledger writes every row, with totals and more detail')).toBe(true)
  expect(shown.length).toBeLessThanOrEqual(100)
  expect(shown.endsWith('…')).toBe(true)
  // A criterion with no recorded text shows its id alone.
  expect(body).toContain('| c3 | proven |  |')
})

test('on a pull request the criterion text is a code span beside the id, so nothing in it renders (#373)', () => {
  const body = renderComment(
    result('passed', [{ id: 'c1', outcome: 'proven', evidence: [], text: 'Links like [x](mailto:someone) | pipes stay text' }]),
    { kind: 'artifact' },
  )
  expect(body).toContain('| `Links like [x](mailto:someone) \\| pipes stay text` (`c1`) | proven |  |  |')
})

test('the summary line states the proven, failed and unverified counts and the token totals (#373)', () => {
  const body = renderComment({
    ...mixed,
    planUsage: { inputTokens: 12000, outputTokens: 3400 },
    judgeUsage: { inputTokens: 800, outputTokens: 50 },
  })
  const lines = body.split('\n')
  expect(lines[2]).toBe('Criteria: 1 proven, 1 failed, 1 unverified.')
  expect(lines[4]).toBe('Model tokens: plan 12,000 input and 3,400 output; judge 800 input and 50 output.')
})

test('a step whose spend was not recorded is said to be not recorded, never zero (#373)', () => {
  const body = renderComment({ ...allProven, judgeUsage: { inputTokens: 5, outputTokens: 1 } })
  expect(body).toContain('Model tokens: plan not recorded; judge 5 input and 1 output.')
  expect(renderComment(allProven)).toContain('Model tokens: plan not recorded; judge not recorded.')
})

test('the summary says which profile the plan read, and nothing when the result does not record it (#431)', () => {
  const lines = (planProfile: 'checkout' | 'pull-request' | 'none'): string[] => renderComment({ ...allProven, planProfile }).split('\n')
  expect(lines('checkout')[6]).toBe("Planning profile: the base revision's.")
  expect(lines('pull-request')[6]).toBe(
    "Planning profile: this pull request's, read as data because the base revision has none. Nothing in it ran while planning.",
  )
  expect(lines('none')[6]).toBe('Planning profile: none could be read, so the planner saw no declared suites, commands, app address or QA.md.')
  expect(renderComment(allProven)).not.toContain('Planning profile')
})

test('a criterion the verifier left unverified for thin evidence is labelled thin evidence, not the environment (#373)', () => {
  const body = renderComment(
    result('blocked', [unverified('c1', 'verifier: the output shows the URL, not the article')]),
  )
  expect(body).toContain('| c1 | unverified | thin evidence: the output shows the URL, not the article |')
  expect(body).not.toContain('could not verify (environment)')
  expect(body).toContain('Criteria with thin evidence passed their checks, but the verifier found the evidence did not show the criterion was met: that is a gap in the check, not an environment failure.')
})

test('a judged result keeps the criterion text and the plan spend through a load, and an empty text is refused (#373)', () => {
  const loaded = parseResult({
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'passed',
    criteria: [{ id: 'c1', outcome: 'proven', evidence: ['c1/out.txt'], text: 'The ledger exports to CSV.' }],
    planUsage: { inputTokens: 10, outputTokens: 2 },
  })
  expect(loaded.criteria[0]?.text).toBe('The ledger exports to CSV.')
  expect(loaded.planUsage).toEqual({ inputTokens: 10, outputTokens: 2 })
  expect(() =>
    parseResult({ schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'passed', criteria: [{ id: 'c1', outcome: 'proven', evidence: ['c1/out.txt'], text: ' ' }] }),
  ).toThrow(/criteria\[0\]\.text/)
})

const CRASHED = {
  services: [
    { service: 'web', state: 'exited', exitCode: 1, log: 'services/web.log', tail: ['booting', 'ActiveRecord::ConnectionNotEstablished: Network is unreachable'] },
    { service: 'db', state: 'running', health: 'healthy', log: 'services/db.log' },
  ],
}

test('a stack that did not come up names the service that exited, its exit code and its last lines (#407)', () => {
  const body = renderComment({ ...result('blocked', [{ id: 'c1', outcome: 'unverified', reason: 'compose up exited 1' }]), boot: CRASHED })
  expect(body).toContain('The booted stack did not come up: `web` exited with code 1.')
  expect(body).toContain("The last 2 lines of `web`'s log, from `services/web.log`:\n\n```text\nbooting\nActiveRecord::ConnectionNotEstablished: Network is unreachable\n```")
  expect(body).toContain("Every service's last 200 log lines are in `services/`.")
  // The service that came up is not named as one that failed.
  expect(body).not.toContain('`db` exited')
})

test('a boot failure on both sides is named at the head and at the base, with each side\'s paths (#407)', () => {
  const body = renderComment({
    ...result('blocked', [{ id: 'c1', outcome: 'unverified', reason: 'compose up exited 1' }]),
    boot: CRASHED,
    base: { ref: 'origin/main', status: 'not-executed', reason: 'compose up exited 1', boot: CRASHED },
  })
  expect(body).toContain('At the head, the booted stack did not come up: `web` exited with code 1.')
  expect(body).toContain("of `web`'s log, from `head/services/web.log`:")
  expect(body).toContain('At the base, the booted stack did not come up: `web` exited with code 1.')
  expect(body).toContain("of `web`'s log, from `base/services/web.log`:")
})

test('a log line cannot close the fence it is shown in (#407)', () => {
  const body = renderComment({ ...result('blocked', []), boot: { services: [{ service: 'web', state: 'exited', exitCode: 2, tail: ['```', 'injected **markdown**'] }] } })
  expect(body).toContain('````text\n```\ninjected **markdown**\n````')
})

test('a health check that never passed shows the waited-on service and says nothing stopped (#407)', () => {
  const body = renderComment({ ...result('blocked', []), boot: { services: [{ service: 'web', state: 'running', tail: ['listening on 0.0.0.0:3001'] }] } })
  expect(body).toContain('The booted stack did not come up, and no service of it had stopped.')
  expect(body).toContain("The last line of `web`'s log:")
})

test('the names a contained stack looked up before it failed are shown, and refused no run (#407)', () => {
  const body = renderComment({
    ...result('blocked', []),
    boot: CRASHED,
    egress: { containment: 'contained', declared: [], undeclared: ['db.crash-app.example'] },
  })
  expect(body).toContain("Before it stopped, it looked up a name no stub declares, which the run's resolver refused: a lookup the app needed may be why it did not come up.")
  expect(body).toContain('- `refused: missing stub: db.crash-app.example:unknown (dns)`')
  expect(body).not.toContain('which refused the run')
})

test('a head stack that did not come up refused no run, even in a run the base\'s lookups refused (#487, #407)', () => {
  const body = renderComment({
    ...result('refused', [{ id: 'c1', outcome: 'unverified', reason: 'compose up exited 1' }]),
    boot: CRASHED,
    egress: { containment: 'contained', declared: [], undeclared: ['db.crash-app.example'] },
    base: { ref: 'origin/main', status: 'executed', egress: { containment: 'contained', declared: [], undeclared: ['ledger.base-only.example'] } },
  })
  expect(body).toContain("At the head, the booted stack ran contained")
  expect(body).toContain("Before it stopped, it looked up a name no stub declares, which the run's resolver refused: a lookup the app needed may be why it did not come up.\n\n- `refused: missing stub: db.crash-app.example:unknown (dns)`")
  expect(body).toContain("It looked up a name no stub declares, which refused the run:\n\n- `refused: missing stub: ledger.base-only.example:unknown (dns)`")
})
