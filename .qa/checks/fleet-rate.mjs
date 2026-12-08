import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
import './source.mjs'

// Executable checks of the fleet report's proven-or-failed rate (#465), run
// against the checkout's core and action source without a build. The
// repositories read are an in-process stand-in for GitHub's API: no network,
// token or model is needed to show what the report reads, counts and says.
// Each check prints what it observed.

// qare-action's source too, the same way source.mjs loads core's: its
// `@qare/core` is the checkout's core source, never the image's build.
const actionSource = new URL('../../packages/action/src/', import.meta.url).href
const coreIndex = new URL('../../packages/core/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@qare/core') return next(coreIndex, context)
    if (specifier.endsWith('.js') && context.parentURL?.startsWith(actionSource)) {
      const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context)
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (!url.startsWith(actionSource) || !url.endsWith('.ts')) return next(url, context)
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform', sourceUrl: url }) }
  },
})

const core = await import(coreIndex)
const { buildFleetReport } = await import('../../packages/action/src/fleet-report.ts')
const show = (label, value) => console.log(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)

const WINDOW = { since: '2026-12-01', until: '2026-12-15' }
const TARGET = { rate: 80, pullRequests: 2, criteria: 5 }
const run = (runId, recordedAt, counts, pr, verdict = 'passed') => ({ runId, recordedAt, verdict, ...(pr === undefined ? {} : { pr }), counts })
const record = (runId, recordedAt, pr, counts) =>
  JSON.stringify({ schemaVersion: core.METRICS_SCHEMA_VERSION, runId, recordedAt, startedAt: recordedAt, finishedAt: recordedAt, wallMs: 1, verdict: 'passed', criteria: { selected: [], counts }, context: { pr } })

/** A repository as GitHub's API shows it, holding these files on qa-assets: only the calls the fleet reader makes. */
function repository(name, files) {
  const reads = []
  return {
    reads,
    client: {
      repository: name,
      identity: { kind: 'token', login: async () => 'qare-fleet' },
      canSeeRepository: async () => true,
      getBranchHead: async (branch) => (branch === 'qa-assets' ? 'head' : undefined),
      getCommitTree: async () => 'tree',
      listTreePaths: async () => Object.keys(files),
      getContents: async (path) => {
        reads.push(path)
        return path in files ? Buffer.from(files[path], 'utf8') : undefined
      },
      listOpenIssuesByLabel: async () => [],
    },
  }
}

