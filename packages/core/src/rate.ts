/**
 * The proven-or-failed rate over a window (#465), counted one way wherever it
 * is shown: each pull request's latest run in the window, once. The fleet
 * report (#151) shows it for every repository, and the standing report (#547)
 * for its own, so both read the same records the same way.
 *
 * Nothing here reads a network or a file; it counts what it is given.
 */

import { OUT_OF_REACH, REACH_CLASSES, outOfReachClassOf, type ReachClass } from './reach.js'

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
  /**
   * Its unverified criteria outside a pull request's reach (#546), read from
   * the reasons its record keeps (`outOfReachOf`). Absent when there are
   * none, or the record keeps no reasons.
   */
  outOfReach?: number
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
  /** Of `criteria`, the unverified ones outside a pull request's reach (#546): left out of the rate within reach. */
  outOfReach: number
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
  let outOfReach = 0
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
    // Never more than the run's unverified count: a record whose reasons and
    // counts disagree cannot leave out criteria it did not count.
    outOfReach += Math.min(run.outOfReach ?? 0, run.counts.unverified ?? 0)
  }
  const rate: FleetRate = { window, pullRequests, criteria, decided, outOfReach, withoutPullRequest, withoutCriteria }
  if (target === undefined) return rate
  const status = pullRequests < target.pullRequests || criteria < target.criteria ? 'short' : decided * 100 >= target.rate * criteria ? 'met' : 'below'
  return { ...rate, target: { ...target, status } }
}

/** The share to one decimal, rounded down, so a rate just short of a target never reads as reaching it. */
export function ratePercent(decided: number, criteria: number): string {
  return `${(Math.floor((decided * 1000) / criteria) / 10).toFixed(1)}%`
}

/**
 * A run's unverified criteria outside a pull request's reach (#546), by
 * class, read from the reason each selected criterion records, where code
 * named the class. The standing report and the fleet report both count with
 * this, so the rate within reach is one number wherever it is shown. A
 * record that keeps no reasons counts none, and every criterion of it stays
 * within reach.
 */
export function outOfReachOf(selected: unknown): Record<ReachClass, number> {
  const byClass = Object.fromEntries(REACH_CLASSES.map((reachClass) => [reachClass, 0])) as Record<ReachClass, number>
  if (!Array.isArray(selected)) return byClass
  for (const criterion of selected as unknown[]) {
    if (typeof criterion !== 'object' || criterion === null) continue
    const { outcome, reason } = criterion as { outcome?: unknown; reason?: unknown }
    if (outcome !== 'unverified' || typeof reason !== 'string') continue
    const reachClass = outOfReachClassOf(reason)
    if (reachClass !== undefined) byClass[reachClass] += 1
  }
  return byClass
}

/** How many criteria a by-class count holds. */
export function outOfReachTotal(byClass: Record<ReachClass, number>): number {
  return REACH_CLASSES.reduce((sum, reachClass) => sum + byClass[reachClass], 0)
}

function criteriaWord(count: number): string {
  return `${count} ${count === 1 ? 'criterion' : 'criteria'}`
}

/**
 * The proven-or-failed rate over the criteria a pull request can reach
 * (#546), in words: the criteria outside its reach are left out of the
 * sample, and said to be. The rate as today is beside it, never replaced.
 */
export function reachableRateText(rate: { decided: number; criteria: number; outOfReach: number }): string {
  const reachable = rate.criteria - rate.outOfReach
  const left = rate.outOfReach === 0 ? `none ${OUT_OF_REACH}` : `leaving out ${criteriaWord(rate.outOfReach)} ${OUT_OF_REACH}`
  if (reachable <= 0) return `no criterion within a pull request's reach counted, ${left}`
  return `${rate.decided} of ${criteriaWord(reachable)} (${ratePercent(rate.decided, reachable)}), ${left}`
}
