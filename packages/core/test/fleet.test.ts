import { expect, test } from 'vitest'
import {
  FLEET_SUMMARY_MARKER,
  FleetConfigError,
  METRICS_SCHEMA_VERSION,
  coverageOf,
  fleetAttention,
  fleetAttentionKey,
  fleetAttentionKeyOf,
  fleetLedger,
  fleetRateOf,
  fleetRunOf,
  fleetSummaryDraft,
  parseFleetConfig,
  renderFleetReport,
  type FleetRepositoryState,
} from '../src/index.js'

// #151: every repository qare runs in, on one page, built from what each
// already publishes. This is the pure half: the config, what needs
// attention, and the page.

const AT = '2026-10-08T12:00:00.000Z'

function healthy(repository: string, extra: Partial<FleetRepositoryState> = {}): FleetRepositoryState {
  return {
    repository,
    ledger: { size: 4, proven: 4, stale: [], unverified: 0 },
    runs: [{ runId: 'pr-12', recordedAt: '2026-10-08T09:00:00.000Z', verdict: 'passed', pr: 12, counts: { proven: 4 } }],
    issues: { regression: [], environment: [], failure: [] },
    ...extra,
  }
}

test('the fleet is the repositories its config lists, each with the branch and the ledger directory it is read from', () => {
  expect(parseFleetConfig({ repositories: ['acme/web', { repository: 'acme/api', branch: 'trunk', ledger: 'qa/ledger' }], runs: 3 })).toEqual({
    repositories: [
      { repository: 'acme/web', branch: 'main', ledger: '.qa' },
      { repository: 'acme/api', branch: 'trunk', ledger: 'qa/ledger' },
    ],
    runs: 3,
  })
  expect(parseFleetConfig({ repositories: ['acme/web'] }).runs).toBe(5)
})

test.each([
  [[], /fleet config must be a JSON object/],
  [{}, /repositories.*non-empty list/],
  [{ repositories: [] }, /repositories.*non-empty list/],
  [{ repositories: ['acme'] }, /repositories\[0\]\.repository.*owner\/name/],
  [{ repositories: ['acme/web', 'Acme/Web'] }, /repositories\[1\]\.repository.*listed twice/],
  // A name is put into a URL: a dot component would walk the request out of the repository's own endpoint.
  [{ repositories: ['../issues'] }, /repositories\[0\]\.repository.*owner\/name/],
  [{ repositories: ['acme/..'] }, /repositories\[0\]\.repository.*owner\/name/],
  [{ repositories: ['./web'] }, /repositories\[0\]\.repository.*owner\/name/],
  [{ repositories: ['acme/.'] }, /repositories\[0\]\.repository.*owner\/name/],
  [{ repositories: [{ repository: 'acme/web', branch: '../main' }] }, /repositories\[0\]\.branch.*plain path/],
  [{ repositories: [{ repository: 'acme/web', ledger: 'a/../b' }] }, /repositories\[0\]\.ledger.*plain path/],
  [{ repositories: [{ repository: 'acme/web', brnach: 'main' }] }, /repositories\[0\]\.brnach.*not brnach/],
  [{ repositories: ['acme/web'], repos: [] }, /repos.*takes repositories and runs/],
  [{ repositories: ['acme/web'], runs: 0 }, /runs.*whole number from 1 to 50/],
  [{ repositories: [7] }, /repositories\[0\].*owner\/name/],
])('a fleet config that is not what it should be is refused, naming the field: %j', (input, message) => {
  expect(() => parseFleetConfig(input)).toThrow(FleetConfigError)
  expect(() => parseFleetConfig(input)).toThrow(message)
})

test('a repository name with dots in it is still a name: only a component that is nothing but dots is refused', () => {
  expect(parseFleetConfig({ repositories: ['acme.co/web.site', 'a-b/.github'] }).repositories.map((entry) => entry.repository)).toEqual(['acme.co/web.site', 'a-b/.github'])
})

