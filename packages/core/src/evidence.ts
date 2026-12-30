import { renderAdvisorySection } from './advisory-comment.js'
import { describeHost, describeRequirements, type HostKind, type Requirements } from './placement.js'
import type { ModelUsage } from './metrics.js'
import type { PlanProfileSource } from './plan.js'
import { missingStubReason } from './egress.js'
import { OUT_OF_REACH, REACH_CLASSES, outOfReachClassOf, outOfReachDetail, type ReachClass } from './reach.js'
import { unverifiedReasonClass, type UnverifiedReasonClass } from './reason-class.js'
import { redactResult } from './redact.js'
import { BOUNDARY_REFUSAL } from './vm-record.js'
import type { RunBoundary } from './vm-boundary.js'
import { serviceFailed, VERIFIER_FINDING, verifierHold, type CriterionResult, type UnverifiedCriterionResult, type RunBootFailure, type RunBootService, type RunEgress, type RunResult, type RunTarget, type RunVerdict } from './result.js'

export interface CheckRunPayload {
  title: string
  summary: string
  conclusion: 'success' | 'failure' | 'neutral'
}

/**
 * Where the comment's evidence lives, which decides what it may link to.
 *
 * `relative`: the comment is read beside the evidence directory (qare judge's
 * comment.md), so relative links resolve. `artifact`: the comment is posted on
 * a pull request, where a relative path resolves to nothing; files are named,
 * and the only link is to the run's evidence artifact, when one was uploaded.
 * `screenshots` holds the evidence paths the run's screenshots were pushed to
 * the `qa-assets` branch for, keyed by evidence path and valued at the branch
 * link; those outlive the artifact. Nothing links to a file that is not there
 * to open (CONSTITUTION rule 4), so a screenshot is linked only when it was
 * actually pushed, and every other file stays named but held by the artifact.
 */
export type EvidenceLinks =
  | { kind: 'relative' }
  | { kind: 'artifact'; url?: string | undefined; screenshots?: Record<string, string> | undefined }

export interface EvidencePoster {
  /** Posts the comment, and gives back where it can be read when the poster knows. */
  postComment(body: string): Promise<string | undefined | void>
  createCheckRun(payload: CheckRunPayload): Promise<void>
}

const CHECK_RUN_CONCLUSIONS: Record<RunVerdict, CheckRunPayload['conclusion']> = {
  passed: 'success',
  failed: 'failure',
  blocked: 'neutral',
  refused: 'neutral',
  waived: 'neutral',
}

