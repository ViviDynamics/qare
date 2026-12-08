/**
 * Criteria outside a pull request's reach (#546): what only real CI,
 * hardware, a release, a deployment, something after the merge or the pull
 * request process itself can show. A pull request run can make no check that
 * shows them, so they end unverified; the class names why, and counts them
 * apart from the gaps a pull request run could close.
 *
 * The class changes how a criterion is named and counted, never its outcome
 * (CONSTITUTION §4): an out-of-reach criterion is still unverified, never
 * proven or waived, and nothing in it is taken from another job's result.
 */

/** The classes of a criterion no pull request run can reach, in the order they are named. */
export const REACH_CLASSES = ['ci', 'release', 'deployment', 'after-merge', 'process'] as const
export type ReachClass = (typeof REACH_CLASSES)[number]

/** The classes an unplannable answer may carry: an out-of-reach class, or `gap` for what a pull request run could check but this plan cannot. */
export const UNPLANNABLE_CLASSES = [...REACH_CLASSES, 'gap'] as const
export type UnplannableClass = (typeof UNPLANNABLE_CLASSES)[number]

export function isReachClass(value: unknown): value is ReachClass {
  return typeof value === 'string' && (REACH_CLASSES as readonly string[]).includes(value)
}

export function isUnplannableClass(value: unknown): value is UnplannableClass {
  return typeof value === 'string' && (UNPLANNABLE_CLASSES as readonly string[]).includes(value)
}

/** What each class means, in the words the planner is told and the comment shows. */
export const REACH_CLASS_MEANING: Record<UnplannableClass, string> = {
  ci: 'only real CI, a hosted runner or hardware shows it',
  release: 'only a published release shows it',
  deployment: 'only a deployed environment shows it',
  'after-merge': 'only something after the merge shows it: a later pull request, a later run, a score over runs',
  process: "it is about the pull request process: the pull request's own text, a review, an approval",
  gap: 'a pull request run could check it, but nothing this plan can declare does',
}

/** What each out-of-reach class is about, as a thing that shows a criterion, for the correction that names it. */
export const REACH_CLASS_SUBJECT: Record<ReachClass, string> = {
  ci: 'only real CI, a hosted runner or hardware',
  release: 'only a published release',
  deployment: 'only a deployed environment',
  'after-merge': 'only a later pull request, a later run or a score over runs',
  process: "only the pull request's own text, a review or an approval",
}

/**
 * The words a criterion's own text must hold for the planner's class to
 * stand (#546), so a criterion a pull request run could check cannot be
 * hidden in an out-of-reach class. Read from the criterion as asked, never
 * from the model's copy of it. Each pattern names the thing the class is
 * about (CI, a release, a deployment, a later run or pull request, the pull
 * request's own text), not words that merely sit near it: "boots",
 * "workflow" or "published file" alone are within reach.
 */
const REACH_WORDING: Record<ReachClass, RegExp[]> = {
  ci: [
    /\bCI\b/,
    /\bci\.ya?ml\b/,
    /\bcontinuous integration\b|\bGitHub Actions\b|\b(?:GitHub-hosted|hosted|self-hosted) runners?\b/i,
    /\b(?:ubuntu|macos|windows)-(?:latest|\d[\w.]*)\b/i,
    /\bevery (?:pull request|PR|push|commit)\b|\bQARE run on (?:a|the|every|each) pull request\b/i,
    /\bhardware\b|\/dev\/kvm\b|\bKVM\b|\bjailer\b/i,
    /\bin (?:the|a|its) (?:workflow|pipeline) (?:run|job)s?\b/i,
  ],
  release: [
    /\b(?:the|a|each|every|this|next|its|qare'?s?) (?:[\w-]+ )?release (?:publishes|boots|builds|pushes|tags|ships|carries|holds|runs|workflow|job)\b/i,
    /\b(?:is|are|was|be|gets?|being) (?:not )?(?:published|released)\b/i,
    /\bpublished (?:image|package|release|artifact|artefact|CLI|version)s?\b|\breleased (?:CLI|image|package|binary|binaries|build)\b/i,
    /\bpublishes a release\b|\bghcr\.io\/|\bnpm (?:package|registry|publish)\b|\bcontainer registry\b|\bas latest\b/i,
  ],
  deployment: [/\bdeploy(?:s|ed|ing|ment|ments)?\b|\bin production\b|\bproduction (?:site|environment|server|traffic|users?)\b|\bstaging\b|\blive (?:site|environment|service|server)\b/i],
  'after-merge': [
    /\bafter (?:this|it|the (?:change|pull request|PR|fix)) (?:merges|is merged|lands|ships)\b|\bafter (?:the |a )?merge\b|\bonce (?:this|it) (?:merges|is merged|lands|ships)\b/i,
    /\b(?:later|next|future|subsequent) (?:pull requests?|PRs?|releases?)\b|\b(?:pull requests?|PRs?) opened after\b/i,
    /\b\d+ of \d+ runs\b|\bevery run of a score\b|\bproving[- ]ground\b|\bthe release that ships (?:this|it)\b/i,
    /\bfor (?:\d+|one|two|three|four|several) (?:days|weeks|months)\b|\bover time\b/i,
  ],
  process: [
    /\b(?:pull request|PR)(?:'s)? (?:description|body|title|text|template)\b|\bdescription of the (?:pull request|PR)\b|\bcommit messages?\b/i,
    /\b(?:owner|maintainer|reviewer)s? (?:approves?|approved|signs? off|merges?)\b|\bapproves and merges\b|\bwithout (?:that|an?|the owner's) approval\b/i,
    /\bproject board\b|\bthe issue (?:is closed|closes|is moved)\b/i,
  ],
}

/** Whether a criterion's own words name what an out-of-reach class is about (#546). */
export function namesReachClass(reachClass: ReachClass, text: string): boolean {
  return REACH_WORDING[reachClass].some((pattern) => pattern.test(text))
}

/** The words the comment and the reports use for the group. */
export const OUT_OF_REACH = "outside a pull request's reach"

/** How a run starts the reason of a criterion planned out of reach; the planning opening every reader keeps is first. */
const OUT_OF_REACH_REASON = new RegExp(`^the planner could not plan it \\(${OUT_OF_REACH}: (${REACH_CLASSES.join('|')})\\): `)

/**
 * The reason a run records for a criterion planned out of reach. It opens as
 * every planning gap does (`the planner could not plan it`), so every reader
 * of that opening reads it the same, and names the class in code's words
 * before the planner's own: the planner's reason follows a colon, so it can
 * never start the class.
 */
export function outOfReachReason(reachClass: ReachClass, reason: string): string {
  return `the planner could not plan it (${OUT_OF_REACH}: ${reachClass}): ${reason}`
}

/** The out-of-reach class a recorded reason names, or undefined for every other reason. */
export function outOfReachClassOf(reason: string | undefined): ReachClass | undefined {
  if (typeof reason !== 'string') return undefined
  const named = OUT_OF_REACH_REASON.exec(reason)?.[1]
  return isReachClass(named) ? named : undefined
}

/** The planner's own reason, without the opening the run gave it. */
export function outOfReachDetail(reason: string): string {
  const match = OUT_OF_REACH_REASON.exec(reason)
  return match === null ? reason : reason.slice(match[0].length)
}
