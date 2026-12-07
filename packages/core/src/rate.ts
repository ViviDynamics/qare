/**
 * The proven-or-failed rate over a window (#465), counted one way wherever it
 * is shown: each pull request's latest run in the window, once. The fleet
 * report (#151) shows it for every repository, and the standing report (#547)
 * for its own, so both read the same records the same way.
 *
 * Nothing here reads a network or a file; it counts what it is given.
 */

/** Whole UTC days, `YYYY-MM-DD`: from the start of `since` to the end of `until`, or with no end. */
export interface FleetWindow {
  since: string
  until?: string
}

export interface FleetTarget {
  /** The least proven-or-failed share, a whole percentage. */
  rate: number
  /** The fewest pull requests the rate must rest on before it can meet the target. */
  pullRequests: number
  /** The fewest criteria the rate must rest on before it can meet the target. */
  criteria: number
}

/** One run of a repository, as its metrics record on `qa-assets` describes it (#51). */
export interface FleetRun {
  runId: string
  recordedAt: string
  verdict: string
  /** The pull request it checked, when the record says. */
  pr?: number
  /** How its criteria came out: outcome to count. */
  counts: Record<string, number>
  /**
   * The record's counts were missing, or held a count that is not a whole
   * number, which was left out. The latest runs still show what could be
   * read; the rate (#465) takes such a record as one it could not read.
   */
  countsIncomplete?: true
}

/**
 * The proven-or-failed rate over a window (#465), measured as #383's target is:
 * each pull request's latest run in the window, once. `decided` of `criteria`
 * ended proven or failed; with no criterion counted there is no rate.
 */
export interface FleetRate {
  window: FleetWindow
  pullRequests: number
  criteria: number
  decided: number
  /** Runs in the window that checked no pull request: left out, and said to be. */
  withoutPullRequest: number
  /** Pull requests whose latest run in the window counted no criterion: not in the sample, and said to be. */
  withoutCriteria: number
  target?: FleetTarget & { status: 'met' | 'below' | 'short' }
}

/** Whether a moment falls inside the window's whole UTC days. */
export function inFleetWindow(recordedAt: string, window: FleetWindow): boolean {
  const at = Date.parse(recordedAt)
  if (!Number.isFinite(at)) return false
  if (at < Date.parse(`${window.since}T00:00:00.000Z`)) return false
  return window.until === undefined || at < Date.parse(`${window.until}T00:00:00.000Z`) + 24 * 60 * 60 * 1000
}

/**
 * Each pull request's latest run among the runs in the window, by when it was
 * recorded, whatever its verdict: a pull request pushed and checked again is
 * one pull request, not several. A run that checked no pull request is left
 * out and counted. With no window every run given is in it.
 */
export function latestRunPerPullRequest<T extends Pick<FleetRun, 'runId' | 'recordedAt' | 'pr'>>(runs: T[], window?: FleetWindow): { latest: T[]; withoutPullRequest: number } {
  const latest = new Map<number, T>()
  let withoutPullRequest = 0
  for (const run of runs) {
    if (window !== undefined && !inFleetWindow(run.recordedAt, window)) continue
    if (run.pr === undefined) {
      withoutPullRequest += 1
      continue
    }
    const held = latest.get(run.pr)
    // Two runs recorded at the same moment are told apart by run id, so the
    // same records always give the same rate, whatever order they are read in.
    const later = held === undefined || Date.parse(run.recordedAt) > Date.parse(held.recordedAt) || (run.recordedAt === held.recordedAt && run.runId > held.runId)
    if (later) latest.set(run.pr, run)
  }
  return { latest: [...latest.values()], withoutPullRequest }
}

/**
 * The rate over a window, from the runs recorded in it (#465). Only the latest
 * run of each pull request counts (`latestRunPerPullRequest`).
 *
 * The target is met only with at least its pull requests and criteria, and a
 * share at or above its rate, compared exactly rather than as a rounded figure.
 */
export function fleetRateOf(runs: FleetRun[], window: FleetWindow, target?: FleetTarget): FleetRate {
  const { latest, withoutPullRequest } = latestRunPerPullRequest(runs, window)
  let pullRequests = 0
  let withoutCriteria = 0
  let criteria = 0
  let decided = 0
  for (const run of latest) {
    const counted = Object.values(run.counts).reduce((sum, count) => sum + count, 0)
    // A pull request whose latest run counted nothing adds nothing to the
    // rate, and must not add to the sample the target is held to either.
    if (counted === 0) {
      withoutCriteria += 1
      continue
    }
    pullRequests += 1
    criteria += counted
    decided += (run.counts.proven ?? 0) + (run.counts.failed ?? 0)
  }
  const rate: FleetRate = { window, pullRequests, criteria, decided, withoutPullRequest, withoutCriteria }
  if (target === undefined) return rate
  const status = pullRequests < target.pullRequests || criteria < target.criteria ? 'short' : decided * 100 >= target.rate * criteria ? 'met' : 'below'
  return { ...rate, target: { ...target, status } }
}

/** The share to one decimal, rounded down, so a rate just short of a target never reads as reaching it. */
export function ratePercent(decided: number, criteria: number): string {
  return `${(Math.floor((decided * 1000) / criteria) / 10).toFixed(1)}%`
}