function escapeCell(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\r', ' ').replaceAll('\n', ' ')
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

function failedReason(criterion: CriterionResult): string {
  if (criterion.outcome === 'failed' && 'reason' in criterion && typeof criterion.reason === 'string')
    return criterion.reason
  return ''
}

// The judge distinguishes a missing review from a finding. A check's log
// may itself quote a model error, so reserve planning advice for a planner
// failure. Historical metrics keep their original classification.
function unverifiedCause(criterion: CriterionResult): UnverifiedReasonClass | 'thin' {
  const reason = 'reason' in criterion && typeof criterion.reason === 'string' ? criterion.reason : ''
  const hold = verifierHold(reason)
  if (hold !== undefined) return hold
  const cause = unverifiedReasonClass(reason)
  if (cause !== 'model') return cause
  if (reason.startsWith('the planner could not plan it: ')) return 'model'
  if (reason.startsWith('the check ran nothing')) return 'ran-nothing'
  if (reason.startsWith('refused: ')) return 'refused'
  return 'environment'
}

// Only fixed guidance enters Markdown here. Keep the original observation
// in its code span and never turn recorded output into a suggested command.
function nextStep(criterion: UnverifiedCriterionResult): string {
  const reason = criterion.reason
  switch (unverifiedCause(criterion)) {
    case 'thin': return 'Add an assertion that shows the missing observation and save its output.'
    case 'verifier': return 'Check the judge log and retry verification on the saved evidence.'
    case 'model': return 'Check model availability and the planning log, then rerun planning.'
    case 'ran-nothing': return 'Check the test filter and prerequisites. Confirm the intended test runs.'
    case 'planning':
      if (reason.startsWith("the planner could not plan it: its only check is another criterion's"))
        return 'Give this criterion a distinct assertion or test selector.'
      if (reason.startsWith('the planner could not plan it: planning failed (PlanStepError: the planning run did not complete'))
        return 'Check the planning log for the stop reason and retry with a smaller batch.'
      return 'Identify a runnable check and declare it in the QA profile.'
    case 'out-of-reach': return 'Track this in the issue and verify it at the named stage.'
    case 'quarantined': return 'Stabilize the flaky check and review its quarantine before rerunning.'
    case 'waived': return 'Record human confirmation before relying on this waiver.'
    case 'refused': return 'Review the declared boundary and supply the missing test dependency safely.'
    case 'unrecorded': return 'Look for the original run log or collect fresh evidence.'
    case 'environment':
      if (reason.startsWith('compose build exited')) return 'Inspect the build log and fix the first failing image step.'
      if (reason.startsWith('check timed out')) return 'Find the last completed step in the check log and reproduce the stall.'
      return 'Inspect the run log and restore the missing prerequisite before rerunning.'
  }
}

function outcomeReason(criterion: CriterionResult): string {
  if (criterion.outcome === 'unverified') {
    const cause = unverifiedCause(criterion)
    if (cause === 'waived') return `waived (human): ${criterion.reason}`
    if (cause === 'quarantined') return `quarantined (flake): ${criterion.reason}`
    if (cause === 'verifier') return `not independently checked: ${criterion.reason}`
    if (cause === 'thin') return `thin evidence: ${criterion.reason.slice(VERIFIER_FINDING.length)}`
    // The class is in the outcome cell (#546); the reason is the planner's own.
    if (cause === 'out-of-reach') return outOfReachDetail(criterion.reason)
    // The reason already says it in plain words (#472).
    if (cause === 'unrecorded') return 'reason not recorded'
    if (cause !== 'environment') return criterion.reason
    return `could not verify (environment): ${criterion.reason}`
  }
  return failedReason(criterion)
}

const REGRESSION = 'regression: proven at the base, failed at the head'

/**
 * What the base side says about a criterion (#147), in the words the table
 * shows. A regression is named as one; a failure that failed at the base too
 * is named as behaviour that does not work yet; a criterion the base side
 * left out is not compared, with its reason. When the whole base side did
 * not run the comment says so once, above the table, and the rows stay quiet.
 */
function comparisonNote(criterion: CriterionResult, baseRan: boolean): string {
  if (criterion.regression === true)
    return criterion.outcome === 'failed' ? REGRESSION : `${REGRESSION}, which a waiver does not cover`
  if (criterion.regression === false) return 'not a regression: it failed at the base too, so this is behaviour that does not work yet'
  if (baseRan && criterion.base?.outcome === 'not-compared') return `not compared with the base: ${criterion.base.reason ?? 'no reason was recorded'}`
  return ''
}

function reasonCell(criterion: CriterionResult, baseRan: boolean): string {
  return [outcomeReason(criterion), comparisonNote(criterion, baseRan)].filter((part) => part !== '').join('; ')
}

/** A regression rests on two pieces of evidence: what the base saved for it is listed beside the head's. */
function regressionBaseEvidence(criterion: CriterionResult): string[] {
  return criterion.regression === true ? (criterion.base?.evidence ?? []).filter((path) => path !== '') : []
}

function detailLinks(criteria: CriterionResult[]): string[] {
  const lines: string[] = []
  for (const criterion of criteria) {
    const links = (criterion.evidence ?? [])
      .filter(path => path !== '')
      // angle brackets keep destinations intact for paths with spaces or parens
      .map(path => `[${escapeLinkText(basename(path))}](<${path}>)`)
    if (links.length > 0) lines.push(`- ${escapeLinkText(criterion.id)}: ${links.join(', ')}`)
    const atBase = regressionBaseEvidence(criterion).map(path => `[${escapeLinkText(basename(path))}](<${path}>)`)
    if (atBase.length > 0) lines.push(`- ${escapeLinkText(criterion.id)} at the base: ${atBase.join(', ')}`)
  }
  return lines
}

/** A link only for a screenshot that was uploaded, with its filename kept as text. */
export function uploadedScreenshotLink(path: string, url: string): string {
  const destination = url.replace(/[<>\s\\]/g, (character) => encodeURIComponent(character))
  return `[${codeSpan(basename(path))}](<${destination}>)`
}

// Text shown on a pull request goes in a code span, where nothing renders: a
// link, raw HTML, a bare URL or an @mention in a reason or a path stays text.
// The fence is longer than any backtick run inside, so the text is shown
// exactly (a path can still be found in the artifact) and cannot end the span.
export function codeSpan(text: string): string {
  if (text === '') return ''
  const flat = text.replaceAll('\r', ' ').replaceAll('\n', ' ')
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map(run => run.length))
  const fence = '`'.repeat(longest + 1)
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${flat}${pad}${fence}`
}

function deploymentNote(target: RunTarget): string {
  const details = []
  if (!target.revisionChecked) details.push('The revision was not checked.')
  if (target.revision !== undefined) details.push(`Reported revision ${codeSpan(target.revision)}.`)
  if (target.expectedRevision !== undefined) details.push(`Expected revision ${codeSpan(target.expectedRevision)}.`)
  if (target.dataset !== undefined) details.push(`Reported dataset ${codeSpan(target.dataset)}.`)
  if (target.expectedDataset !== undefined) details.push(`Expected dataset ${codeSpan(target.expectedDataset)}.`)
  return details.join(' ')
}

/** An artefact as a comment names it (#75): its path, and the start of the hash of the file that was installed. */
function artefactSpan(artefact: { path: string; source: 'prebuilt' | 'built'; sha256?: string }): string {
  const hash = artefact.sha256 === undefined ? '' : `, sha256 ${codeSpan(artefact.sha256.slice(0, 12))}`
  return `${codeSpan(artefact.path)} (${artefact.source === 'built' ? 'built by this run' : 'prebuilt'}${hash})`
}

/**
 * What became of an install once its checks were done (#75): removed, or,
 * when the teardown failed, why it is still there. The reason is run text,
 * so on a pull request it is a code span.
 */
function removalNote(artefact: { leftover?: string }, posted: boolean, log: string): string {
  if (artefact.leftover === undefined) return ' and removed afterwards.'
  return `. It was not removed afterwards (${posted ? codeSpan(artefact.leftover) : artefact.leftover}): ${codeSpan(log)} says what is left.`
}

/**
 * Whether the head's provisioning blocked the run (#75): every criterion is
 * unverified and points at the provisioning log, which is what a run writes
 * when a build never got as far as a check.
 */
function provisioningStopped(result: RunResult): boolean {
  return (
    result.criteria.length > 0 &&
    result.criteria.every((criterion) => criterion.outcome === 'unverified' && (criterion.evidence ?? []).some((path) => /(^|\/)provision\.log$/.test(path)))
  )
}

// In a table a pipe ends the cell even inside a code span unless escaped.
export function cellSpan(text: string): string {
  return text === '' ? '' : codeSpan(text).replaceAll('|', '\\|')
}

function artifactLine(url: string | undefined): string {
  if (url === undefined) return "The run's evidence was not uploaded, so these files are named but not linked."
  return `The run's evidence is in its [evidence artifact](<${url}>), for as long as GitHub keeps it.`
}

function escapeLinkText(text: string): string {
  return text.replace(/[\[\]]/g, ' ')
}

/**
 * What a profile required of the host, in a sentence (#76). Whether the host
 * offers hardware virtualisation is said beside the requirement for it,
 * because nothing else in the comment names that fact.
 */
