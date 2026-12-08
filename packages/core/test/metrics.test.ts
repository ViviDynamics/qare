import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  METRICS_SCHEMA_VERSION,
  appendMetricsNote,
  appendRunMetrics,
  metricsSummaryLines,
  readMetricsStore,
  summarizeMetrics,
  sumUsage,
  type RunMetricsRecord,
} from '../src/metrics.js'
import { fleetRateOf, fleetRunOf } from '../src/fleet.js'

const BASE_RECORD = {
  runId: 'job-1',
  startedAt: '2026-09-29T10:00:00.000Z',
  finishedAt: '2026-09-29T10:01:30.000Z',
  wallMs: 90_000,
  verdict: 'passed',
  criteria: { selected: [{ id: 'c1', outcome: 'proven' }], counts: { proven: 1 } },
}

function metricsDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'qare-metrics-'))
}

test('a record appended is a record read back, one JSON line per run', async () => {
  const dir = await metricsDir()
  try {
    await appendRunMetrics(dir, { ...BASE_RECORD, model: { plan: { inputTokens: 10, outputTokens: 5 } } }, () => new Date('2026-09-29T10:01:31.000Z'))
    const store = await readMetricsStore(dir)
    expect(store.runs).toHaveLength(1)
    expect(store.runs[0]).toMatchObject({ ...BASE_RECORD, model: { plan: { inputTokens: 10, outputTokens: 5 } }, schemaVersion: METRICS_SCHEMA_VERSION, recordedAt: '2026-09-29T10:01:31.000Z' })
    const text = await readFile(join(dir, 'runs.jsonl'), 'utf8')
    expect(text.split('\n')).toHaveLength(2)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('a missing store reads as empty, and a line that is not JSON is skipped and named', async () => {
  const dir = await metricsDir()
  try {
    expect(await readMetricsStore(dir)).toMatchObject({ runs: [], notes: [], malformed: 0 })
    await appendRunMetrics(dir, BASE_RECORD)
    await appendMetricsNote(dir, { kind: 'escape', text: 'it shipped broken' })
    const store = await readMetricsStore(dir)
    expect(store.runs).toHaveLength(1)
    expect(store.notes).toHaveLength(1)
    expect(store.malformed).toBe(0)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('a note must name a known kind, and only qa-minutes carries minutes', async () => {
  const dir = await metricsDir()
  try {
    await expect(appendMetricsNote(dir, { kind: 'qare-best' as never })).rejects.toThrow(/kind must be one of/)
    await expect(appendMetricsNote(dir, { kind: 'escape', minutes: 5 })).rejects.toThrow(/minutes must be a positive number, and only a qa-minutes note carries minutes/)
    await expect(appendMetricsNote(dir, { kind: 'qa-minutes', minutes: 0 })).rejects.toThrow(/minutes must be a positive number/)
    await expect(appendMetricsNote(dir, { kind: 'qa-minutes', minutes: 12.5 })).resolves.toBeUndefined()
    expect((await readMetricsStore(dir)).notes[0]).toMatchObject({ kind: 'qa-minutes', minutes: 12.5, schemaVersion: METRICS_SCHEMA_VERSION })
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('the summary adds wall clock, model spend, outcomes, defects and the human notes', async () => {
  const dir = await metricsDir()
  try {
    await appendRunMetrics(dir, { ...BASE_RECORD, verdict: 'failed', wallMs: 60_000, criteria: { selected: [{ id: 'c1', outcome: 'failed' }], counts: { failed: 1 } }, model: { plan: { inputTokens: 100, outputTokens: 10 }, judge: { inputTokens: 20, outputTokens: 2 } } })
    await appendRunMetrics(dir, { ...BASE_RECORD, wallMs: 30_000, criteria: { selected: [{ id: 'c1', outcome: 'proven' }], counts: { proven: 1 } }, model: { plan: { inputTokens: 1, outputTokens: 1 }, judge: { inputTokens: 1, outputTokens: 1 } } })
    await appendMetricsNote(dir, { kind: 'escape', text: 'the viewer crashed for CSV' })
    await appendMetricsNote(dir, { kind: 'false-block', criterion: 'c1' })
    await appendMetricsNote(dir, { kind: 'qa-minutes', minutes: 45 })
    await appendMetricsNote(dir, { kind: 'qa-minutes', minutes: 15 })

    const summary = summarizeMetrics(await readMetricsStore(dir))
    expect(summary.runs).toBe(2)
    expect(summary.wallMs).toBe(90_000)
    expect(summary.model).toEqual({ plan: { inputTokens: 101, outputTokens: 11 }, judge: { inputTokens: 21, outputTokens: 3 } })
    expect(summary.outcomes).toEqual({ failed: 1, proven: 1 })
    expect(summary.defectsCaughtBeforeMerge).toBe(1)
    expect(summary.notes).toEqual({ escape: 1, 'false-block': 1, 'qa-minutes': 2 })
    expect(summary.qaMinutes).toBe(60)

    const lines = metricsSummaryLines(summary)
    expect(lines).toContain('runs recorded: 2')
    expect(lines).toContain('defects caught before merge: 1')
    expect(lines).toContain('escapes found later: 1')
    expect(lines).toContain('false blocks: 1')
    expect(lines).toContain('human QA minutes: 60')
    expect(lines.join('\n')).toMatch(/wall clock: 1m 30s/)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('the summary reads a store with malformed lines by skipping them, never failing', async () => {
  const dir = await metricsDir()
  try {
    await appendRunMetrics(dir, BASE_RECORD)
    await appendMetricsNote(dir, { kind: 'escape', text: 'escaped' })
    // Someone (or something) wrote a line that is not JSON.
    const runs = await readFile(join(dir, 'runs.jsonl'), 'utf8')
    await import('node:fs/promises').then((fs) => fs.writeFile(join(dir, 'runs.jsonl'), `${runs}not json at all\n`, 'utf8'))
    const summary = summarizeMetrics(await readMetricsStore(dir))
    expect(summary.runs).toBe(1)
    expect((await readMetricsStore(dir)).malformed).toBe(1)
    const lines = metricsSummaryLines(summary)
    expect(lines).toContain('runs recorded: 1')
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('sumUsage adds either side, and says nothing when both are absent', () => {
  expect(sumUsage(undefined, undefined)).toBeUndefined()
  expect(sumUsage({ inputTokens: 1, outputTokens: 2 }, undefined)).toEqual({ inputTokens: 1, outputTokens: 2 })
  expect(sumUsage(undefined, { inputTokens: 3, outputTokens: 4 })).toEqual({ inputTokens: 3, outputTokens: 4 })
  expect(sumUsage({ inputTokens: 1, outputTokens: 1 }, { inputTokens: 2, outputTokens: 2 })).toEqual({ inputTokens: 3, outputTokens: 3 })
})

test('a line that parses but is not the promised shape is skipped and named, never read as a run (#51)', async () => {
  const dir = await metricsDir()
  try {
    await appendRunMetrics(dir, BASE_RECORD)
    // A `null` line, an array line and a run-shaped object without the
    // required fields each must count as malformed, not crash the reader:
    // JSON.parse accepts them all.
    const runs = await readFile(join(dir, 'runs.jsonl'), 'utf8')
    await import('node:fs/promises').then((fs) =>
      fs.writeFile(join(dir, 'runs.jsonl'), `${runs}null\n[1, 2]\n{"runId": "no schema version"}\n`, 'utf8'),
    )
    const store = await readMetricsStore(dir)
    expect(store.runs).toHaveLength(1)
    expect(store.malformed).toBe(3)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('a store file that exists but cannot be read is an error the caller names, not an empty store (#51)', async () => {
  const dir = await metricsDir()
  try {
    // A directory where runs.jsonl should be: reading it fails with EISDIR,
    // and the reader must surface that rather than report a silent zero.
    await import('node:fs/promises').then((fs) => fs.mkdir(join(dir, 'runs.jsonl'), { recursive: true }))
    await expect(readMetricsStore(dir)).rejects.toThrow()
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('the summary states the proven-or-failed rate of every recorded criterion outcome (#373)', () => {
  const lines = metricsSummaryLines(
    summarizeMetrics({
      runs: [
        { ...BASE_RECORD, criteria: { selected: [{ id: 'a', outcome: 'proven' }, { id: 'b', outcome: 'failed' }, { id: 'c', outcome: 'unverified' }], counts: {} } },
        { ...BASE_RECORD, runId: 'r2', criteria: { selected: [{ id: 'a', outcome: 'unverified' }, { id: 'b', outcome: 'unverified' }, { id: 'c', outcome: 'unverified' }, { id: 'd', outcome: 'proven' }], counts: {} } },
      ].map((run) => ({ schemaVersion: METRICS_SCHEMA_VERSION, recordedAt: '2026-11-20T00:00:00.000Z', ...run })),
      notes: [],
      malformed: 0,
    }),
  )
  expect(lines).toContain('proven or failed, all time: 3 of 7 criterion outcomes (42.9%), every run ever recorded, reruns included')
})

test('with no criterion outcome recorded the rate is not stated as zero (#373)', () => {
  const lines = metricsSummaryLines(summarizeMetrics({ runs: [], notes: [], malformed: 0 }))
  expect(lines).toContain('proven or failed, all time: no criterion outcomes recorded')
})

function timedRun(index: number, jobs: Array<{ name: string; wallMs: number }> | undefined) {
  const started = new Date(Date.parse('2026-11-01T00:00:00.000Z') + index * 3_600_000).toISOString()
  return {
    ...BASE_RECORD,
    schemaVersion: METRICS_SCHEMA_VERSION,
    recordedAt: started,
    runId: `r${index}`,
    startedAt: started,
    ...(jobs === undefined ? {} : { jobs: jobs.map((job) => ({ ...job, startedAt: started, completedAt: started })) }),
  }
}

test('the summary gives each job its median wall clock, the latest ten runs beside the ten before (#381)', () => {
  // Twenty runs, oldest first: execute took 60s in the earlier ten and 30s in
  // the latest ten, and collect took 20s throughout. Stored newest first, to
  // show the order is read from startedAt, not from the store's lines.
  const runs = Array.from({ length: 20 }, (_, index) =>
    timedRun(index, [
      { name: 'collect (GitHub token only)', wallMs: 20_000 },
      { name: 'execute (no secrets)', wallMs: index < 10 ? 60_000 + index : 30_000 + index },
    ]),
  ).reverse()
  const summary = summarizeMetrics({ runs, notes: [], malformed: 0 })
  expect(summary.jobs['execute (no secrets)']).toHaveLength(20)
  const lines = metricsSummaryLines(summary)
  expect(lines).toContain('job wall clock, collect (GitHub token only): median 20s over the latest 10 runs, 20s over the 10 before')
  expect(lines).toContain('job wall clock, execute (no secrets): median 30s over the latest 10 runs, 1m 0s over the 10 before')
})

test('with ten runs or fewer a job has one median, and a run that recorded no jobs counts for none (#381)', () => {
  const runs = [timedRun(0, [{ name: 'plan (model key only)', wallMs: 40_000 }]), timedRun(1, undefined), timedRun(2, [{ name: 'plan (model key only)', wallMs: 50_000 }]), timedRun(3, [{ name: 'plan (model key only)', wallMs: 90_000 }])]
  const lines = metricsSummaryLines(summarizeMetrics({ runs, notes: [], malformed: 0 }))
  expect(lines).toContain('job wall clock, plan (model key only): median 50s over 3 runs')
  expect(lines.filter((line) => line.startsWith('job wall clock'))).toHaveLength(1)
})

test('with no run that recorded its jobs the report says so, once (#381)', () => {
  const lines = metricsSummaryLines(summarizeMetrics({ runs: [timedRun(0, undefined)], notes: [], malformed: 0 }))
  expect(lines).toContain('job wall clock: no run recorded its jobs')
})

test('a record whose jobs are not the promised shape is still a run, and its jobs count for nothing (#381)', async () => {
  const dir = await metricsDir()
  try {
    const good = { ...timedRun(0, [{ name: 'judge (model key only)', wallMs: 41_000 }]) }
    const bad = { ...timedRun(1, undefined), jobs: [{ name: 7, wallMs: 'slow' }, null] }
    await writeFile(join(dir, 'runs.jsonl'), `${JSON.stringify(good)}\n${JSON.stringify(bad)}\n`)
    const store = await readMetricsStore(dir)
    expect(store.runs).toHaveLength(2)
    expect(store.malformed).toBe(0)
    expect(summarizeMetrics(store).jobs).toEqual({ 'judge (model key only)': [41_000] })
  } finally {
    await rm(dir, { recursive: true })
  }
})

// The standing report's rates beside the all-time count (#547).

const NOW = new Date('2026-12-07T12:00:00.000Z')

function prRun(runId: string, pr: number | undefined, recordedAt: string, outcomes: Array<string | [string, string]>, qareVersion?: string): RunMetricsRecord {
  const selected = outcomes.map((outcome, index) =>
    typeof outcome === 'string' ? { id: `c${index}`, outcome } : { id: `c${index}`, outcome: outcome[0], reason: outcome[1] },
  )
  const counts: Record<string, number> = {}
  for (const criterion of selected) counts[criterion.outcome] = (counts[criterion.outcome] ?? 0) + 1
  return {
    ...BASE_RECORD,
    schemaVersion: METRICS_SCHEMA_VERSION,
    runId,
    recordedAt,
    criteria: { selected, counts },
    ...(pr === undefined ? {} : { context: { pr } }),
    ...(qareVersion === undefined ? {} : { qareVersion }),
  }
}

function standing(runs: RunMetricsRecord[]): string[] {
  return metricsSummaryLines(summarizeMetrics({ runs, notes: [], malformed: 0 }, NOW))
}

const WINDOW_RUNS = [
  // Long before the window: counted all time, never in the window's rate.
  prRun('old', 1, '2026-10-02T10:00:00.000Z', ['unverified', 'unverified', 'unverified']),
  // Pull request 2, checked twice in the window: only its latest run counts.
  prRun('pr2-a', 2, '2026-11-20T10:00:00.000Z', ['unverified', 'unverified']),
  prRun('pr2-b', 2, '2026-11-21T10:00:00.000Z', ['proven', 'failed']),
  // Pull request 3, once, on the window's first day.
  prRun('pr3', 3, '2026-11-08T00:00:00.000Z', ['proven', 'unverified']),
  // Pull request 4: its latest run counted no criterion, so it is left out.
  prRun('pr4-a', 4, '2026-11-25T10:00:00.000Z', ['proven']),
  prRun('pr4-b', 4, '2026-11-26T10:00:00.000Z', []),
  // A main lane run checked no pull request: left out, and said to be.
  prRun('main', undefined, '2026-12-01T10:00:00.000Z', ['proven']),
  // The day before the window opens.
  prRun('pr5', 5, '2026-11-07T23:59:59.000Z', ['proven']),
]

test('the standing report gives the rate over its last 30 days, the latest run of each pull request once, naming the window (#547)', () => {
  const lines = standing(WINDOW_RUNS)
  expect(lines).toContain(
    'proven or failed over the last 30 days (2026-11-08 to 2026-12-07): 3 of 4 criteria (75.0%), over 2 pull requests, counting the latest run of each; 1 pull request whose latest run counted no criterion and 1 run with no pull request left out',
  )
})

test('the windowed rate is counted exactly as the fleet report counts its rate (#547)', () => {
  const summary = summarizeMetrics({ runs: WINDOW_RUNS, notes: [], malformed: 0 }, NOW)
  const fleet = fleetRateOf(WINDOW_RUNS.map((run) => fleetRunOf(run)).filter((run) => run !== undefined), summary.rates.window)
  const { pullRequests, criteria, decided, withoutPullRequest, withoutCriteria } = summary.rates.windowed
  expect(summary.rates.window).toEqual({ since: '2026-11-08', until: '2026-12-07' })
  expect({ pullRequests, criteria, decided, withoutPullRequest, withoutCriteria }).toEqual({ pullRequests: fleet.pullRequests, criteria: fleet.criteria, decided: fleet.decided, withoutPullRequest: fleet.withoutPullRequest, withoutCriteria: fleet.withoutCriteria })
})

test('the all-time line stays beside the windowed one, worded as all-time (#547)', () => {
  const lines = standing(WINDOW_RUNS)
  expect(lines).toContain('proven or failed, all time: 6 of 12 criterion outcomes (50.0%), every run ever recorded, reruns included')
  expect(lines.findIndex((line) => line.startsWith('proven or failed, all time'))).toBeLessThan(lines.findIndex((line) => line.startsWith('proven or failed over the last 30 days')))
})

test('the standing report gives the rate on the latest released version that has at least five runs, naming it (#547)', () => {
  const runs = [
    // 2026.12.30: five runs, of three pull requests, two of them checked twice.
    // The version needs five runs, and its rate counts the latest run of each pull request.
    ...[11, 12, 13].map((pr) => prRun(`v30-${pr}`, pr, '2026-12-01T10:00:00.000Z', ['proven', 'unverified'], '2026.12.30')),
    prRun('v30-11-again', 11, '2026-12-02T10:00:00.000Z', ['proven', 'proven'], '2026.12.30'),
    prRun('v30-12-again', 12, '2026-12-02T10:00:00.000Z', ['failed', 'unverified'], '2026.12.30'),
    // 2026.12.31: newer, but only four runs, so it is not named yet.
    ...[21, 22, 23, 24].map((pr) => prRun(`v31-${pr}`, pr, '2026-12-03T10:00:00.000Z', ['proven'], '2026.12.31')),
    // A development build is no release, however many runs it has.
    ...[31, 32, 33, 34, 35, 36].map((pr) => prRun(`dev-${pr}`, pr, '2026-12-03T10:00:00.000Z', ['unverified'], '0.0.0-dev')),
    // 2026.12.4 is older than 2026.12.30, compared as numbers, not as text.
    ...[41, 42, 43, 44, 45].map((pr) => prRun(`v4-${pr}`, pr, '2026-11-01T10:00:00.000Z', ['failed'], '2026.12.4')),
  ]
  expect(standing(runs)).toContain(
    'proven or failed on 2026.12.30, the latest released version with at least 5 runs recorded (5): 4 of 6 criteria (66.6%), over 3 pull requests, counting the latest run of each',
  )
})

test('with no released version that has five runs the report says so rather than naming one (#547)', () => {
  const lines = standing(WINDOW_RUNS)
  expect(lines).toContain('proven or failed on the latest released version: no released version has at least 5 runs recorded with their version')
})

test('the window\'s unverified criteria are listed by the class of their recorded reason, counted in code (#547)', () => {
  const runs = [
    prRun('r1', 1, '2026-12-01T10:00:00.000Z', [
      ['unverified', 'the planner could not plan it: No declared check can show what the guest reports.'],
      ['unverified', 'the planned command cannot run: it needs a shell'],
      ['unverified', 'the check ran nothing: it exited 77, which its declared command names as running nothing'],
      ['unverified', 'the filter [Aa]bsen.* selected none of the 46 tests the command ran, so nothing it names was exercised'],
      ['unverified', 'the planner could not plan it: the model call failed'],
      ['unverified', 'verifier did not answer: the run stopped (the output budget)'],
      ['unverified', 'verifier: The evidence never shows a boot.'],
      ['unverified', 'refused: undeclared host: example.test'],
      ['unverified', 'waived by human'],
      'proven',
    ]),
    // A record written before reasons were recorded still counts, as not recorded.
    prRun('r2', 2, '2026-12-02T10:00:00.000Z', ['unverified', 'failed']),
    // Outside the window: not listed.
    prRun('r3', 3, '2026-10-01T10:00:00.000Z', [['unverified', 'refused: undeclared host: example.test']]),
  ]
  expect(standing(runs)).toContain(
    "unverified over the last 30 days (2026-11-08 to 2026-12-07), by reason: planning gap 2, outside a pull request's reach 0, check ran nothing 1, environment 1, model call failed 2, verifier finding 1, refused 1, waived 1, reason not recorded 1",
  )
})

test('every named reason class is listed even when nothing fell in it (#547)', () => {
  expect(standing([prRun('r1', 1, '2026-12-01T10:00:00.000Z', ['proven'])])).toContain(
    "unverified over the last 30 days (2026-11-08 to 2026-12-07), by reason: planning gap 0, outside a pull request's reach 0, check ran nothing 0, environment 0, model call failed 0, verifier finding 0, refused 0",
  )
})