test('a ledger is counted from its standing picture, and its coverage is the share proven and current', () => {
  const ledger = fleetLedger({ proven: ['a', 'b', 'c'], stale: ['d'], unverified: ['e', 'f'], quarantined: [], refused: [] })
  // What the ledger's own record says. Quarantined and refused are a repository's last held result, which the fleet does not read, so it reports neither.
  expect(ledger).toEqual({ size: 6, proven: 3, stale: ['d'], unverified: 2 })
  expect(ledger).not.toHaveProperty('quarantined')
  expect(ledger).not.toHaveProperty('refused')
  expect(coverageOf(ledger)).toBe(50)
  expect(coverageOf(fleetLedger({ proven: [], stale: [], unverified: [], quarantined: [], refused: [] }))).toBeUndefined()
})

test('a run is read from its metrics record, and what is not a record is not a run', () => {
  const whole = { schemaVersion: METRICS_SCHEMA_VERSION, runId: 'pr-12', recordedAt: '2026-10-08T09:00:00Z', startedAt: '2026-10-08T08:50:00Z', finishedAt: '2026-10-08T09:00:00Z', wallMs: 600000, verdict: 'blocked', criteria: { selected: [], counts: { proven: 2, unverified: 1, odd: -1, text: 'x' } }, context: { pr: 12 } }
  // A count that is not a whole number is left out, and the run says its counts are incomplete (#465).
  expect(fleetRunOf(whole)).toEqual({ runId: 'pr-12', recordedAt: '2026-10-08T09:00:00.000Z', verdict: 'blocked', pr: 12, counts: { proven: 2, unverified: 1 }, countsIncomplete: true })
  expect(fleetRunOf({ ...whole, criteria: { selected: [], counts: { proven: 2, unverified: 1 } } })).not.toHaveProperty('countsIncomplete')
  expect(fleetRunOf({ ...whole, criteria: { selected: [] } })?.countsIncomplete).toBe(true)
  expect(fleetRunOf({ ...whole, recordedAt: 'yesterday' })).toBeUndefined()
  // A file that merely carries a verdict is not a run: it is held to the metrics record's whole shape, schema version included.
  expect(fleetRunOf({ runId: 'pr-12', recordedAt: '2026-10-08T09:00:00Z', verdict: 'passed' })).toBeUndefined()
  expect(fleetRunOf({ ...whole, schemaVersion: '0', verdict: 'passed' })).toBeUndefined()
  expect(fleetRunOf({ ...whole, criteria: undefined, verdict: 'passed' })).toBeUndefined()
  expect(fleetRunOf({ ...whole, wallMs: 'long', verdict: 'passed' })).toBeUndefined()
  expect(fleetRunOf(['not', 'a', 'record'])).toBeUndefined()
  expect(fleetRunOf(null)).toBeUndefined()
})

test('a healthy fleet needs no attention, and the summary says so', () => {
  const states = [healthy('acme/web'), healthy('acme/api')]
  expect(fleetAttention(states)).toEqual([])
  const summary = fleetSummaryDraft(states, AT)
  expect(summary.body).toContain(FLEET_SUMMARY_MARKER)
  expect(summary.body).toContain('Nothing, as of 2026-10-08T12:00:00.000Z')
  expect(fleetAttentionKeyOf(summary.body)).toBe(summary.key)
})