function requirementLines(requirements: Requirements, subject: string, host: HostKind | undefined): string[] {
  const named = describeRequirements(requirements)
  if (named.length === 0) return []
  const list = named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`
  const offers =
    requirements.virtualisation === true && host !== undefined ? `; this host offers ${host.virtualisation ? '' : 'no '}hardware virtualisation` : ''
  return [`${subject} requires ${list}${offers}.`]
}

/**
 * A profile name is repository content, so it is escaped before it becomes a
 * heading: a name that carries Markdown or HTML cannot reshape the comment or
 * inject markup into it (#55).
 */
function escapeHeading(text: string): string {
  return (
    text
      // A line break in the name ends the heading early and injects Markdown
      // below it, so it flattens to a space first.
      .replaceAll('\r', ' ')
      .replaceAll('\n', ' ')
      .replaceAll('\\', '\\\\')
      .replaceAll('`', '\\`')
      .replaceAll('|', '\\|')
      .replaceAll('<', '\\<')
      .replaceAll('>', '\\>')
      .replaceAll('[', '\\[')
      .replaceAll(']', '\\]')
      .replaceAll('*', '\\*')
      .replaceAll('_', '\\_')
      .replaceAll('~', '\\~')
  )
}

/** The most of a criterion's text a row shows (#373): one line, so the table stays readable. */
const CRITERION_TEXT_LIMIT = 100

/** A criterion's text on one line, cut at the limit with an ellipsis. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= CRITERION_TEXT_LIMIT ? flat : `${flat.slice(0, CRITERION_TEXT_LIMIT - 1).trimEnd()}…`
}

/** The criterion cell (#373): the id, and beside it the criterion's words when the result carries them. */
function criterionCell(criterion: CriterionResult, cell: (text: string) => string): string {
  const text = criterion.text === undefined ? '' : oneLine(criterion.text)
  return text === '' ? cell(criterion.id) : `${cell(criterion.id)}: ${cell(text)}`
}

/** The criterion cell where the report is published (#472): its words first, its id beside them. */
export function postedCriterionCell(criterion: { id: string; text?: string | undefined }): string {
  const text = criterion.text === undefined ? '' : oneLine(criterion.text)
  return text === '' ? cellSpan(criterion.id) : `${cellSpan(text)} (${cellSpan(criterion.id)})`
}

/** The directory every path sits in, with its trailing slash; empty when they share none. */
function commonDirectory(paths: readonly string[]): string {
  const split = paths.map((path) => path.split('/').slice(0, -1))
  const first = split[0] ?? []
  let length = 0
  while (length < first.length && split.every((parts) => parts[length] === first[length])) length += 1
  return length === 0 ? '' : `${first.slice(0, length).join('/')}/`
}

function fileCount(count: number): string {
  return `${count} file${count === 1 ? '' : 's'}`
}

/**
 * A criterion's evidence in one cell (#472): one link, to the run's evidence
 * artifact, naming how many files it holds for the criterion and where in it
 * they are, and beside it a screenshot pushed to qa-assets, which outlives
 * the artifact. Nothing else is linked (rule 4): without an uploaded artifact
 * the files are counted and named, never linked.
 */
function evidenceCell(criterion: CriterionResult, links: Extract<EvidenceLinks, { kind: 'artifact' }>): string {
  const files = (criterion.evidence ?? []).filter((path) => path !== '')
  const atBase = regressionBaseEvidence(criterion)
  if (files.length === 0 && atBase.length === 0) return ''
  const parts: string[] = []
  if (files.length > 0) {
    const directory = commonDirectory(files)
    const where = directory === '' ? '' : ` in ${cellSpan(directory)}`
    parts.push(links.url === undefined ? `${fileCount(files.length)}${where}` : `[${fileCount(files.length)}](<${links.url}>)${where}`)
    const pushed = files.filter((path) => links.screenshots?.[path] !== undefined)
    const first = pushed[0]
    if (first !== undefined) {
      parts.push(uploadedScreenshotLink(first, links.screenshots![first]!).replaceAll('|', '\\|'))
      if (pushed.length > 1) parts.push(`and ${pushed.length - 1} more screenshot${pushed.length === 2 ? '' : 's'}`)
    }
  }
  if (atBase.length > 0) parts.push(`${fileCount(atBase.length)} at the base in ${cellSpan(commonDirectory(atBase) || 'base/')}`)
  return parts.join(', ')
}

/** The class of a criterion outside a pull request's reach (#546), which is only ever unverified. */
function reachClassOf(criterion: CriterionResult): ReachClass | undefined {
  return criterion.outcome === 'unverified' && 'reason' in criterion ? outOfReachClassOf(criterion.reason) : undefined
}

function outcomeCell(criterion: CriterionResult): string {
  const reachClass = reachClassOf(criterion)
  if (reachClass !== undefined) return `unverified, ${OUT_OF_REACH} (${reachClass})`
  return `${criterion.outcome}${criterion.regression === true ? ' (regression)' : ''}${criterion.cached === true ? ' (cached)' : ''}`
}

/**
 * The criteria in the order a table lists them (#546): those a pull request
 * run can reach as the run gave them, then those outside its reach, together.
 */
function inReachOrder<T extends CriterionResult>(criteria: readonly T[]): T[] {
  return [...criteria.filter((criterion) => reachClassOf(criterion) === undefined), ...criteria.filter((criterion) => reachClassOf(criterion) !== undefined)]
}

/** How many criteria are outside a pull request's reach, said after the counts when any are (#546). */
function outOfReachCounted(result: RunResult): string {
  const outside = result.criteria.filter((criterion) => reachClassOf(criterion) !== undefined).length
  return outside === 0 ? '' : `, ${outside} of them ${OUT_OF_REACH}`
}

const POSTED_TABLE_HEADER = ['| criterion | outcome | reason | evidence |', '| --- | --- | --- | --- |']

/** One row per criterion of the published table (#472); every piece of run or issue text is a code span. */
function postedRows(criteria: readonly CriterionResult[], links: Extract<EvidenceLinks, { kind: 'artifact' }>, baseRan: boolean): string[] {
  return inReachOrder(criteria).map((criterion) => {
    const reason = cellSpan(reasonCell(criterion, baseRan))
    const guidance = criterion.outcome === 'unverified' ? `<br>**Next** ${nextStep(criterion)}` : ''
    return `| ${postedCriterionCell(criterion)} | ${outcomeCell(criterion)} | ${reason}${guidance} | ${evidenceCell(criterion, links)} |`
  })
}

/**
 * The criterion table where the report is published (#472): the pull request
 * comment, the "QARE verdict" check run, and the job summaries of the run. It
 * is rendered here and nowhere else, so all of them read the same.
 */
export function renderCriterionTable(result: RunResult, links: Extract<EvidenceLinks, { kind: 'artifact' }>): string[] {
  return [...POSTED_TABLE_HEADER, ...postedRows(result.criteria, links, result.base?.status === 'executed')]
}

function commentLine(url: string | undefined): string[] {
  return url === undefined ? [] : [`The full report, with how and where the run executed, is [the pull request comment](<${url}>).`]
}

export interface ReportOptions {
  /** The heading's words before the verdict. */
  title?: string
  /** The pull request comment the report was posted as, when it was. */
  commentUrl?: string | undefined
}

/**
 * The report a reader finds on the run page (#472): the verdict, the counts,
 * and the criterion table, redacted with the built-in rules because it is
 * published. The comment holds the rest.
 */
export function renderReport(result: RunResult, links: Extract<EvidenceLinks, { kind: 'artifact' }>, opts: ReportOptions = {}): string {
  const redacted = redactResult(result)
  const counts = outcomeCounts(redacted)
  return [
    `## ${opts.title ?? 'QARE verdict'}: ${redacted.verdict}`,
    '',
    `Criteria: ${counts.proven} proven, ${counts.failed} failed, ${counts.unverified} unverified${outOfReachCounted(redacted)}.`,
    '',
    // A run that recorded no criterion has no rows, so no table either.
    ...(redacted.criteria.length === 0 ? [] : [...renderCriterionTable(redacted, links), '']),
    ...commentLine(opts.commentUrl),
    artifactLine(links.url),
  ].join('\n')
}

