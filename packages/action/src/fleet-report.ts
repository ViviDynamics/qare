import {
  DEFAULT_STALE_AFTER,
  FLEET_LABEL,
  FLEET_SUMMARY_MARKER,
  LEDGER_FILE,
  classifySweep,
  fleetAttention,
  fleetAttentionKeyOf,
  fleetLedger,
  fleetRateOf,
  fleetRunOf,
  fleetSummaryDraft,
  inFleetWindow,
  isUnread,
  mainPassesPath,
  parseLedgerDocument,
  parseMainPasses,
  parseSweepConfig,
  renderFleetReport,
} from '@qare/core'
import type {
  FleetConfig,
  FleetIssue,
  FleetIssues,
  FleetLedger,
  FleetRate,
  FleetRepositoryConfig,
  FleetRepositoryState,
  FleetRun,
  FleetTarget,
  FleetWindow,
  SweepConfig,
  Unread,
} from '@qare/core'
import type { GitHubClient, GitHubIssue } from './github.js'

/**
 * The fleet report's reading and publishing half (#151). It reads each listed
 * repository through GitHub's API with whatever identity the caller holds,
 * and publishes one page and one summary issue in the repository it runs in.
 *
 * It only reads the other repositories: it files nothing there, comments on
 * nothing, and writes no reference GitHub would record on their issues.
 *
 * Every part of a repository is read on its own. One that cannot be read
 * (the identity cannot see the repository, a ledger that does not parse, a
 * record that is not one) is reported as unread with the reason, and the
 * rest of the report still stands.
 */

/** The branch run records ride on (ADR-0002, #51). */
const ASSETS_BRANCH = 'qa-assets'
const METRICS_PREFIX = 'metrics/'
/**
 * The most run records one part of a report reads from a repository, each one
 * request: the latest runs, and the rate's window, each read at most this many
 * (a record both read is read once).
 */
const MAX_RECORDS_READ = 400
/**
 * How long after the window's last day a record is still looked for. A
 * record's path is the day it was published, and GitHub lets a failed publish
 * job be run again for 30 days, so a run recorded in the window can land that late.
 */
const LATE_DAYS = 30

function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ').slice(0, 300)
}

type AssetsHead = string | undefined | Unread

async function readLedger(client: GitHubClient, config: FleetRepositoryConfig, now: Date, assets: AssetsHead): Promise<FleetLedger | 'absent' | Unread> {
  try {
    // A file that is not there and a branch that is not there both answer
    // 404. Only the first is a repository with no ledger.
    const head = await client.getBranchHead(config.branch)
    if (head === undefined) return { unread: `the branch ${config.branch} was not found, so its ledger cannot be read` }
    const text = await client.getContents(`${config.ledger}/${LEDGER_FILE}`, head)
    if (text === undefined) return 'absent'
    const document = parseLedgerDocument(JSON.parse(text.toString('utf8')))
    // The repository's own thresholds for what is stale, when it sets any.
    const sweep = await client.getContents(`${config.ledger}/sweep.json`, head)
    const thresholds: SweepConfig = sweep === undefined ? { default: { staleAfter: DEFAULT_STALE_AFTER } } : parseSweepConfig(JSON.parse(sweep.toString('utf8')))
    // Main records passes outside the ledger. Apply the same entry digest and
    // expiration rules as sweep. A missing record is normal before the first pass.
    if (isUnread(assets)) return assets
    const path = mainPassesPath(config.ledger)
    const raw = assets === undefined ? undefined : await client.getContents(path, assets)
    let passes
    if (raw !== undefined) {
      try {
        passes = parseMainPasses(raw.toString('utf8'))
      } catch {
        // A parser error can quote private contents on the shared page.
        return { unread: `invalid record of main passes at ${path}` }
      }
    }
    return fleetLedger(classifySweep(document.entries, document.changes, thresholds, { now, ...(passes && { passes }) }))
  } catch (error) {
    return { unread: reason(error) }
  }
}

/** Every run record's path on `qa-assets`; none when the branch is not there, since no run has recorded one. */
async function listRecords(client: GitHubClient, head: AssetsHead): Promise<string[] | Unread> {
  if (isUnread(head)) return head
  if (head === undefined) return []
  return (await client.listTreePaths(await client.getCommitTree(head))).filter((path) => path.startsWith(METRICS_PREFIX) && path.endsWith('.json'))
}

