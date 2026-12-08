import { cellSpan, postedCriterionCell, renderReport } from './evidence.js'
import type { Plan, PlanCheck } from './plan.js'
import { OUT_OF_REACH, isReachClass } from './reach.js'
import { redactText } from './redact.js'
import type { RunResult } from './result.js'

/**
 * The summaries the plan and execute jobs write on the run page (#472). A
 * reader sees each criterion by its words, what was planned for it or why
 * nothing was, and how the run came out, in the same table the comment and
 * the check run use. Everything here is published, so it is redacted with the
 * built-in rules and every piece of issue or model text is a code span.
 */

/** A check's kind in the words a criterion's proof type uses: flow, http, command, suite, audit. */
function checkKind(check: PlanCheck): string {
  if (check.kind === 'flow') return check.suite === undefined ? 'flow' : 'suite'
  if (check.kind === 'a11y') return 'audit'
  return check.kind
}

function seconds(durationMs: number): number {
  return Math.round(durationMs / 100) / 10
}

export function renderPlanSummary(plan: Plan): string {
  const redact = (text: string): string => redactText(text)
  const criteria = plan.criteria.map((criterion) => ({ ...criterion, text: redact(criterion.text) }))
  const unplannable = criteria.filter((criterion) => 'unplannable' in criterion).length
  const row = new Map(criteria.map((criterion, index) => [criterion.id, index + 1]))
  const lines = [
    `## QARE plan: ${criteria.length} criteria, ${criteria.length - unplannable} planned, ${unplannable} unplannable`,
    '',
    '| # | criterion | planned check | why |',
    '| --- | --- | --- | --- |',
    ...criteria.map((criterion, index) => {
      if ('unplannable' in criterion)
        return `| ${index + 1} | ${postedCriterionCell(criterion)} | none: ${isReachClass(criterion.unplannableClass) ? `${OUT_OF_REACH} (${criterion.unplannableClass})` : 'unplannable'} | ${cellSpan(redact(criterion.unplannable))} |`
      const checks = criterion.checks.map((check) => `${checkKind(check)} ${cellSpan(redact(check.name))}`).join(', ')
      return `| ${index + 1} | ${postedCriterionCell(criterion)} | ${checks} | ${cellSpan(redact(criterion.proofNote ?? ''))} |`
    }),
  ]
  // Where planning time went (#418), each batch's criteria named by their row.
  const timing = plan.timing ?? []
  if (timing.length > 0) {
    const named = (ids: readonly string[]): string => ids.map((id) => String(row.get(id) ?? cellSpan(id))).join(', ')
    const slowest = timing.reduce((slow, batch) => (batch.durationMs > slow.durationMs ? batch : slow))
    lines.push(
      '',
      'Planning time, by batch. Batches planned at once overlap, so the times add up to more than the step took.',
      '',
      '| criteria | outcome | seconds | model turns |',
      '| --- | --- | --- | --- |',
      ...timing.map((batch) => `| ${named(batch.criteria)} | ${batch.outcome} | ${seconds(batch.durationMs)} | ${batch.turns} |`),
      '',
      `Slowest: criteria ${named(slowest.criteria)}, ${seconds(slowest.durationMs)} s over ${slowest.turns} model turns.`,
    )
  }
  return `${lines.join('\n')}\n`
}

/**
 * The execute job's summary: the outcome counts and the criterion table as
 * the run recorded them, before the judge's verifier reviews the evidence.
 */
export function renderRunSummary(result: RunResult, artifactUrl: string | undefined): string {
  return `${renderReport(result, { kind: 'artifact', url: artifactUrl }, { title: 'QARE run, before the judge reviews it' })}\n\nThe judge reviews this evidence next, and can only lower an outcome: the verdict it publishes is in the publish job's summary, the "QARE verdict" check run and the pull request comment.\n`
}