/**
 * A workflow command's message, escaped as the Actions runner reads it: `%`
 * first, so an escape already in the text is never decoded, then CR and LF,
 * so the command stays on one line.
 */
export function escapeWorkflowData(text: string): string {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

/** A workflow command's property value: its message's escapes, and `:` and `,`, which end a property. */
export function escapeWorkflowProperty(text: string): string {
  return escapeWorkflowData(text).replaceAll(':', '%3A').replaceAll(',', '%2C')
}

/**
 * The warning annotation a blocked run carries on the run page (#476). A run
 * cannot end neutral, and a blocked verdict disproved nothing, so the run
 * stays green and this line is how the run page says it verified less than
 * it was asked to. It carries the verdict, the counts and the comment's URL
 * and nothing else: criterion text and reasons come from the issue and the
 * run, so none of them reaches a workflow command. Any other verdict has none.
 */
export function renderBlockedAnnotation(result: RunResult, commentUrl: string | undefined): string | undefined {
  if (result.verdict !== 'blocked') return undefined
  const counts = outcomeCounts(result)
  // Only what is an https URL with no space in it is linked.
  const url = commentUrl !== undefined && /^https:\/\/\S+$/.test(commentUrl) ? commentUrl : undefined
  const where =
    url === undefined
      ? "The pull request comment was not posted; the report is in this job's summary."
      : `The report is the pull request comment: ${url}`
  const message = `QARE verdict: blocked, ${counts.proven} proven, ${counts.failed} failed, ${counts.unverified} unverified. ${where}`
  return `::warning title=${escapeWorkflowProperty('QARE verdict')}::${escapeWorkflowData(message)}`
}

/** How a run's criteria came out, counted (#373); the check run states the same counts. */
function outcomeCounts(result: RunResult): Record<CriterionResult['outcome'], number> {
  const counts = { proven: 0, failed: 0, unverified: 0 }
  for (const criterion of result.criteria) counts[criterion.outcome] += 1
  return counts
}

function usagePhrase(usage: ModelUsage | undefined): string {
  if (usage === undefined) return 'not recorded'
  return `${usage.inputTokens.toLocaleString('en-US')} input and ${usage.outputTokens.toLocaleString('en-US')} output`
}

/**
 * The summary under the heading (#373): how many criteria were proven,
 * failed and left unverified, and what the plan and judge models spent. A
 * spend nobody recorded is said to be not recorded, never zero.
 */
function summaryLines(result: RunResult): string[] {
  const counts = outcomeCounts(result)
  return [
    `Criteria: ${counts.proven} proven, ${counts.failed} failed, ${counts.unverified} unverified${outOfReachCounted(result)}.`,
    '',
    `Model tokens: plan ${usagePhrase(result.planUsage)}; judge ${usagePhrase(result.judgeUsage)}.`,
    '',
    ...(result.planProfile === undefined ? [] : [PLANNING_PROFILE[result.planProfile], '']),
    ...(result.planExploreSkipped === true ? [EXPLORE_SKIPPED, ''] : []),
  ]
}

/**
 * Which profile the planner read (#431). The pull request that onboards a
 * repository adds the profile, so its base has none and the plan job reads
 * the pull request's own, as data; a plan made with no profile at all is
 * the reason a run checks less than its profile declares.
 */
/**
 * Why exploration did not run (#413): the profile asks for it, and the base
 * revision has no profile to boot an app from, or to name a target by (#464).
 */
const EXPLORE_SKIPPED =
  'Exploration: the profile asks the planner to explore, but the base revision has no profile, so nothing was explored and flows were planned from the diff. It starts with the first pull request after the profile lands on the base.'

const PLANNING_PROFILE: Record<PlanProfileSource, string> = {
  checkout: "Planning profile: the base revision's.",
  'pull-request': "Planning profile: this pull request's, read as data because the base revision has none. Nothing in it ran while planning.",
  none: 'Planning profile: none could be read, so the planner saw no declared suites, commands, app address or QA.md.',
}

export function renderComment(input: RunResult, links: EvidenceLinks = { kind: 'relative' }): string {
  const posted = links.kind === 'artifact'
  // Apply the same baseline as the check run even when a caller renders
  // the public comment directly, outside the action's redaction step.
  const result = posted ? redactResult(input) : input
  const cell = posted ? cellSpan : escapeCell
  const text = posted ? codeSpan : (value: string): string => value
  const baseRan = result.base?.status === 'executed'
  const table = (criteria: CriterionResult[]): string[] => links.kind === 'artifact' ? [...POSTED_TABLE_HEADER, ...postedRows(criteria, links, baseRan)] : [
    '| criterion | outcome | reason |',
    '| --- | --- | --- |',
    ...inReachOrder(criteria).map(
      criterion =>
        `| ${criterionCell(criterion, cell)} | ${outcomeCell(criterion)} | ${cell(reasonCell(criterion, baseRan))} |`,
    ),
  ]
  // Two sides (#147): say which base the head was compared with, or that it
  // was not, so nobody reads a plain failure as one that was compared. The
  // reason quotes what stopped the base, so on a pull request it is a code
  // span like every other piece of run text.
  const baseLines =
    result.base === undefined
      ? []
      : result.base.status === 'executed'
        ? [`The plan ran on both sides: at the base ${codeSpan(result.base.ref)} and at the head. A criterion that passed at the base and fails at the head is a regression.`, '']
        : [
            `The base ${codeSpan(result.base.ref)} was not checked (${posted ? codeSpan(result.base.reason ?? '') : (result.base.reason ?? '')}), so nothing was compared with it and no regression was looked for.`,
            '',
          ]
  const job = result.job === undefined ? '' : ` (job ${posted ? codeSpan(result.job.id) : result.job.id})`
  const imageLines = (image: NonNullable<typeof result.environment>['image']): string[] =>
    image === undefined
      ? []
      : [
          `Produced by image ${codeSpan(image.ref)} at digest ${codeSpan(image.digest)}${image.flavour === undefined ? '' : ` (flavour ${text(image.flavour)})`}.`,
          ...(image.drivers === undefined
            ? []
            : [`Drivers it ships: ${Object.entries(image.drivers).map(([name, version]) => `${text(name)} ${text(version)}`).join(', ')}.`]),
        ]
  // The host kind that produced the result (#76), when the run recorded it:
  // a verdict from a hosted Linux runner and one from somebody's own macOS
  // machine are not the same claim, and a reader is told which this is.
  const host = result.environment?.host
  const where =
    host === undefined
      ? result.environment?.execution === 'native'
        ? 'natively on a host'
        : 'in a container'
      : `${result.environment?.execution === 'native' ? 'natively' : 'in a container'} on ${describeHost(host)}${host.runner === undefined ? '' : ','}`
  const environment = result.environment === undefined
    ? []
    : [
        `Executed ${where} with qare ${text(result.environment.versions.qare)}, node ${text(result.environment.versions.node)}, nare contract ${result.environment.versions.nareContract}.`,
        ...(host?.ephemeralRunners === true ? ["The caller declared ephemeral-runners: 'true': each job gets a fresh machine and docker daemon destroyed afterwards, with no volume or cache shared between jobs. qare has not verified that declaration."] : []),
        ...(result.environment.image === undefined ? [] : imageLines(result.environment.image)),
        // What the profile required of that host (#76), met or not.
        ...(result.requirements === undefined ? [] : requirementLines(result.requirements, 'The profile', host)),
        '',
      ]
  const lines = [
    `## QARE run: ${result.verdict}${job}`,
    '',
    ...summaryLines(result),
    ...(result.companions ?? []).map((pin) => {
      const name = pin.profile ? `${pin.profile}/${pin.service}` : pin.service
      const source = pin.pullRequest ? `${pin.repository}#${pin.pullRequest}` : pin.repository
      return `Selected ${pin.side} companion ${codeSpan(name)} from ${codeSpan(source)} at ${codeSpan(pin.revision)}, image ${codeSpan(pin.image)} with digest ${codeSpan(pin.digest)}.`
    }),
    // One side only: say so, so nobody reads the table as base against head.
    // The URL stays a code span; a comment links only to uploaded files.
    ...(result.target === undefined
      ? []
      : [
          ...(result.target.name === undefined ? [] : [
            `Selected target ${codeSpan(result.target.name)}. Its hosts are ${result.target.hosts!.map((host) => codeSpan(host)).join(', ')}.`,
          ]),
          `The target was ${codeSpan(result.target.url)}. ${deploymentNote(result.target)} Nothing ran at a base revision, so there is no base comparison and no regression was looked for. The target is not a stack this run booted, so its own egress was not contained by the run.`,
          '',
        ]),
    // A build the run launched has one side too (#72): the driver and the
    // executable are named, so a reader knows what the checks drove.
    // A build the run provisioned (#75) names the artefact it installed for
    // each side: which file the checks drove is a fact a reader can check,
    // and which revision a prebuilt file was built from is not qare's to say.
    ...(result.client === undefined
      ? []
      : result.client.artefact === undefined
        ? [`Checked against the ${text(result.client.driver)} build ${codeSpan(result.client.executable)}, launched by the run. Nothing ran at a base revision, so there is no base comparison and no regression was looked for.${clientEgressNote(result.client.egress)}`, '']
        : provisioningStopped(result)
          ? [
              // Nothing was installed, so nothing was checked against it.
              `The ${text(result.client.driver)} build ${codeSpan(result.client.executable)} was to be installed from ${artefactSpan(result.client.artefact)}, and provisioning stopped before any check ran: the log is listed with each criterion.`,
              '',
            ]
          : [
            `Checked against the ${text(result.client.driver)} build ${codeSpan(result.client.executable)}, installed by the run from ${artefactSpan(result.client.artefact)}${removalNote(result.client.artefact, posted, result.base === undefined ? 'provision.log' : 'head/provision.log')}${
              result.base === undefined ? ' Nothing ran at a base revision, so there is no base comparison and no regression was looked for.' : ''
            }${
              result.client.base === undefined
                ? ''
                : ` The base side is the build installed from ${artefactSpan(result.client.base)}: the pipeline that produced that file vouches for the revision it was built from${
                    result.client.base.leftover === undefined ? '.' : removalNote(result.client.base, posted, 'base/provision.log')
                  }`
            }${clientEgressNote(result.client.egress)}`,
            '',
          ]),
    ...baseLines,
    // A stack that did not come up (#407): the service that failed, its exit
    // code and the last lines of its log, at the head and at the base.
    ...bootLines(result.boot, result.base === undefined ? 'The booted stack' : 'At the head, the booted stack', result.base === undefined ? '' : 'head/'),
    ...bootLines(result.base?.boot, 'At the base, the booted stack', 'base/'),
    // What the booted stack reached for (#382): contained or not, and every
    // name no stub declares, at the head and at the base, each side named as
    // the boot lines name it (#487). A name looked up by a stack that did not
    // come up refused no run (#407), even when the base's lookups refused it.
    ...(result.profiles === undefined
      ? egressLines(result.egress, result.base === undefined ? 'The booted stack' : 'At the head, the booted stack', result.verdict === 'refused' && result.boot === undefined)
      : []),
    ...egressLines(result.base?.egress, 'At the base, the booted stack', result.base?.status === 'executed'),
    // The VM boundary (#314): that the run was inside it, and every
    // destination it tried that the allow list does not name.
    ...boundaryLines(result.environment?.boundary),
    // Where the run executed and what it ran with (issue #91): a host run and
    // an image run are readable side by side.
    ...environment,
    ...(result.environment?.runnerSafety === undefined ? [] : [
      '### Self-hosted runner checklist',
      '',
      'These observations do not prove external isolation and do not change criterion verdicts. See the self-hosted runner checklist in docs/pipeline.md.',
      '',
      '| Checklist item | Observation | Detail |',
      '| --- | --- | --- |',
      ...result.environment.runnerSafety.map(finding => `| ${finding.checklist} | ${finding.status} | ${cell(finding.detail)} |`),
      '',
    ]),
    // Several apps in one run (#55): one section per app, each with the
    // verdict it earned, because one app failing says nothing about another.
    ...(result.profiles === undefined
      ? table(result.criteria)
      : [
          `This run checked ${result.profiles.length} apps, each under a profile of its own; each verdict is that app's alone.`,
          '',
          ...result.profiles.flatMap(summary => [
            `### ${posted ? codeSpan(summary.name) : escapeHeading(summary.name)} — verdict ${summary.verdict}`,
            '',
            // What this app's own profile required of the host (#76).
            ...(summary.requirements === undefined ? [] : requirementLines(summary.requirements, codeSpan(summary.name), host).flatMap((line) => [line, ''])),
            ...egressLines(summary.egress, `The stack of ${codeSpan(summary.name)}`),
            ...table(result.criteria.filter(criterion => summary.criteria.includes(criterion.id))),
            '',
          ]),
        ]),
  ]
  // The repairs the run recorded (#83), named in the comment of the run they
  // happened in: what the reference was, what it became (or why a repair was
  // refused to review), and the identity comparison that decided it.
  const repairs = result.criteria.flatMap((criterion) =>
    (criterion.repairs ?? []).map((repair) => ({ criterion: criterion.id, ...repair })),
  )
  if (repairs.length > 0) {
    lines.push(
      '',
      '## Locator repairs',
      '',
      'Locator repairs: an element reference that went stale was re-pointed only when the identity rule held (same role, same accessible name, same landmark ancestry), and an assertion was never repaired.',
      '',
      '| criterion | check | action | reference | repaired | identity | status |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      ...repairs.map((repair) =>
        `| ${cell(repair.criterion)} | ${cell(repair.check)} | ${repair.action} | ${cell(repair.reference)} | ${cell(repair.repaired ?? repair.refusedReason ?? '')} | ${cell(repair.identity)} | ${repair.status} |`,
      ),
    )
  }
  // What the accessibility audits found (#149), by criterion. A violation
  // the base already had does not fail anything, so the verdict table says
  // nothing about it: this is where old debt is reported. The counts are the
  // harness's own; each violation is named in the criterion's a11y.json.
  const audited = result.criteria.filter((criterion) => criterion.a11y !== undefined && Object.values(criterion.a11y).some((count) => count > 0))
  if (audited.length > 0) {
    lines.push(
      '',
      '## Accessibility',
      '',
      'Accessibility violations the audits found, counted by criterion. Only violations new at the head fail a criterion. Existing ones were already there at the base, accepted ones are carried by the profile with a reason, reported ones sit below the impacts that fail, ones not compared had no base audit to be held against, and advisory ones were found by an audit the planner added where the base had no profile to compare with, so they decide nothing. Each is named, with its rule and element, in the `a11y.json` of the criterion.',
      '',
      '| criterion | new | existing | accepted | reported | not compared | advisory |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      ...audited.map((criterion) => {
        const counts = criterion.a11y!
        return `| ${cell(criterion.id)} | ${counts.new} | ${counts.existing} | ${counts.accepted} | ${counts.reported} | ${counts.uncompared} | ${counts.advisory ?? 0} |`
      }),
    )
    // Why advisory violations decided nothing (#419), by criterion.
    const advised = audited.filter((criterion) => criterion.a11yAdvisory !== undefined)
    if (advised.length > 0) lines.push('', ...advised.map((criterion) => `- ${cell(criterion.id)}, advisory: ${cell(criterion.a11yAdvisory!)}`))
  }
  // The message that proved a criterion (#65), as the harness read it. Every
  // cell is the app's own text, so on a pull request it is a code span: a
  // link in it is named, never written as one, because a comment links only
  // to files that were uploaded.
  const messages = result.criteria.flatMap((criterion) => (criterion.mail ?? []).map((message) => ({ criterion: criterion.id, ...message })))
  if (messages.length > 0) {
    lines.push(
      '',
      '## Mail',
      '',
      'The message each mail check read, as the harness read it from the mail source: the sender, the subject, an excerpt and the links in it. Addresses and one-time codes are redacted, and the links are what the harness extracted, not what a model claimed.',
      '',
      // How a message was delivered sits beside it (#218), in a column only a
      // run that asserted it carries: the receiving provider's results and
      // the placement, as the harness read them.
      ...(messages.some((message) => message.delivery !== undefined)
        ? [
            '| criterion | check | sender | subject | excerpt | links | delivery |',
            '| --- | --- | --- | --- | --- | --- | --- |',
            ...messages.map(
              (message) =>
                `| ${cell(message.criterion)} | ${cell(message.check)} | ${cell(message.from)} | ${cell(message.subject)} | ${cell(message.excerpt)} | ${message.links.map((link) => cell(link)).join(' ')} | ${message.delivery === undefined ? '' : cell(message.delivery)} |`,
            ),
          ]
        : [
            '| criterion | check | sender | subject | excerpt | links |',
            '| --- | --- | --- | --- | --- | --- |',
            ...messages.map(
              (message) =>
                `| ${cell(message.criterion)} | ${cell(message.check)} | ${cell(message.from)} | ${cell(message.subject)} | ${cell(message.excerpt)} | ${message.links.map((link) => cell(link)).join(' ')} |`,
            ),
          ]),
    )
  }
  // What the UX reviewer reported (#150): advisory, in a section that says so.
  if (result.advisory !== undefined) lines.push(...renderAdvisorySection(result.advisory, links))
  if (links.kind === 'relative') {
    const details = detailLinks(result.criteria)
    if (details.length > 0) lines.push('', 'Details:', '', ...details)
  } else {
    // Each row links its evidence once (#472). The artifact holds
    // result.json and the logs even when no criterion lists a file, so it is
    // linked whenever it was uploaded.
    const anyEvidence = result.criteria.some((criterion) => (criterion.evidence ?? []).some((path) => path !== ''))
    if (anyEvidence || links.url !== undefined) lines.push('', artifactLine(links.url))
  }
  const unverified = result.criteria.filter(criterion => criterion.outcome === 'unverified')
  const causes = new Set(unverified.map(unverifiedCause))
  if (causes.has('quarantined'))
    lines.push(
      '',
      'Quarantined checks failed and passed across the attempts this run gave them, so they decided nothing: their criteria are unverified, and the checks are skipped, with the reason and date they were quarantined, until someone removes them from the quarantine.',
    )
  if (causes.has('waived'))
    lines.push(
      '',
      'Waived criteria are recorded as waived (human) — a waiver is not a pass and needs out-of-band confirmation.',
    )
  if (causes.has('verifier'))
    lines.push(
      '',
      'Criteria not independently checked passed their checks, but the verifier could not review them, so they do not count as proven.',
    )
  if (causes.has('thin'))
    lines.push(
      '',
      'Criteria with thin evidence passed their checks, but the verifier found the evidence did not show the criterion was met: that is a gap in the check, not an environment failure.',
    )
  if (causes.has('out-of-reach')) {
    const byClass = REACH_CLASSES.map((reachClass) => [reachClass, unverified.filter((criterion) => reachClassOf(criterion) === reachClass).length] as const)
    const named = byClass.filter(([, count]) => count > 0).map(([reachClass, count]) => `${reachClass} ${count}`).join(', ')
    lines.push(
      '',
      `Criteria ${OUT_OF_REACH} (${named}) can be shown only by real CI, a release, a deployment, something after the merge or the pull request process, so no check this run makes can show them. They stay unverified and are never proven here: keep them in the issue's done-when list.`,
    )
  }
  if (causes.has('planning'))
    lines.push(
      '',
      'Criteria the planner could not plan, or whose planned check could not run here, are a gap in what this run could check, not a code defect.',
    )
  if (causes.has('ran-nothing'))
    lines.push(
      '',
      'Criteria whose check ran nothing say why in their reason: the check found nothing to run here, so nothing was disproven, and that is not a code defect.',
    )
  if (causes.has('environment'))
    lines.push('', 'Unverified criteria could not verify (environment) — that is not a code defect.')
  return lines.join('\n')
}