/** The day a record's path names: the day it was published on, which is its run's day or the one after. */
function dayOf(path: string): string {
  return path.slice(METRICS_PREFIX.length).split('/')[0] ?? ''
}

/**
 * One repository's records, each read once however many parts of the report
 * use it. A record that is not one, or not there, is undefined.
 */
function recordReader(client: GitHubClient, head: AssetsHead): (path: string) => Promise<FleetRun | undefined> {
  const read = new Map<string, Promise<FleetRun | undefined>>()
  return (path) => {
    if (typeof head !== 'string') return Promise.resolve(undefined)
    let pending = read.get(path)
    if (pending === undefined) {
      pending = client.getContents(path, head).then((content) => {
        try {
          return content === undefined ? undefined : fleetRunOf(JSON.parse(content.toString('utf8')))
        } catch {
          return undefined
        }
      })
      read.set(path, pending)
    }
    return pending
  }
}

async function readRuns(records: string[], readRecord: (path: string) => Promise<FleetRun | undefined>, limit: number): Promise<FleetRun[] | Unread> {
  try {
    // A record's path is its date, then the commit it ran on: the records
    // of one day sort by commit, not by time. So whole days are read, newest
    // first, until there are at least as many records as are shown, and the
    // order within them is each record's own moment.
    const byDay = new Map<string, string[]>()
    for (const path of records) byDay.set(dayOf(path), [...(byDay.get(dayOf(path)) ?? []), path])
    const paths: string[] = []
    for (const day of [...byDay.keys()].sort().reverse()) {
      const held = byDay.get(day) ?? []
      // A day too busy to read whole cannot be searched for its latest run:
      // said, never guessed at from a part of it.
      if (paths.length + held.length > MAX_RECORDS_READ)
        return { unread: `${day} holds ${held.length} run records on ${ASSETS_BRANCH}, more than the ${MAX_RECORDS_READ} the report reads to find the latest` }
      paths.push(...held)
      if (paths.length >= limit) break
    }
    const runs: FleetRun[] = []
    let unreadable = 0
    for (const path of paths) {
      const run = await readRecord(path)
      if (run === undefined) unreadable += 1
      else runs.push(run)
    }
    // Any record that cannot be read may be the latest run: said, never
    // skipped, since an older run that passed would otherwise stand in for it.
    if (unreadable > 0) return { unread: `${unreadable} of the ${paths.length} newest run records on ${ASSETS_BRANCH} could not be read as one, so the latest run is not known` }
    return runs.sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt)).slice(0, limit)
  } catch (error) {
    return { unread: reason(error) }
  }
}

