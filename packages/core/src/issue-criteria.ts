import { createHash } from 'node:crypto'

import { normalizeWording } from './criterion-identity.js'
import { pullRequestText } from './linked-issues.js'
import type { PlanCriterionInput } from './plan-step.js'

/**
 * `none-stated`: the issue has no criteria section, so it states nothing to
 * check. `empty-section`: it has the heading and nothing usable under it,
 * which is a malformed statement of criteria rather than an absent one.
 * `unreadable`: it states criteria in a form qare cannot read, the label with
 * the criteria on the same line (#456), which must not end green.
 */
export type IssueCriteriaProblem = 'none-stated' | 'empty-section' | 'unreadable'

export class IssueCriteriaError extends Error {
  readonly problem: IssueCriteriaProblem

  constructor(problem: IssueCriteriaProblem, message: string) {
    super(message)
    this.name = 'IssueCriteriaError'
    this.problem = problem
  }
}

/** The labels this org writes acceptance criteria under. */
const LABELS = ['acceptance criteria', 'done when']
const ANY_HEADING = /^#{1,6}\s+\S/
/** A line opening with a bold run, `**Problem.**` or `**Notes**`: the start of another labelled part (#456). */
const BOLD_LABEL = /^\s*(\*\*|__)[^*_\s][^*_]*(\*\*|__)/
/** A list item: `-`, `*` or `+`, or numbered as `1.` or `1)` (#456). */
const ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/
/** The forms qare reads, named when it meets one it cannot. */
const READ_FORMS =
  'a heading "## Acceptance criteria" or "## Done when", or the label on a line of its own (bold, italic or plain, with or without a colon), followed by one list item per criterion'

/**
 * Whether a line is the criteria label alone (#456): a Markdown heading, or
 * the words on a line of their own, bold, italic or plain, with or without a
 * colon inside or outside the markup.
 */
function isLabel(line: string): boolean {
  const bare = line
    .trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/^(\*\*|__|\*|_)(.*?)\1(:?)$/, '$2$3')
    .replace(/:$/, '')
    .trim()
    .toLowerCase()
  return LABELS.includes(bare)
}

/** A line that opens with the label and then states criteria on the same line, which qare cannot split (#456). */
function isInlineLabel(line: string): boolean {
  return new RegExp(`^\\W*(${LABELS.join('|')})\\W*:\\s*\\S`, 'i').test(line.trim()) && !isLabel(line)
}

/**
 * The id for a criterion, derived from its wording.
 *
 * Deliberately not `mintCriterionId`, which is random: an id read off an issue
 * has to be the same on every run, or a rerun would look like a different set
 * of criteria and nothing could be compared across runs. Normalizing first
 * means punctuation and case changes are the same criterion, which is the same
 * rule `resolveCriterion` uses when matching a reworded one.
 */
export function criterionIdFor(text: string): string {
  const normalized = normalizeWording(text)
  return `c-${createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)}`
}

/**
 * The acceptance criteria stated in an issue body.
 *
 * Fails closed. An issue with no criteria section, or a section with no items,
 * raises rather than returning an empty list: zero criteria would make a run
 * vacuously green, which is the outcome qare exists to prevent.
 */
export function criteriaFromIssue(body: string): PlanCriterionInput[] {
  return readCriteria(body, 'issue')
}

/** An absent list in the PR is a neutral skip. A malformed one still stops collection. */
export function criteriaFromPullRequest(body: string): PlanCriterionInput[] {
  return readCriteria(pullRequestText(body), 'pr')
}

function readCriteria(body: string, kind: 'issue' | 'pr'): PlanCriterionInput[] {
  const source = kind === 'pr' ? 'the pull request description' : 'the issue'
  const lines = String(body ?? '').split('\n')
  const start = lines.findIndex((line) => isLabel(line))
  if (start === -1) {
    // The label with the criteria on the same line is a statement qare cannot
    // read, not an absent one: ending green would check nothing (#456).
    if (lines.some((line) => isInlineLabel(line)))
      throw new IssueCriteriaError('unreadable', `${source} states acceptance criteria in a form qare cannot read: write ${READ_FORMS}`)
    if (kind === 'pr') return []
    throw new IssueCriteriaError('none-stated', `the issue states no acceptance criteria: expected ${READ_FORMS}`)
  }

  const criteria: PlanCriterionInput[] = []
  const seen = new Set<string>()
  for (const line of lines.slice(start + 1)) {
    if (ANY_HEADING.test(line) || BOLD_LABEL.test(line)) break
    const item = ITEM.exec(line)
    const text = item?.[1]?.replace(/^\[[ xX]\]\s*/, '').trim()
    if (!text) continue
    const id = criterionIdFor(text)
    // The same wording twice is one criterion, not two: planning it twice
    // would double every check it maps to.
    if (seen.has(id)) continue
    seen.add(id)
    criteria.push({ id, text })
  }

  if (criteria.length === 0)
    throw new IssueCriteriaError(
      'empty-section',
      `${source} has a criteria section with no criteria in it. Add a list of behaviours to check.`,
    )
  return criteria
}

/**
 * The acceptance criteria several issues state between them, each issue read
 * on its own and the same wording counted once.
 *
 * An issue with no criteria section contributes nothing, and when none has
 * one the result is empty: there is nothing to check, and whether that is
 * neutral is the caller's call. A criteria section with nothing usable in it
 * still throws, naming the issue, because a malformed statement of criteria
 * is not the same as stating none.
 */
export function criteriaFromIssues(issues: { name: string; body: string }[]): PlanCriterionInput[] {
  const criteria = new Map<string, PlanCriterionInput>()
  for (const issue of issues) {
    let stated: PlanCriterionInput[]
    try {
      stated = criteriaFromIssue(issue.body)
    } catch (error) {
      if (error instanceof IssueCriteriaError && error.problem === 'none-stated') continue
      if (error instanceof IssueCriteriaError)
        throw new IssueCriteriaError(error.problem, `${issue.name}: ${error.message}`)
      throw error
    }
    for (const criterion of stated) if (!criteria.has(criterion.id)) criteria.set(criterion.id, criterion)
  }
  return [...criteria.values()]
}