/**
 * How a check run reports a blocked verdict (#380). A blocked run disproved
 * nothing but verified less than it was asked to, so it is neutral by
 * default; a caller that wants a run that verified nothing to stop a merge
 * opts in to `failure`. No other verdict's conclusion moves.
 */
export type BlockedConclusion = 'neutral' | 'failure'

export interface CheckRunOptions {
  blocked?: BlockedConclusion
  /** Where the evidence the table links to lives; no link without an uploaded artifact. */
  links?: Extract<EvidenceLinks, { kind: 'artifact' }>
  /** The pull request comment that holds the whole report, when it was posted. */
  commentUrl?: string | undefined
}

/**
 * The most a check run's summary may hold. GitHub refuses one longer than
 * 65535 characters; a JavaScript length counts UTF-16 units, never fewer than
 * characters, so a summary within it is within GitHub's.
 */
export const CHECK_RUN_SUMMARY_LIMIT = 65535

export function renderCheckRun(result: RunResult, opts: CheckRunOptions = {}): CheckRunPayload {
  // The table quotes criteria and reasons, and a check run is published.
  const redacted = redactResult(result)
  const counts = outcomeCounts(redacted)
  const gated = redacted.verdict === 'blocked' && opts.blocked === 'failure'
  // Regressions are named apart from the failures they are among (#147).
  const regressions = redacted.criteria.filter((criterion) => criterion.regression === true).length
  const regressed = regressions === 0 ? '' : `; ${regressions} regression${regressions === 1 ? '' : 's'} against the base`
  const verdictLine = `verdict ${redacted.verdict}: ${counts.proven} proven, ${counts.failed} failed, ${counts.unverified} unverified${outOfReachCounted(redacted)}${regressed}${gated ? '; blocked is reported as failing by the caller' : ''}`
  return {
    title: 'QARE',
    summary: checkRunSummary(verdictLine, redacted, opts.links ?? { kind: 'artifact' }, opts.commentUrl),
    conclusion: gated ? 'failure' : CHECK_RUN_CONCLUSIONS[redacted.verdict],
  }
}