test('a regression, a stale criterion, a latest run that did not pass and an open environment or failure issue each need attention, in any repository', () => {
  const states = [
    healthy('acme/web', {
      issues: { regression: [{ number: 31, title: 'checkout total is wrong' }], environment: [{ number: 32, title: 'nothing booted' }], failure: [{ number: 33, title: 'never passed' }] },
    }),
    healthy('acme/api', { ledger: { size: 4, proven: 3, stale: ['API-7'], unverified: 0 } }),
    healthy('acme/jobs', { runs: [{ runId: 'pr-4', recordedAt: '2026-10-08T10:00:00.000Z', verdict: 'refused', pr: 4, counts: { unverified: 2 } }, { runId: 'pr-3', recordedAt: '2026-10-07T10:00:00.000Z', verdict: 'passed', counts: {} }] }),
    healthy('acme/quiet'),
  ]
  const attention = fleetAttention(states)
  expect(attention.map((item) => [item.repository, item.kind, item.subject])).toEqual([
    ['acme/api', 'stale', 'API-7'],
    ['acme/jobs', 'run', 'pr-4'],
    ['acme/web', 'regression', '#31'],
    ['acme/web', 'environment', '#32'],
    ['acme/web', 'failure', '#33'],
  ])
  const page = renderFleetReport(states, AT)
  expect(page).toContain('4 repositories; 5 things need attention.')
  expect(page).toContain('| `acme/web` | `passed` (2026-10-08) | 1 | 4 criteria | 100% | 0 | yes (3) |')
  expect(page).toContain('| `acme/api` | `passed` (2026-10-08) | 0 | 4 criteria | 75% | 1 | yes (1) |')
  expect(page).toContain('| `acme/jobs` | `refused` (2026-10-08) | 0 | 4 criteria | 100% | 0 | yes (1) |')
  expect(page).toContain('| `acme/quiet` | `passed` (2026-10-08) | 0 | 4 criteria | 100% | 0 | no |')
  expect(page).toContain('- Stale criteria: `API-7`')
  expect(page).toContain('- Open `qa-regression` issue `#31`: `checkout total is wrong`')
  expect(page).toContain('  - 2026-10-08: `refused`, pull request `#4`, 2 `unverified` (run `pr-4`)')
  // Only the latest run counts: an older one that failed is history, not a thing to look at.
  expect(fleetAttention([healthy('acme/web', { runs: [{ runId: 'b', recordedAt: '2026-10-08T10:00:00.000Z', verdict: 'passed', counts: {} }, { runId: 'a', recordedAt: '2026-10-07T10:00:00.000Z', verdict: 'failed', counts: {} }] })])).toEqual([])
})

test('a part that could not be read is said to be unread, with the reason, and needs attention: it is never shown as healthy', () => {
  const dark: FleetRepositoryState = {
    repository: 'acme/private',
    ledger: { unread: 'GitHub answered 404 Not Found' },
    runs: { unread: 'GitHub answered 404 Not Found' },
    issues: { unread: 'GitHub answered 403 Resource not accessible by integration' },
  }
  const attention = fleetAttention([dark])
  expect(attention.map((item) => [item.kind, item.subject])).toEqual([['unread', 'ledger'], ['unread', 'runs'], ['unread', 'issues']])
  const page = renderFleetReport([dark], AT)
  expect(page).toContain('| `acme/private` | unread | unread | unread |  |  | yes (3) |')
  expect(page).toContain('- Ledger: could not be read: `GitHub answered 404 Not Found`')
  expect(page).not.toContain('100%')
  // A repository with no ledger and no recorded run is said to have none, which is not the same as unread.
  const empty = renderFleetReport([{ repository: 'acme/new', ledger: 'absent', runs: [], issues: { regression: [], environment: [], failure: [] } }], AT)
  expect(empty).toContain('| `acme/new` | no run recorded | 0 | none |  |  | no |')
  expect(empty).toContain('nothing needs attention')
})

