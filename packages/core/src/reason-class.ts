import { outOfReachClassOf } from './reach.js'
import { MODEL_FAILURES } from './runner.js'

/**
 * Why a criterion ended unverified, by class (#547), read from the start of
 * the reason the run recorded for it, where the code that wrote it names the
 * cause. Counted in code, never by a model. Every reason lands in exactly one
 * class; what no named cause claims is the environment, as the comment reads
 * it (evidence.ts).
 */
export type UnverifiedReasonClass = 'planning' | 'out-of-reach' | 'ran-nothing' | 'environment' | 'model' | 'verifier' | 'refused' | 'waived' | 'quarantined' | 'unrecorded'

/** The classes the standing report always names, in its order, with their words. */
export const UNVERIFIED_REASON_CLASSES: ReadonlyArray<readonly [UnverifiedReasonClass, string]> = [
  ['planning', 'planning gap'],
  // The planning gaps no pull request run can close (#546), counted apart.
  ['out-of-reach', "outside a pull request's reach"],
  ['ran-nothing', 'check ran nothing'],
  ['environment', 'environment'],
  ['model', 'model call failed'],
  ['verifier', 'verifier finding'],
  ['refused', 'refused'],
]

/** Classes named only when a reason falls in them: a human's waiver, a quarantined check, a record written before reasons were. */
export const OCCASIONAL_REASON_CLASSES: ReadonlyArray<readonly [UnverifiedReasonClass, string]> = [
  ['waived', 'waived'],
  ['quarantined', 'quarantined'],
  ['unrecorded', 'reason not recorded'],
]

/** The openings a run gives a criterion that nothing could check because of how it was planned (#64, #472), as evidence.ts reads them. */
const PLANNING_PREFIXES = ['the planner could not plan it', 'the planned command cannot run', 'check could not start']

/** The opening of a check that said, by its declared exit, that it ran nothing (#529). */
const RAN_NOTHING_PREFIX = 'the check ran nothing'

/**
 * A model call that failed is published by its fixed class (#469), wherever
 * the reason puts it: a planner batch that lost its call
 * (`the planner could not plan it: the model call failed`), or a planner run
 * that stopped before it finished. A verifier that did not answer, for any
 * reason, made no finding: its call is what failed.
 */
function modelCallFailed(reason: string): boolean {
  if (reason.startsWith('verifier did not answer')) return true
  if (Object.values(MODEL_FAILURES).some((failure) => reason.includes(failure))) return true
  return reason.startsWith('the planner could not plan it') && reason.includes('the run stopped (')
}

/** The class of one unverified criterion's recorded reason; a reason that was not recorded is `unrecorded`. */
export function unverifiedReasonClass(reason: string | undefined): UnverifiedReasonClass {
  if (reason === undefined || reason.trim() === '') return 'unrecorded'
  if (reason.startsWith('waived by ')) return 'waived'
  if (reason.startsWith('quarantined')) return 'quarantined'
  // An out-of-reach class (#546) is named by code at the start, before the
  // planner's own words, so nothing in those words can move it.
  if (outOfReachClassOf(reason) !== undefined) return 'out-of-reach'
  // Before planning and the verifier: a call that failed is the cause, whichever step lost it.
  if (modelCallFailed(reason)) return 'model'
  if (reason.startsWith('refused: ')) return 'refused'
  if (reason.startsWith('verifier') || reason.startsWith('the verifier ')) return 'verifier'
  if (PLANNING_PREFIXES.some((prefix) => reason.startsWith(prefix))) return 'planning'
  if (reason.startsWith(RAN_NOTHING_PREFIX)) return 'ran-nothing'
  return 'environment'
}
