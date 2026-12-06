import { judgeExecuted } from './judge.js'
import { NO_DIFF } from './plan-step.js'
import { BUILTIN_REDACTION_RULES } from './redact.js'
import type { Plan } from './plan.js'
import type { RunResult } from './result.js'

/**
 * A stored verdict replayed against the raw artifacts (#54). `verdict`,
 * `outcome` and `reason` name where the two disagree; `criteria` names a
 * criterion one side has and the other does not; `base` names a criterion
 * whose base outcome differs (#493).
 */
export interface ReplayDifference {
  criterionId?: string
  field: 'verdict' | 'outcome' | 'reason' | 'criteria' | 'base'
  stored: string
  replayed: string
}

/** The judged-result.json a run stored, as bytes and as parsed data. */
export interface StoredVerdict {
  bytes: string
  result: RunResult
}

export interface ReplayReport {
  /** The verdict recomputed from the artifacts alone. */
  result: RunResult
  /** The recomputed result, serialized exactly as judge writes it. */
  bytes: string
  /** Whether a judged-result.json was stored with the run. */
  stored: boolean
  /** Whether the stored file and the recompute are byte for byte the same. */
  identical: boolean
  /** Where the stored verdict and the recompute disagree. */
  differences: ReplayDifference[]
  /** Why the two can differ, when the reason is known. */
  explanation?: string
}

/**
 * Re-run a verdict from its artifacts (#54): the stored plan and raw results
 * in, the judged verdict out, through the one path `qare judge` uses, with no
 * verifier, so no model is called and nothing is reached. Against a stored
 * judged-result.json it says whether the recompute reproduces it byte for
 * byte, and when it does not, every criterion that moved and why.
 */
export async function replayRun(input: {
  plan: Plan
  executed: RunResult
  stored?: StoredVerdict
}): Promise<ReplayReport> {
  const texts = Object.fromEntries(input.plan.criteria.map((criterion) => [criterion.id, criterion.text]))
  const { result } = await judgeExecuted(input.executed, {
    texts,
    diff: NO_DIFF,
    rules: BUILTIN_REDACTION_RULES,
    ...(input.plan.usage === undefined ? {} : { planUsage: input.plan.usage }),
    ...(input.plan.profileSource === undefined ? {} : { planProfile: input.plan.profileSource }),
    ...(input.plan.exploreSkipped === true ? { planExploreSkipped: true as const } : {}),
  })
  const bytes = `${JSON.stringify(result, null, 2)}\n`
  if (input.stored === undefined)
    return { result, bytes, stored: false, identical: false, differences: [] }
  const identical = verdictBytes(input.stored.bytes) === verdictBytes(bytes)
  const differences = identical ? [] : compare(input.stored.result, result)
  const explanation =
    differences.length === 0 && !identical
      ? 'the verdicts agree, but the stored file is not what the recompute writes byte for byte'
      : downgradedByVerifier(input.stored.result, result)
        ? 'the stored verdict carries a downgrade the verifier model made; replaying without a model recomputes the verdict the code alone decides'
        : differences.length === 0
          ? undefined
          : 'the stored verdict does not follow from these artifacts; judge the same result.json with --runner none and compare the two'
  return { result, bytes, stored: true, identical, differences, ...(explanation === undefined ? {} : { explanation }) }
}

/**
 * The stored verdict as judge wrote it before the advisory review added its
 * key (#150). The recompute calls no model, so it has no review to add, and
 * the review is no part of the verdict: a stored file that differs only by
 * that key reproduces. Bytes that are not a JSON object, or carry no such
 * key, are compared as they are.
 */
/**
 * A judged result's bytes without what describes the run but decides none of
 * it: the advisory review (#150), each criterion's text, the plan's spend
 * (#373) and which profile the plan read (#431). A result stored before those fields existed replays as identical,
 * and so does one that carried them.
 */
function verdictBytes(bytes: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes)
  } catch {
    return bytes
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return bytes
  const rest: Record<string, unknown> = { ...parsed }
  delete rest.advisory
  delete rest.planUsage
  delete rest.planProfile
  delete rest.planExploreSkipped
  if (Array.isArray(rest.criteria))
    rest.criteria = rest.criteria.map((criterion: unknown) => {
      if (typeof criterion !== 'object' || criterion === null || Array.isArray(criterion)) return criterion
      const described: Record<string, unknown> = { ...criterion }
      delete described.text
      return described
    })
  return `${JSON.stringify(rest, null, 2)}\n`
}

function compare(stored: RunResult, replayed: RunResult): ReplayDifference[] {
  const differences: ReplayDifference[] = []
  if (stored.verdict !== replayed.verdict)
    differences.push({ field: 'verdict', stored: stored.verdict, replayed: replayed.verdict })
  const storedById = new Map(stored.criteria.map((criterion) => [criterion.id, criterion]))
  const replayedById = new Map(replayed.criteria.map((criterion) => [criterion.id, criterion]))
  for (const criterion of replayed.criteria) {
    const before = storedById.get(criterion.id)
    if (before === undefined) {
      differences.push({ criterionId: criterion.id, field: 'criteria', stored: 'absent', replayed: criterion.outcome })
      continue
    }
    if (before.outcome !== criterion.outcome)
      differences.push({ criterionId: criterion.id, field: 'outcome', stored: before.outcome, replayed: criterion.outcome })
    else if (reasonOf(before) !== reasonOf(criterion))
      differences.push({
        criterionId: criterion.id,
        field: 'reason',
        stored: reasonOf(before) ?? '',
        replayed: reasonOf(criterion) ?? '',
      })
    if (before.base !== undefined && criterion.base !== undefined && before.base.outcome !== criterion.base.outcome)
      differences.push({ criterionId: criterion.id, field: 'base', stored: before.base.outcome, replayed: criterion.base.outcome })
  }
  for (const criterion of stored.criteria)
    if (!replayedById.has(criterion.id))
      differences.push({ criterionId: criterion.id, field: 'criteria', stored: criterion.outcome, replayed: 'absent' })
  return differences
}

function downgradedByVerifier(stored: RunResult, replayed: RunResult): boolean {
  const replayedOf = (id: string): RunResult['criteria'][number] | undefined => replayed.criteria.find((criterion) => criterion.id === id)
  return stored.criteria.some(
    (criterion) =>
      (criterion.outcome === 'failed' && reasonOf(criterion)?.startsWith('verifier:') === true && replayedOf(criterion.id)?.outcome === 'proven') ||
      // A base proof the verifier took away (#493), which a replay without a model keeps.
      (criterion.base?.outcome === 'not-compared' && /^(the )?verifier\b/.test(criterion.base.reason ?? '') && replayedOf(criterion.id)?.base?.outcome === 'proven'),
  )
}

function reasonOf(criterion: RunResult['criteria'][number]): string | undefined {
  return 'reason' in criterion ? criterion.reason : undefined
}