test('text that came from a repository never renders, links or mentions, and no issue number becomes a reference', () => {
  const hostile = healthy('acme/web', {
    issues: { regression: [{ number: 7, title: '@everyone see [this](javascript:alert(1)) | `x` acme/api#3\nnext line' }], environment: [], failure: [] },
    runs: [{ runId: '@team/run', recordedAt: '2026-10-08T10:00:00.000Z', verdict: '@owner failed', pr: 9, counts: { '@all': 1 } }],
    ledger: { size: 1, proven: 0, stale: ['@someone'], unverified: 0 },
  })
  for (const text of [renderFleetReport([hostile], AT), fleetSummaryDraft([hostile], AT).body]) {
    // Every occurrence of the hostile text sits inside a code span.
    const outside = text.replace(/`[^`\n]*`/g, '')
    expect(outside).not.toContain('@')
    expect(outside).not.toContain('](')
    expect(outside).not.toMatch(/#\d/)
    expect(outside).not.toContain('acme/api#3')
    expect(text).not.toContain('next line\n')
  }
})

test('the summary changes only when what needs attention changes: its key ignores the time and the wording', () => {
  const regression = healthy('acme/web', { issues: { regression: [{ number: 31, title: 'checkout total is wrong' }], environment: [], failure: [] } })
  const first = fleetSummaryDraft([regression, healthy('acme/api')], AT, 'the report page')
  const later = fleetSummaryDraft([healthy('acme/api'), { ...regression, issues: { regression: [{ number: 31, title: 'checkout total is wrong (retitled)' }], environment: [], failure: [] } }], '2026-10-09T12:00:00.000Z')
  expect(later.key).toBe(first.key)
  expect(first.body).toContain('1 thing, as of')
  expect(first.body).toContain('- open qa-regression issue `#31`: `checkout total is wrong`')
  expect(first.body).toContain('The whole report: the report page')

  const second = fleetSummaryDraft([regression, healthy('acme/api', { ledger: { size: 4, proven: 3, stale: ['API-7'], unverified: 0 } })], AT)
  expect(second.key).not.toBe(first.key)
  expect(fleetAttentionKey([])).not.toBe(first.key)
  expect(fleetAttentionKeyOf('no marker here')).toBeUndefined()
})

// #465: the proven-or-failed rate, measured as #383's target is: over a
// window, each pull request's latest run once, against a rate and a sample.

test('the fleet config can name a window and a target, and leaves both out when it does not', () => {
  expect(parseFleetConfig({ repositories: ['acme/web'], window: { since: '2026-12-01', until: '2026-12-15' }, target: { rate: 80, pullRequests: 5, criteria: 15 } })).toEqual({
    repositories: [{ repository: 'acme/web', branch: 'main', ledger: '.qa' }],
    runs: 5,
    window: { since: '2026-12-01', until: '2026-12-15' },
    target: { rate: 80, pullRequests: 5, criteria: 15 },
  })
  expect(parseFleetConfig({ repositories: ['acme/web'], window: { since: '2026-12-01' } }).window).toEqual({ since: '2026-12-01' })
  expect(parseFleetConfig({ repositories: ['acme/web'] })).not.toHaveProperty('window')
  expect(parseFleetConfig({ repositories: ['acme/web'] })).not.toHaveProperty('target')
})

test.each([
  [{ window: '2026-12-01' }, /window.*object with since/],
  [{ window: {} }, /window\.since.*YYYY-MM-DD/],
  [{ window: { since: '2026-12-1' } }, /window\.since.*YYYY-MM-DD/],
  [{ window: { since: '2026-02-30' } }, /window\.since.*YYYY-MM-DD/],
  [{ window: { since: '2026-12-15', until: '2026-12-01' } }, /window\.until.*on or after since/],
  [{ window: { since: '2026-12-01', end: '2026-12-15' } }, /window\.end.*takes since and until/],
  [{ target: { rate: 80, pullRequests: 5, criteria: 15 } }, /target.*needs a window/],
  [{ window: { since: '2026-12-01' }, target: { rate: 0, pullRequests: 5, criteria: 15 } }, /target\.rate.*from 1 to 100/],
  [{ window: { since: '2026-12-01' }, target: { rate: 101, pullRequests: 5, criteria: 15 } }, /target\.rate.*from 1 to 100/],
  [{ window: { since: '2026-12-01' }, target: { rate: 80, criteria: 15 } }, /target\.pullRequests.*whole number of at least 1/],
  [{ window: { since: '2026-12-01' }, target: { rate: 80, pullRequests: 5, criteria: 1.5 } }, /target\.criteria.*whole number of at least 1/],
  [{ window: { since: '2026-12-01' }, target: { rate: 80, pullRequests: 5, criteria: 15, prs: 5 } }, /target\.prs.*takes rate, pullRequests and criteria/],
])('a malformed window or target is refused: %j', (extra, message) => {
  expect(() => parseFleetConfig({ repositories: ['acme/web'], ...extra })).toThrow(message)
})

function run(runId: string, recordedAt: string, counts: Record<string, number>, pr?: number, verdict = 'passed') {
  return { runId, recordedAt, verdict, ...(pr === undefined ? {} : { pr }), counts }
}

test("the rate counts each pull request's latest run in the window once, and leaves out the rest", () => {
  const rate = fleetRateOf(
    [
      // Pull request 7 ran twice in the window: only its latest run counts.
      run('pr-7-a', '2026-12-02T09:00:00.000Z', { proven: 1, unverified: 3 }, 7, 'blocked'),
      run('pr-7-b', '2026-12-03T09:00:00.000Z', { proven: 4 }, 7),
      run('pr-8', '2026-12-04T23:59:59.000Z', { proven: 2, failed: 1, unverified: 1 }, 8, 'failed'),
      // Before the window, after it, and with no pull request: none count.
      run('pr-6', '2026-11-30T23:59:59.000Z', { unverified: 5 }, 6),
      run('pr-9', '2026-12-16T00:00:00.000Z', { unverified: 5 }, 9),
      run('main-1', '2026-12-03T04:00:00.000Z', { unverified: 5 }),
    ],
    { since: '2026-12-01', until: '2026-12-15' },
  )
  expect(rate).toEqual({ window: { since: '2026-12-01', until: '2026-12-15' }, pullRequests: 2, criteria: 8, decided: 7, outOfReach: 0, withoutPullRequest: 1, withoutCriteria: 0 })
})

test('with no criterion counted there is no rate, and it is not zero', () => {
  expect(fleetRateOf([], { since: '2026-12-01' })).toEqual({ window: { since: '2026-12-01' }, pullRequests: 0, criteria: 0, decided: 0, outOfReach: 0, withoutPullRequest: 0, withoutCriteria: 0 })
})

test('a target is met only with the sample and the rate; short of the sample is never met, whatever the rate', () => {
  const target = { rate: 80, pullRequests: 2, criteria: 5 }
  const window = { since: '2026-12-01' }
  const met = fleetRateOf([run('pr-1', '2026-12-02T00:00:00.000Z', { proven: 4, unverified: 1 }, 1), run('pr-2', '2026-12-02T00:00:00.000Z', { proven: 4, unverified: 1 }, 2)], window, target)
  expect(met.target).toEqual({ ...target, status: 'met' })
  const below = fleetRateOf([run('pr-1', '2026-12-02T00:00:00.000Z', { proven: 3, unverified: 2 }, 1), run('pr-2', '2026-12-02T00:00:00.000Z', { proven: 4, unverified: 1 }, 2)], window, target)
  expect(below.target?.status).toBe('below')
  const short = fleetRateOf([run('pr-1', '2026-12-02T00:00:00.000Z', { proven: 9 }, 1)], window, target)
  expect(short.target?.status).toBe('short')
  // Exact: 79.99% is below 80%, even where it would round to 80.
  const near = fleetRateOf([run('pr-1', '2026-12-02T00:00:00.000Z', { proven: 7999, unverified: 2001 }, 1), run('pr-2', '2026-12-02T00:00:00.000Z', { unverified: 1 }, 2)], window, target)
  expect(near.target?.status).toBe('below')
  // And the page never shows it as 80%: the share is rounded down.
  const page = renderFleetReport([healthy('acme/web', { rate: near })], AT)
  expect(page).toContain('| 79% (below the target) |')
  expect(page).toContain('below the rate (79.9%).')
})

test("a pull request whose latest run counted no criterion is not in the sample, and its earlier runs do not stand in for it", () => {
  const target = { rate: 80, pullRequests: 2, criteria: 5 }
  const rate = fleetRateOf(
    [
      run('pr-1', '2026-12-02T00:00:00.000Z', { proven: 9 }, 1),
      run('pr-2-a', '2026-12-02T00:00:00.000Z', { proven: 5 }, 2),
      run('pr-2-b', '2026-12-03T00:00:00.000Z', {}, 2, 'refused'),
    ],
    { since: '2026-12-01' },
    target,
  )
  expect(rate).toMatchObject({ pullRequests: 1, criteria: 9, decided: 9, withoutCriteria: 1, target: { status: 'short' } })
  expect(renderFleetReport([healthy('acme/web', { rate })], AT)).toContain('over 1 pull request, counting the latest run of each; 1 pull request whose latest run counted no criterion left out.')
})

test('two runs of one pull request recorded at the same moment give the same rate in any order', () => {
  const a = run('pr-4-1', '2026-12-02T00:00:00.000Z', { unverified: 2 }, 4)
  const b = run('pr-4-2', '2026-12-02T00:00:00.000Z', { proven: 2 }, 4)
  const window = { since: '2026-12-01' }
  expect(fleetRateOf([a, b], window)).toEqual(fleetRateOf([b, a], window))
  expect(fleetRateOf([a, b], window).decided).toBe(2)
})

test('with a window the page gives each repository its rate, the sample it rests on and the target; without one the page is as it was', () => {
  const rate = fleetRateOf(
    [run('pr-1', '2026-12-02T00:00:00.000Z', { proven: 5, unverified: 1 }, 1), run('main-1', '2026-12-02T00:00:00.000Z', { proven: 1 })],
    { since: '2026-12-01', until: '2026-12-15' },
    { rate: 80, pullRequests: 5, criteria: 15 },
  )
  const page = renderFleetReport([healthy('acme/web', { rate }), healthy('acme/api', { rate: { unread: 'pr-3.json is not a run record' } })], AT)
  expect(page).toContain("| repository | latest run | open regressions | ledger | coverage | stale | proven or failed | within a pull request's reach | needs attention |")
  expect(page).toMatch(/\| `acme\/web` \|.*\| 83% \(short of the sample\) \| 83% \|/)
  expect(page).toMatch(/\| `acme\/api` \|.*\| unread \| unread \|/)
  // No criterion was outside a pull request's reach, so the rate within it is the same (#546).
  expect(page).toContain("- Proven or failed within a pull request's reach from 2026-12-01 to 2026-12-15: 5 of 6 criteria (83.3%), none outside a pull request's reach.")
  expect(page).toContain(
    '- Proven or failed from 2026-12-01 to 2026-12-15: 5 of 6 criteria (83.3%), over 1 pull request, counting the latest run of each; 1 run with no pull request left out.',
  )
  expect(page).toContain('- Target: at least 80% over at least 5 pull requests and 15 criteria: short of the sample (1 pull request, 6 criteria).')
  expect(page).toContain('- Proven or failed: could not be read: `pr-3.json is not a run record`')
  const without = renderFleetReport([healthy('acme/web')], AT)
  expect(without).toContain('| repository | latest run | open regressions | ledger | coverage | stale | needs attention |')
  expect(without).not.toContain('Proven or failed')
})

test('a rate that could not be read needs attention; a rate below the target or short of the sample does not', () => {
  const window = { since: '2026-12-01' }
  const short = fleetRateOf([], window, { rate: 80, pullRequests: 5, criteria: 15 })
  expect(fleetAttention([healthy('acme/web', { rate: short })])).toEqual([])
  expect(fleetAttention([healthy('acme/web', { rate: { unread: 'too many records' } })])).toEqual([
    { repository: 'acme/web', kind: 'unread', subject: 'rate', text: 'its rate could not be read: `too many records`' },
  ])
})