/**
 * The verdict line and the report's table (#472), cut by whole rows when it
 * would pass the limit, with a note that says so and links to the comment.
 */
function checkRunSummary(verdictLine: string, result: RunResult, links: Extract<EvidenceLinks, { kind: 'artifact' }>, commentUrl: string | undefined): string {
  if (result.criteria.length === 0) return verdictLine
  const rows = postedRows(result.criteria, links, result.base?.status === 'executed')
  const tail = ['', ...commentLine(commentUrl), artifactLine(links.url)]
  const compose = (shown: string[], note: string[]): string => [verdictLine, '', ...POSTED_TABLE_HEADER, ...shown, ...note, ...tail].join('\n')
  const whole = compose(rows, [])
  if (whole.length <= CHECK_RUN_SUMMARY_LIMIT) return whole
  const where = commentUrl === undefined ? 'the pull request comment' : `[the pull request comment](<${commentUrl}>)`
  const note = (shown: number): string[] => ['', `The table is cut at ${shown} of ${rows.length} criteria to fit a check run; every criterion is in ${where}.`]
  let shown = rows.length
  let summary = whole
  while (shown > 0 && summary.length > CHECK_RUN_SUMMARY_LIMIT) {
    // Drop roughly the excess at once, then one row at a time.
    const excess = summary.length - CHECK_RUN_SUMMARY_LIMIT
    const average = Math.max(1, Math.floor(rows.slice(0, shown).reduce((sum, row) => sum + row.length + 1, 0) / shown))
    shown = Math.max(0, shown - Math.max(1, Math.floor(excess / average)))
    summary = compose(rows.slice(0, shown), note(shown))
  }
  return summary.length <= CHECK_RUN_SUMMARY_LIMIT ? summary : verdictLine
}