const check = process.argv[2]
if (check === 'config') {
  // A window and a target in the fleet config, and every malformed one refused, naming the field.
  const parsed = core.parseFleetConfig({ repositories: ['acme/web'], window: WINDOW, target: { rate: 80, pullRequests: 5, criteria: 15 } })
  show('parsed', { window: parsed.window, target: parsed.target })
  assert.deepEqual(parsed.window, WINDOW)
  assert.deepEqual(parsed.target, { rate: 80, pullRequests: 5, criteria: 15 })
  show('open-ended window', core.parseFleetConfig({ repositories: ['acme/web'], window: { since: '2026-12-01' } }).window)
  const plain = core.parseFleetConfig({ repositories: ['acme/web'] })
  show('without either', `window ${'window' in plain ? 'present' : 'absent'}, target ${'target' in plain ? 'present' : 'absent'}`)
  assert.ok(!('window' in plain) && !('target' in plain))
  for (const [label, extra] of Object.entries({
    'a day that does not exist': { window: { since: '2026-02-30' } },
    'until before since': { window: { since: '2026-12-15', until: '2026-12-01' } },
    'an unknown window key': { window: { since: '2026-12-01', end: '2026-12-15' } },
    'a target with no window': { target: { rate: 80, pullRequests: 5, criteria: 15 } },
    'a rate over 100': { window: WINDOW, target: { rate: 101, pullRequests: 5, criteria: 15 } },
    'a fractional sample': { window: WINDOW, target: { rate: 80, pullRequests: 5, criteria: 1.5 } },
    'an unknown target key': { window: WINDOW, target: { rate: 80, pullRequests: 5, criteria: 15, prs: 5 } },
    'an unknown top-level key': { windows: WINDOW },
  })) {
    let message
    try {
      core.parseFleetConfig({ repositories: ['acme/web'], ...extra })
    } catch (error) {
      assert.ok(error instanceof core.FleetConfigError)
      message = error.message
    }
    assert.ok(message !== undefined, `${label} was not refused`)
    show(`refused, ${label}`, message)
  }
} else if (check === 'rate') {
  // Each pull request's latest run in the window, once; what is left out is counted.
  const runs = [
    run('pr-7-a', '2026-12-02T09:00:00.000Z', { proven: 1, unverified: 3 }, 7, 'blocked'),
    run('pr-7-b', '2026-12-03T09:00:00.000Z', { proven: 4 }, 7),
    run('pr-8', '2026-12-04T09:00:00.000Z', { proven: 2, failed: 1, unverified: 1 }, 8, 'failed'),
    run('pr-9', '2026-12-05T09:00:00.000Z', {}, 9, 'refused'),
    run('pr-6', '2026-11-30T23:59:59.000Z', { unverified: 5 }, 6),
    run('pr-10', '2026-12-16T00:00:00.000Z', { unverified: 5 }, 10),
    run('main-1', '2026-12-03T04:00:00.000Z', { unverified: 5 }),
  ]
  for (const one of runs) show('run', `${one.runId} at ${one.recordedAt}, pull request ${one.pr ?? 'none'}, ${JSON.stringify(one.counts)}`)
  const rate = core.fleetRateOf(runs, WINDOW, TARGET)
  show('rate', rate)
  assert.deepEqual(rate, { window: WINDOW, pullRequests: 2, criteria: 8, decided: 7, outOfReach: 0, withoutPullRequest: 1, withoutCriteria: 1, target: { ...TARGET, status: 'met' } })
  const page = core.renderFleetReport([{ repository: 'acme/web', ledger: 'absent', runs: [], issues: { regression: [], environment: [], failure: [] }, rate }], '2026-12-16T00:00:00.000Z')
  for (const line of page.split('\n').filter((line) => line.includes('proven or failed') || line.startsWith('- Proven or failed') || line.startsWith('- Target') || line.startsWith('| `acme/web`'))) show('page', line)
} else if (check === 'target') {
  // Met, below the rate, short of the sample; short never meets, and the comparison is exact.
  const at = '2026-12-02T00:00:00.000Z'
  const cases = {
    met: [run('pr-1', at, { proven: 4, unverified: 1 }, 1), run('pr-2', at, { proven: 4, unverified: 1 }, 2)],
    below: [run('pr-1', at, { proven: 3, unverified: 2 }, 1), run('pr-2', at, { proven: 4, unverified: 1 }, 2)],
    'short, at 100%': [run('pr-1', at, { proven: 9 }, 1)],
    'below, 79.98% against 80%': [run('pr-1', at, { proven: 7999, unverified: 2001 }, 1), run('pr-2', at, { unverified: 1 }, 2)],
  }
  const expected = { met: 'met', below: 'below', 'short, at 100%': 'short', 'below, 79.98% against 80%': 'below' }
  for (const [label, runs] of Object.entries(cases)) {
    const rate = core.fleetRateOf(runs, WINDOW, TARGET)
    const page = core.renderFleetReport([{ repository: 'acme/web', ledger: 'absent', runs: [], issues: { regression: [], environment: [], failure: [] }, rate }], at)
    show(label, `${rate.decided} of ${rate.criteria} over ${rate.pullRequests} pull request${rate.pullRequests === 1 ? '' : 's'}: ${rate.target.status}`)
    show(`${label}, page`, page.split('\n').find((line) => line.startsWith('- Target')))
    assert.equal(rate.target.status, expected[label])
  }
} else if (check === 'read') {
  // The action's reader over a repository's qa-assets records: what makes the rate unread, and what does not.
  const config = core.parseFleetConfig({ repositories: ['acme/pilot'], runs: 1, window: WINDOW, target: TARGET })
  const scenarios = {
    'every record readable, one published five days after the window': {
      'metrics/2026-12-02/aaa/1.json': record('pr-2', '2026-12-02T09:00:00.000Z', 2, { proven: 3 }),
      'metrics/2026-12-20/bbb/2.json': record('pr-3', '2026-12-14T09:00:00.000Z', 3, { proven: 2, unverified: 1 }),
    },
    'one record in the window is not a record': {
      'metrics/2026-12-02/aaa/1.json': record('pr-2', '2026-12-02T09:00:00.000Z', 2, { proven: 3 }),
      'metrics/2026-12-03/bbb/2.json': '{"verdict":"passed"}',
    },
    'a record in the window with a count that is not a whole number': {
      'metrics/2026-12-02/aaa/1.json': record('pr-2', '2026-12-02T09:00:00.000Z', 2, { proven: 3 }),
      'metrics/2026-12-03/bbb/2.json': record('pr-3', '2026-12-03T09:00:00.000Z', 3, { proven: 3, unverified: '2' }),
    },
    'a record published after the window is not a record': {
      'metrics/2026-12-02/aaa/1.json': record('pr-2', '2026-12-02T09:00:00.000Z', 2, { proven: 3 }),
      'metrics/2026-12-03/bbb/2.json': record('pr-3', '2026-12-03T09:00:00.000Z', 3, { proven: 2 }),
      'metrics/2026-12-21/ccc/3.json': 'not json',
    },
  }
  const outcomes = {}
  for (const [label, files] of Object.entries(scenarios)) {
    const repo = repository('acme/pilot', files)
    const report = await buildFleetReport(config, () => repo.client, { now: new Date('2026-12-22T00:00:00.000Z') })
    const rate = report.states[0].rate
    outcomes[label] = rate
    show(label, rate)
    for (const line of report.page.split('\n').filter((line) => line.startsWith('- Proven or failed') || line.startsWith('- Target'))) show(`${label}, page`, line)
    if ('unread' in rate) show(`${label}, needs attention`, report.summary.body.includes('its rate could not be read') ? 'yes' : 'no')
  }
  assert.equal(outcomes['every record readable, one published five days after the window'].pullRequests, 2)
  assert.ok('unread' in outcomes['one record in the window is not a record'])
  assert.ok('unread' in outcomes['a record in the window with a count that is not a whole number'])
  // A file published after the window may be a late run of the window's: never skipped.
  assert.match(outcomes['a record published after the window is not a record'].unread, /published after the window's last day/)
} else {
  console.error('usage: fleet-rate.mjs config|rate|target|read')
  process.exit(2)
}