/** The day `days` after a `YYYY-MM-DD` day. */
function dayAfter(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/**
 * The proven-or-failed rate over the window (#465), from every record in it.
 * A record is found by its path's day, which is the day it was published:
 * the run's own day, or later when its publish job ran again. So the days up
 * to `LATE_DAYS` after the window's last are read too, and each record is then
 * held to the window by when it was recorded.
 *
 * A record read that cannot be read, a record in the window whose counts are
 * not whole, or more records than the report reads, leave the rate unread: a
 * rate from part of the window could say a target is met. That holds for a
 * record published after the window too, since it may be a late run of the
 * window's; the reason says so, and removing or mending the file brings the
 * rate back.
 */
async function readRate(
  records: string[],
  readRecord: (path: string) => Promise<FleetRun | undefined>,
  window: FleetWindow,
  target: FleetTarget | undefined,
): Promise<FleetRate | Unread> {
  try {
    const until = window.until
    const last = until === undefined ? undefined : dayAfter(until, LATE_DAYS)
    const paths = records.filter((path) => dayOf(path) >= window.since && (last === undefined || dayOf(path) <= last))
    if (paths.length > MAX_RECORDS_READ) return { unread: `the window holds ${paths.length} run records on ${ASSETS_BRANCH}, more than the ${MAX_RECORDS_READ} the report reads` }
    const runs: FleetRun[] = []
    const unreadable: string[] = []
    let incomplete = 0
    for (const path of paths) {
      const run = await readRecord(path)
      if (run === undefined) unreadable.push(path)
      else if (run.countsIncomplete === true && inFleetWindow(run.recordedAt, window)) incomplete += 1
      else runs.push(run)
    }
    if (unreadable.length > 0) {
      const late = unreadable.filter((path) => until !== undefined && dayOf(path) > until).length
      const where = late === 0 ? '' : `, ${late} of them published after the window's last day, where a late run of the window's would be`
      return { unread: `${unreadable.length} of the ${paths.length} run records read for the window on ${ASSETS_BRANCH} could not be read as one${where}, so the rate is not known` }
    }
    if (incomplete > 0) return { unread: `${incomplete} run ${incomplete === 1 ? 'record' : 'records'} in the window on ${ASSETS_BRANCH} ${incomplete === 1 ? 'has' : 'have'} counts that are missing or not whole numbers, so the rate is not known` }
    return fleetRateOf(runs, window, target)
  } catch (error) {
    return { unread: reason(error) }
  }
}

async function readIssues(client: GitHubClient): Promise<FleetIssues | Unread> {
  try {
    // Read from the issue listing, not the search: the search index lags a
    // new issue by minutes, so a regression filed a moment ago would be
    // missing and its repository shown healthy, and the search has a rate
    // limit of its own that a fleet would reach.
    const open = async (label: string): Promise<FleetIssue[]> =>
      (await client.listOpenIssuesByLabel(label)).map((issue) => ({ number: issue.number, title: issue.title })).sort((a, b) => a.number - b.number)
    return { regression: await open('qa-regression'), environment: await open('qa-environment'), failure: await open('qa-failure') }
  } catch (error) {
    return { unread: reason(error) }
  }
}

export async function readFleetRepository(
  client: GitHubClient,
  config: FleetRepositoryConfig,
  opts: { now: Date; runs: number; window?: FleetWindow; target?: FleetTarget },
): Promise<FleetRepositoryState> {
  // GitHub answers 404 for a repository the identity cannot see, exactly as
  // for a file or a branch that is not there. Asked first, so a repository
  // that cannot be seen is unread in every part, and never one with no
  // ledger, no runs and no issues.
  let visible: boolean
  let why = `this identity (${client.identity.kind}) cannot see ${config.repository}: GitHub answers that it is not found`
  try {
    visible = await client.canSeeRepository()
  } catch (error) {
    visible = false
    why = reason(error)
  }
  const rated = opts.window !== undefined
  if (!visible) return { repository: config.repository, ledger: { unread: why }, runs: { unread: why }, issues: { unread: why }, ...(rated ? { rate: { unread: why } } : {}) }
  // Pin one snapshot across pass records, the metrics tree and its contents.
  const assets = await client.getBranchHead(ASSETS_BRANCH).catch((error: unknown) => ({ unread: reason(error) }))
  const ledger = await readLedger(client, config, opts.now, assets)
  // The records are listed once: the latest runs and the rate both read from them.
  let records: string[] | Unread
  try {
    records = await listRecords(client, assets)
  } catch (error) {
    records = { unread: reason(error) }
  }
  const readRecord = recordReader(client, assets)
  const runs = isUnread(records) ? records : await readRuns(records, readRecord, opts.runs)
  const rate = opts.window === undefined ? undefined : isUnread(records) ? records : await readRate(records, readRecord, opts.window, opts.target)
  return { repository: config.repository, ledger, runs, issues: await readIssues(client), ...(rate === undefined ? {} : { rate }) }
}

export interface FleetReport {
  states: FleetRepositoryState[]
  /** The page, as Markdown. */
  page: string
  summary: { title: string; key: string; body: string }
  attention: number
}

/**
 * Read every listed repository and render the report. `clientFor` hands back
 * the client a repository is read through; a repository no client can be made
 * for is reported as unread in every part, like one that cannot be reached.
 */
export async function buildFleetReport(config: FleetConfig, clientFor: (repository: string) => GitHubClient, opts: { now: Date; where?: string }): Promise<FleetReport> {
  const states: FleetRepositoryState[] = []
  for (const repository of config.repositories) {
    let client: GitHubClient
    try {
      client = clientFor(repository.repository)
    } catch (error) {
      const unread = { unread: reason(error) }
      states.push({ repository: repository.repository, ledger: unread, runs: unread, issues: unread, ...(config.window === undefined ? {} : { rate: unread }) })
      continue
    }
    states.push(
      await readFleetRepository(client, repository, {
        now: opts.now,
        runs: config.runs,
        ...(config.window === undefined ? {} : { window: config.window }),
        ...(config.target === undefined ? {} : { target: config.target }),
      }),
    )
  }
  const at = opts.now.toISOString()
  return { states, page: renderFleetReport(states, at), summary: fleetSummaryDraft(states, at, opts.where), attention: fleetAttention(states).length }
}

export interface FleetPublication {
  /** The path the page was committed at, on the branch. */
  page: { branch: string; path: string }
  /** The summary issue, and whether this report rewrote it. */
  summary: { issue: number; action: 'created' | 'updated' | 'unchanged' }
}

/**
 * Publish in the repository the report runs in: the page as one file on a
 * branch, rewritten in place, and the summary issue, found by its marker.
 * The issue is rewritten only when what needs attention changed, so a
 * watcher hears from it only then; the page always carries the latest.
 */
export async function publishFleetReport(home: GitHubClient, report: FleetReport, opts: { branch: string; path: string }): Promise<FleetPublication> {
  // The page: one commit on top of the branch, which only moves forward. A
  // push that loses a race with another run reads the head again, three times.
  const blob = await home.createBlob(Buffer.from(report.page, 'utf8'))
  let pushed = false
  let last: unknown
  for (let attempt = 1; attempt <= 3 && !pushed; attempt += 1) {
    const parent = await home.getBranchHead(opts.branch)
    const tree = await home.createTree([{ path: opts.path, mode: '100644', type: 'blob', sha: blob }], parent === undefined ? undefined : await home.getCommitTree(parent))
    const commit = await home.createCommit(`fleet report: ${report.states.length} ${report.states.length === 1 ? 'repository' : 'repositories'}, ${report.attention} needing attention`, tree, parent === undefined ? [] : [parent])
    try {
      await home.pushBranch(opts.branch, commit, parent)
      pushed = true
    } catch (error) {
      last = error
    }
  }
  if (!pushed) throw last

  // Found by its label in the issue listing, not by the search: the search
  // index lags an issue's creation by minutes, so a run soon after the first
  // would not find the issue and would open a second. The listing reads the
  // issues themselves. Should two ever exist (two runs at the same instant;
  // the guide's workflow takes a concurrency group against that), the oldest
  // is the one kept current, every time.
  // The marker is public, and anyone can open an issue that carries it. Only
  // an issue this identity opened is the summary: the report keeps its own
  // issue current and never writes to somebody else's.
  const author = await home.identity.login()
  const marked = (issues: GitHubIssue[]): GitHubIssue[] =>
    issues.filter((issue) => issue.user?.login === author && (issue.body ?? '').includes(FLEET_SUMMARY_MARKER)).sort((a, b) => a.number - b.number)
  let existing = marked(await home.listOpenIssuesByLabel(FLEET_LABEL))[0]
  // GitHub drops a label without a word when the identity may not apply one,
  // and an issue without its label is not in that listing. So when the
  // listing holds none, the marker is looked for through the search as well:
  // late for an issue opened minutes ago, but it keeps an unlabelled one
  // from being opened again on every run.
  if (existing === undefined) existing = marked(await home.searchIssues(`repo:${home.repository} in:body is:issue is:open "${FLEET_SUMMARY_MARKER}"`))[0]
  if (existing === undefined) {
    const created = await home.createIssue(report.summary.title, report.summary.body, [FLEET_LABEL])
    return { page: opts, summary: { issue: created.number, action: 'created' } }
  }
  if (fleetAttentionKeyOf(existing.body ?? '') === report.summary.key) return { page: opts, summary: { issue: existing.number, action: 'unchanged' } }
  await home.patchIssueBody(existing.number, report.summary.body)
  return { page: opts, summary: { issue: existing.number, action: 'updated' } }
}