/** What a client run's comment says about the build's network (#223): contained, opted out, or (an older result) nothing. */
/**
 * What a booted stack's egress was held to (#382), in words: contained, the
 * stub hosts it looked up, and each name no stub declares as the missing
 * stub it is; or that it was not contained, and why. A stack that boots is
 * never left to read as contained when it was not.
 */
function egressLines(egress: RunEgress | undefined, who: string, refused = true): string[] {
  if (egress === undefined) return []
  if (egress.containment === 'uncontained')
    return [`${who}'s egress was not contained (${codeSpan(egress.reason ?? 'no reason recorded')}): what it reached was not recorded, and nothing held it to the declared stubs.`, '']
  const declared = egress.declared ?? []
  const undeclared = egress.undeclared ?? []
  const lines = [
    `${who} ran contained: its networks were internal, so its only routes out were the declared stubs, and every name it looked up went to the run's resolver. ${
      declared.length === 0 ? 'It looked up no stub host.' : `Stub hosts it looked up: ${declared.map((host) => codeSpan(host)).join(', ')}.`
    } A connection to a literal address names no host, so the internal network refuses it and the record cannot list it.`,
    '',
  ]
  const names = undeclared.length === 1 ? 'a name' : `${undeclared.length} names`
  if (undeclared.length > 0)
    lines.push(
      refused
        ? `It looked up ${names} no stub declares, which refused the run:`
        : `Before it stopped, it looked up ${names} no stub declares, which the run's resolver refused: a lookup the app needed may be why it did not come up.`,
      '',
      ...undeclared.map((host) => `- ${codeSpan(missingStubReason(host))}`),
      '',
    )
  if (egress.capped === true) lines.push('The record was cut at its bound: names looked up past it were not recorded.', '')
  if (egress.unread !== undefined) lines.push(`Its record could not be read (${codeSpan(egress.unread)}), so the run cannot say the stack reached for nothing, and it does not pass.`, '')
  return lines
}

/**
 * The VM boundary a run asked for (#314, ADR-0014), in words: that it never
 * started inside it, or that it ran inside it, with no network or with what
 * left it held to the allow list, by address and by name on ports 80 and
 * 443, and each destination the
 * runner refused, as the refusal names it. Read from the runner's record,
 * never from what the guest wrote.
 */
function boundaryLines(boundary: RunBoundary | undefined): string[] {
  if (boundary === undefined) return []
  if (boundary.boundary === 'none')
    return ['The run asked for a VM boundary (`execute-vm: block`) and never started inside it: each criterion says why, and nothing ran on the runner instead.', '']
  const monitor = boundary.monitor === undefined ? '' : ` under ${boundary.monitor.name} ${codeSpan(boundary.monitor.version)}`
  const image = boundary.image === undefined ? '' : `, guest image ${codeSpan(boundary.image)}`
  if (boundary.network !== 'allow-list') return [`The run executed inside a VM with no network interface (\`execute-vm: block\`)${monitor}${image}.`, '']
  const refused = boundary.refused ?? []
  const lines = [
    `The run executed inside a VM (\`execute-vm: block\`)${monitor}${image}. Everything that left it was held by the runner, outside it, to the allow list in policy.json, by address, and on ports 80 and 443 by the name each connection asked for: boundary.json records every lookup and connection it attempted.`,
    '',
  ]
  if (refused.length > 0)
    lines.push(
      `It tried ${refused.length === 1 ? 'a destination' : `${refused.length} destinations`} the allow list does not name, which refused the run:`,
      '',
      ...refused.map((item) => `- ${codeSpan(`${BOUNDARY_REFUSAL}: ${item}`)}`),
      '',
    )
  if ((boundary.incomplete ?? []).length > 0)
    lines.push(`Its record of what left the VM is not whole (${(boundary.incomplete ?? []).join('; ')}), so the run cannot say what left it, and it does not pass.`, '')
  return lines
}

/** What a failed service was left as (#407): its exit code, its health, or its state. */
function serviceState(service: RunBootService): string {
  if (service.state === 'exited') return service.exitCode === undefined ? 'exited' : `exited with code ${service.exitCode}`
  if (service.health === 'unhealthy') return 'was unhealthy'
  const state = service.state === 'running' ? 'was running' : `was left ${codeSpan(service.state)}`
  return service.exitCode === undefined || service.exitCode === 0 ? state : `${state}, its last exit code ${service.exitCode}`
}

/** A fence no line of the log can close: one backtick longer than the longest run in it. */
function fenceFor(lines: readonly string[]): string {
  const longest = Math.max(0, ...lines.flatMap((line) => (line.match(/`+/g) ?? []).map((run) => run.length)))
  return '`'.repeat(Math.max(3, longest + 1))
}

/**
 * A stack that did not come up (#407), in words: each service that failed,
 * with its exit code and the last lines of its log (redacted by the run, at
 * most 20), and where every service's log is in the evidence. A health check
 * that never passed against a running stack shows the service it waited on.
 */
function bootLines(boot: RunBootFailure | undefined, who: string, prefix: string): string[] {
  if (boot === undefined || boot.services.length === 0) return []
  const failing = boot.services.filter(serviceFailed)
  const shown = boot.services.filter((service) => service.tail !== undefined && service.tail.length > 0)
  const lines = [
    failing.length === 0
      ? `${who} did not come up, and no service of it had stopped.`
      : `${who} did not come up: ${failing.map((service) => `${codeSpan(service.service)} ${serviceState(service)}`).join('; ')}.`,
    '',
  ]
  for (const service of shown) {
    const tail = service.tail ?? []
    const from = service.log === undefined ? '' : `, from ${codeSpan(`${prefix}${service.log}`)}`
    const fence = fenceFor(tail)
    lines.push(`The last ${tail.length === 1 ? 'line' : `${tail.length} lines`} of ${codeSpan(service.service)}'s log${from}:`, '', `${fence}text`, ...tail, fence, '')
  }
  if (boot.services.some((service) => service.log !== undefined)) lines.push(`Every service's last 200 log lines are in ${codeSpan(`${prefix}services/`)}.`, '')
  return lines
}

function clientEgressNote(egress: 'contained' | 'uncontained' | undefined): string {
  if (egress === 'contained') return " The build ran contained, with no network of its own: the hosts it reached through the gate are in each flow check's `outbound.json`."
  if (egress === 'uncontained')
    return ' The build was not contained (`client.egress: uncontained`): it ran with the network its step had, and what it reached was not recorded.'
  return ''
}
