import { COMMIT, DIGEST, type CompanionImage } from './companions.js'
import { imageRef } from './vm-images.js'
import type { A11yCounts } from './a11y.js'
import { ADVISORY_CATEGORIES, ADVISORY_SEVERITIES, type AdvisoryFinding, type RunAdvisory } from './advisory.js'
import type { RunEnvironment, RunImage } from './environment.js'
import { isMarkerText } from './target-marker.js'
import { parseProfileRef, type JobProfileRef } from './job.js'
import type { MailProof } from './mailbox.js'
import { PLAN_PROFILE_SOURCES, type PlanProfileSource } from './plan.js'
import type { ModelUsage } from './metrics.js'
import { RUNNER_KINDS, type HostKind, type Requirements, type RunnerKind } from './placement.js'
import { RUNNER_CHECKLIST_ITEMS, type RunnerSafetyFinding } from './runner-safety.js'
import { MAX_OBSERVATIONS, MAX_OBSERVATION_LENGTH } from './vm-record.js'
import { BOUNDARY_KINDS, BOUNDARY_MODES, BOUNDARY_NETWORKS, type RunBoundary } from './vm-boundary.js'
import { DEVICE_KINDS, HOST_OPERATING_SYSTEMS, isUnsafeProfileName, type DeviceKind, type HostOperatingSystem } from './profile.js'

export const RESULT_SCHEMA_VERSION = '1'

/** Reasons written by the judge and read by both the evidence report and main findings. */
export const VERIFIER_FINDING = 'verifier: '
export const VERIFIER_UNASKED = 'the verifier was not asked about it, so nothing checked the proof'

/** A verifier finding against an unverified criterion means its evidence was too thin. */
export function verifierHold(reason: string): 'thin' | 'verifier' | undefined {
  if (reason.startsWith(VERIFIER_FINDING)) return 'thin'
  if (reason.startsWith('verifier ') || reason === VERIFIER_UNASKED) return 'verifier'
  return undefined
}

export type CriterionOutcome = 'proven' | 'failed' | 'unverified'

export type RunVerdict = 'passed' | 'failed' | 'blocked' | 'refused' | 'waived'

/**
 * What the base side showed for one criterion (#147): the same checks, run
 * against the app booted from the base revision. `proven` and `failed` are
 * what the executed checks decided there. `not-compared` is everything else,
 * with the reason named: a base that did not boot, a check that could not
 * run there, a criterion the profile's limits left out. Not compared is
 * never passed, and never a regression.
 */
export interface CriterionBase {
  outcome: 'proven' | 'failed' | 'not-compared'
  /** Why nothing is compared; carried exactly when the outcome is `not-compared`. */
  reason?: string
  /** The evidence the base side saved for it, under `base/`. */
  evidence?: string[]
}

/**
 * The comparison a two-sided run records on a criterion (#147). `regression`
 * is decided in code from the executed outcomes of both sides: true when the
 * base proved the criterion and the head failed it, false when it failed at
 * the base too (behaviour that does not work yet), and absent when nothing
 * was compared.
 */
interface CriterionComparison {
  /**
   * The criterion's own words (#373), as the plan carried them, redacted with
   * the rest of the result. The comment shows them beside the id so a reader
   * can tell what was checked. Absent when the plan had no text for it.
   */
  text?: string
  base?: CriterionBase
  regression?: boolean
  /**
   * What the accessibility audits of this criterion's checks counted (#149):
   * violations new at the head, ones the base already had, ones the profile
   * accepts, ones reported below the failing impacts, and ones nothing could
   * be compared with. Absent when nothing was audited.
   */
  a11y?: A11yCounts
  /**
   * Why this criterion's audits only advised (#419): an audit the planner
   * inferred, with no base profile to hold its violations against. Its
   * violations are counted as `advisory` and decided nothing.
   */
  a11yAdvisory?: string
  /**
   * The messages this criterion's mail checks read (#65): sender, subject, an
   * excerpt and its links, swept of addresses and codes. Harness-produced
   * data, never a model's claim. Absent when no mail check read a message.
   */
  mail?: MailProof[]
}

export interface ProvenCriterionResult extends CriterionComparison {
  id: string
  outcome: 'proven'
  evidence: string[]
  /** Locator repairs recorded while checking this criterion (#83). */
  repairs?: RunRepairRecord[]
  /** The result came from the run's cache, because nothing the check reads had moved (#47). */
  cached?: true
}

export interface FailedCriterionResult extends CriterionComparison {
  id: string
  outcome: 'failed'
  evidence: string[]
  /** Why, when something other than the check itself decided it failed (the verifier). */
  reason?: string
  /** Locator repairs recorded while checking this criterion (#83). */
  repairs?: RunRepairRecord[]
  /** The result came from the run's cache, because nothing the check reads had moved (#47). */
  cached?: true
}

export interface UnverifiedCriterionResult extends CriterionComparison {
  id: string
  outcome: 'unverified'
  reason: string
  evidence?: string[]
  /** Locator repairs recorded while checking this criterion (#83). */
  repairs?: RunRepairRecord[]
  /** The result came from the run's cache, because nothing the check reads had moved (#47). */
  cached?: true
}

export type CriterionResult = ProvenCriterionResult | FailedCriterionResult | UnverifiedCriterionResult

/**
 * One locator repair a run recorded (#83), named for the flow check and
 * action it happened in: the reference as the plan carried it, the reference
 * it was repaired to (or the reason a repair was refused), and the identity
 * comparison that decided it. A repair never names an assertion: an
 * assertion that fails is the check's own outcome, never a repair.
 */
export interface RunRepairRecord {
  check: string
  action: number
  reference: string
  repaired?: string
  identity: string
  status: 'applied' | 'refused'
  refusedReason?: string
}

/**
 * A run against an app qare did not boot (#122). There is only the one side,
 * so `comparison` is always `none`: nothing ran at a base revision, and no
 * regression was looked for.
 */
export interface RunTarget {
  /** Absent only on legacy results. True for a comparison, including a mismatch. */
  revisionChecked?: boolean
  revision?: string
  expectedRevision?: string
  dataset?: string
  expectedDataset?: string
  /** A selection records the effective host list, including the target's own host. */
  name?: string
  hosts?: string[]
  url: string
  comparison: 'none'
}

/**
 * The build a run launched and drove through a client driver (#72): which
 * driver, and the executable as the profile names it. A build launched in
 * place has one side, so `comparison` is `none`: nothing ran at a base
 * revision. A run that provisioned its build (#75) names the artefact it
 * installed, and one that provisioned a build of the base too says so:
 * `comparison` is `base`, and `base` names that artefact.
 */
export interface RunClient {
  driver: string
  executable: string
  comparison: 'none' | 'base'
  /** What the head side was provisioned from (#75); absent for a build launched in place. */
  artefact?: RunClientArtefact
  /** What the base side was provisioned from (#75), when the profile names a base artefact. */
  base?: RunClientArtefact
  /**
   * Whether the build ran in a cell with no network of its own (#223), or
   * with the network its step had because its profile opted out. Absent in
   * a result written before builds were contained, when none was.
   */
  egress?: 'contained' | 'uncontained'
}

/**
 * An artefact a run obtained for one side (#75): the path the profile names,
 * its kind, whether it was already there or this run built it, and the hash
 * of the file that was installed, which is what says which build the checks
 * drove. qare cannot tell which revision a prebuilt file was built from.
 */
export interface RunClientArtefact {
  path: string
  kind: string
  source: 'prebuilt' | 'built'
  sha256?: string
  /**
   * Why the install could not be removed, when the teardown failed: state the
   * run left behind is part of the record, never only a line on stderr.
   */
  leftover?: string
}

/**
 * The base side of a two-sided run (#147): the ref the job named as "before",
 * and whether the plan executed there. A base that did not execute (no
 * checkout, no profile, a boot that never came up) names why, and every
 * criterion of the run is then `not-compared`.
 */
export interface RunBase {
  ref: string
  status: 'executed' | 'not-executed'
  reason?: string
  /**
   * The prebuilt images the profile named for the base side (#381), one per
   * app that named one: the reference pulled, what it resolved to, the
   * commit it says it was built from, and whether the base side ran it in
   * place of building, with the reason when it did not.
   */
  images?: RunBaseImage[]
  /** What the base side's stack reached for (#382), when it booted one. */
  egress?: RunEgress
  /** Each service of the base side's stack, when it did not come up (#407). */
  boot?: RunBootFailure
}

/**
 * A booted stack that did not come up (#407): each of its services, read
 * before anything took the stack down.
 */
export interface RunBootFailure {
  services: RunBootService[]
}

/**
 * One service of a stack that did not come up (#407): its state as compose
 * said, its exit code and health when compose gave them, where its log is in
 * the side's evidence, and for a service that failed the last lines of that
 * log, redacted like everything else the run writes.
 */
export interface RunBootService {
  service: string
  state: string
  exitCode?: number
  health?: string
  /** The service's log in the side's evidence: `services/<service>.log`. */
  log?: string
  /** The last lines of the log, at most BOOT_TAIL_LINES, for a service that failed. */
  tail?: string[]
}

/** How many lines of a failed service's log the result, and so the comment, carries (#407). */
export const BOOT_TAIL_LINES = 20

/** Whether a service did not come up (#407): exited with a code other than 0, unhealthy, or in any state but running. */
export function serviceFailed(service: Pick<RunBootService, 'state' | 'exitCode' | 'health'>): boolean {
  if (service.health === 'unhealthy') return true
  if (service.state === 'running') return false
  return !(service.state === 'exited' && service.exitCode === 0)
}

export interface RunBaseImage {
  ref: string
  used: boolean
  digest?: string
  revision?: string
  reason?: string
}

/**
 * What a booted stack's egress was held to (#382): contained on internal
 * networks, where the run's resolver answered every name, or not, and why
 * not. A contained stack names the stub hosts it looked up and every name no
 * stub declares, each of which refused the run. `capped` says the record was
 * cut at its bound; `unread` says the record could not be read at all.
 */
export interface RunEgress {
  containment: 'contained' | 'uncontained'
  reason?: string
  declared?: string[]
  undeclared?: string[]
  capped?: boolean
  unread?: string
}

/** One app of a several-app run (#55): its verdict, its criteria, the profile it was checked under, and what that profile required of the host (#76). */
export interface RunProfileSummary {
  name: string
  verdict: RunVerdict
  criteria: string[]
  profile?: JobProfileRef
  requirements?: Requirements
  /** What this app's stack reached for (#382), when it booted one. */
  egress?: RunEgress
}

export interface RunResult {
  schemaVersion: string
  verdict: RunVerdict
  criteria: CriterionResult[]
  job?: { id: string }
  waived?: Array<{ criterionId: string; by: string }>
  target?: RunTarget
  companions?: CompanionImage[]
  /** The build the run launched, when its profile names a client (#72). */
  client?: RunClient
  /** The base side this run compared the head against (#147); absent on a one-sided run. */
  base?: RunBase
  /**
   * What the run's booted stack reached for (#382): contained or not, the
   * stub hosts it looked up and the names no stub declares. Absent when the
   * run booted no stack (a target or a client build) or a result written
   * before stacks were contained.
   */
  egress?: RunEgress
  /** Each service of the run's booted stack, when it did not come up (#407). */
  boot?: RunBootFailure
  /** Where and with which versions this run executed (issue #91). */
  environment?: RunEnvironment
  /**
   * The profiles a several-profile run checked, in the order the job named
   * them (#55): one verdict per app, and the criterion ids that belong to it,
   * so a reader can see what each app was asked and which app a criterion
   * checked. Each entry carries the profile reference the job checked — the
   * inline profile itself, or the path under the .qa root — because judge and
   * redact re-read the rules from the result and the .qa artifact alone.
   * Absent when the run checked one profile.
   */
  profiles?: RunProfileSummary[]
  /**
   * What the profile required of the host (#76): what it declares in
   * `requires`, and what its shape implies (a cell for a contained build, a
   * display for one launched on the host). Recorded whether the host met it
   * or the run was refused for it. Absent when the profile required nothing,
   * and in a run over several apps, where each app carries its own.
   */
  requirements?: Requirements
  /**
   * The run's wall clock (#51): when the run started and when its result was
   * written, as ISO 8601 timestamps. Absent on results written before the
   * fields existed, which still load and judge the same.
   */
  startedAt?: string
  finishedAt?: string
  /**
   * What the verifier model spent judging this run (#51), when a model judged
   * it. The planning model's spend rides the plan; the metrics record joins
   * the two with the run's wall clock and verdict.
   */
  judgeUsage?: ModelUsage
  /**
   * What the planning model spent on this run's plan (#373), copied from the
   * plan when the run is judged, so the comment can state both sides' totals.
   */
  planUsage?: ModelUsage
  /**
   * Which profile the plan read (#431), copied from the plan when the run is
   * judged, so the comment can say whether the planner saw the base
   * revision's profile, the pull request's (read as data, because the base
   * has none), or none at all.
   */
  planProfile?: PlanProfileSource
  /** The plan's profile asked to explore the base app, and the base had no profile to boot it from (#413). */
  planExploreSkipped?: true
  /**
   * What the advisory UX review reported (#150): a model's findings for a
   * person to read. It is a key of its own because it is no part of the
   * verdict: nothing that computes an outcome or a verdict reads it.
   */
  advisory?: RunAdvisory
}

const CRITERION_OUTCOMES: CriterionOutcome[] = ['proven', 'failed', 'unverified']
export const RUN_VERDICTS: readonly RunVerdict[] = ['passed', 'failed', 'blocked', 'refused', 'waived']

export class ResultValidationError extends Error {
  readonly field: string

  constructor(field: string, message: string) {
    super(`${field}: ${message}`)
    this.name = 'ResultValidationError'
    this.field = field
  }
}

function fail(field: string, message: string): never {
  throw new ResultValidationError(field, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown, field: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '')
    fail(field, `${label} must be a non-empty string`)
  return value
}

function assertRelativePath(path: string, field: string): void {
  if (
    path.startsWith('/') ||
    path.startsWith('\\') ||
    path.startsWith('//') ||
    /^[a-zA-Z]:[\\/]/.test(path)
  )
    fail(field, `evidence reference "${path}" must be a relative path`)
  if (path.split(/[\\/]/).includes('..'))
    fail(field, `evidence reference "${path}" must stay inside the evidence directory (".." is not allowed)`)
}

function relativePathArray(value: unknown, field: string, label: string): string[] {
  if (!Array.isArray(value)) fail(field, `${label} must be an array of relative paths`)
  return value.map((entry, index) => {
    const path = nonEmptyString(entry, `${field}[${index}]`, `${label} entry`)
    assertRelativePath(path, `${field}[${index}]`)
    return path
  })
}

export function loadResult(text: string): RunResult {
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch (error) {
    throw new ResultValidationError(
      'json',
      `result.json is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  return parseResult(input)
}

export function parseResult(input: unknown): RunResult {
  if (!isRecord(input)) fail('result', 'result.json must be a JSON object')

  const { schemaVersion } = input
  if (typeof schemaVersion !== 'string')
    fail('schemaVersion', `result.json must carry a schemaVersion string (this loader understands "${RESULT_SCHEMA_VERSION}")`)
  if (schemaVersion !== RESULT_SCHEMA_VERSION)
    fail('schemaVersion', `unknown schemaVersion "${schemaVersion}" (this loader understands "${RESULT_SCHEMA_VERSION}")`)

  const verdict = input.verdict
  if (typeof verdict !== 'string' || !RUN_VERDICTS.includes(verdict as RunVerdict))
    fail('verdict', `unknown verdict ${JSON.stringify(verdict)} (expected "passed", "failed", "blocked", "refused" or "waived")`)

  if (!Array.isArray(input.criteria)) fail('criteria', 'result.json must carry a criteria array')

  const job = parseJobSummary(input.job)
  const waived = parseWaived(input.waived)
  const target = parseTarget(input.target)
  if (verdict === 'passed' && target !== undefined) {
    if (target.expectedRevision !== undefined && target.revision !== target.expectedRevision)
      fail('target.revision', 'a pass requires the expected revision')
    if (target.expectedDataset !== undefined && target.dataset !== target.expectedDataset)
      fail('target.dataset', 'a pass requires the expected dataset')
  }
  const client = parseClient(input.client)
  const base = parseRunBase(input.base)
  // A client's comparison is a claim about the run's base side (#75): it is
  // "base" only when the base executed, so the record cannot say two builds
  // were compared when one of them never ran.
  if (client?.comparison === 'base' && base?.status !== 'executed')
    fail('client.comparison', 'client.comparison is "base", which says a build of the base was checked, but the run records no base side that executed')
  const environment = parseEnvironment(input.environment)
  const profiles = parseProfiles(input.profiles)
  const requirements = parseRequirements(input.requirements, 'requirements')
  const timestamps = parseTimestamps(input)
  const judgeUsage = parseModelUsage(input.judgeUsage, 'judgeUsage')
  const planUsage = parseModelUsage(input.planUsage, 'planUsage')
  if (input.planProfile !== undefined && (typeof input.planProfile !== 'string' || !PLAN_PROFILE_SOURCES.includes(input.planProfile as PlanProfileSource)))
    fail('planProfile', `planProfile must be one of ${PLAN_PROFILE_SOURCES.map((source) => JSON.stringify(source)).join(', ')}`)
  const planProfile = input.planProfile as PlanProfileSource | undefined
  if (input.planExploreSkipped !== undefined && input.planExploreSkipped !== true)
    fail('planExploreSkipped', 'planExploreSkipped is true when present')
  const advisory = parseAdvisory(input.advisory)
  const egress = parseEgress(input.egress, 'egress')
  const boot = parseBootFailure(input.boot, 'boot')

  return {
    schemaVersion,
    verdict: verdict as RunVerdict,
    criteria: input.criteria.map((entry, index) => parseCriterionResult(entry, index)),
    ...(job === undefined ? {} : { job }),
    ...(waived === undefined ? {} : { waived }),
    ...(target === undefined ? {} : { target }),
    ...(input.companions === undefined ? {} : { companions: parseCompanionRecords(input.companions) }),
    ...(client === undefined ? {} : { client }),
    ...(base === undefined ? {} : { base }),
    ...(environment === undefined ? {} : { environment }),
    ...(profiles === undefined ? {} : { profiles }),
    ...(requirements === undefined ? {} : { requirements }),
    ...(timestamps === undefined ? {} : { startedAt: timestamps.startedAt, finishedAt: timestamps.finishedAt }),
    ...(judgeUsage === undefined ? {} : { judgeUsage }),
    ...(planUsage === undefined ? {} : { planUsage }),
    ...(planProfile === undefined ? {} : { planProfile }),
    ...(input.planExploreSkipped === true ? { planExploreSkipped: true as const } : {}),
    ...(advisory === undefined ? {} : { advisory }),
    ...(egress === undefined ? {} : { egress }),
    ...(boot === undefined ? {} : { boot }),
  }
}

/** A stack that did not come up (#407), read service by service. */
function parseBootFailure(value: unknown, field: string): RunBootFailure | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || !Array.isArray(value.services)) fail(field, `result.json ${field} must be a JSON object with services`)
  return {
    services: value.services.map((entry, index) => {
      const at = `${field}.services[${index}]`
      if (!isRecord(entry)) fail(at, 'a service must be a JSON object with service and state')
      if (entry.exitCode !== undefined && (typeof entry.exitCode !== 'number' || !Number.isInteger(entry.exitCode))) fail(`${at}.exitCode`, 'exitCode must be an integer')
      const log = entry.log === undefined ? undefined : nonEmptyString(entry.log, `${at}.log`, 'log path')
      if (log !== undefined && (log.startsWith('/') || log.split('/').includes('..'))) fail(`${at}.log`, 'a log path is a path inside the evidence')
      if (entry.tail !== undefined && (!Array.isArray(entry.tail) || entry.tail.some((line) => typeof line !== 'string') || entry.tail.length > BOOT_TAIL_LINES))
        fail(`${at}.tail`, `tail must be an array of at most ${BOOT_TAIL_LINES} lines`)
      return {
        service: nonEmptyString(entry.service, `${at}.service`, 'service name'),
        state: nonEmptyString(entry.state, `${at}.state`, 'service state'),
        ...(entry.exitCode === undefined ? {} : { exitCode: entry.exitCode as number }),
        ...(entry.health === undefined ? {} : { health: nonEmptyString(entry.health, `${at}.health`, 'service health') }),
        ...(log === undefined ? {} : { log }),
        ...(entry.tail === undefined ? {} : { tail: entry.tail as string[] }),
      }
    }),
  }
}

/** A stack's egress record (#382), read field by field: a contained stack says what it looked up, an uncontained one says why it was not contained. */
function parseEgress(value: unknown, field: string): RunEgress | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail(field, `result.json ${field} must be a JSON object with containment`)
  if (value.containment !== 'contained' && value.containment !== 'uncontained')
    fail(`${field}.containment`, `unknown containment ${JSON.stringify(value.containment)} (a stack ran "contained" or "uncontained")`)
  const names = (key: 'declared' | 'undeclared'): string[] | undefined => {
    const list = value[key]
    if (list === undefined) return undefined
    if (!Array.isArray(list)) fail(`${field}.${key}`, `${field}.${key} must be an array of host names`)
    return list.map((name, index) => nonEmptyString(name, `${field}.${key}[${index}]`, 'host name'))
  }
  if (value.containment === 'uncontained') {
    if (value.declared !== undefined || value.undeclared !== undefined)
      fail(field, 'an uncontained stack had no resolver of the run, so it records no names it looked up')
    return { containment: 'uncontained', reason: nonEmptyString(value.reason, `${field}.reason`, 'reason a stack was not contained') }
  }
  if (value.capped !== undefined && typeof value.capped !== 'boolean') fail(`${field}.capped`, `${field}.capped must be a boolean`)
  const declared = names('declared')
  const undeclared = names('undeclared')
  const unread = value.unread === undefined ? undefined : nonEmptyString(value.unread, `${field}.unread`, 'why the record could not be read')
  return {
    containment: 'contained',
    ...(declared === undefined ? {} : { declared }),
    ...(undeclared === undefined ? {} : { undeclared }),
    ...(value.capped === true ? { capped: true } : {}),
    ...(unread === undefined ? {} : { unread }),
  }
}

/**
 * The advisory key is optional (#150): a run nobody reviewed, and a result
 * written before the review existed, carry none. One that is there is read
 * field by field, so a finding holds exactly what a finding has: nothing in
 * it names an outcome, and its screenshot is a path inside the evidence.
 */
function parseAdvisory(value: unknown): RunAdvisory | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('advisory', 'result.json advisory must be a JSON object with status, screens and findings')
  const status = value.status
  if (status !== 'reviewed' && status !== 'unavailable')
    fail('advisory.status', `unknown advisory status ${JSON.stringify(status)} (expected "reviewed" or "unavailable")`)
  if (status === 'unavailable' && value.reason === undefined) fail('advisory.reason', 'a review that was not made names why')
  const reason = value.reason === undefined ? undefined : nonEmptyString(value.reason, 'advisory.reason', 'reason')
  const screens = relativePathArray(value.screens, 'advisory.screens', 'advisory screens')
  if (!Array.isArray(value.findings)) fail('advisory.findings', 'advisory.findings must be an array of findings')
  const findings = value.findings.map((entry, index): AdvisoryFinding => {
    const base = `advisory.findings[${index}]`
    if (!isRecord(entry)) fail(base, 'an advisory finding must be a JSON object')
    const id = advisoryId(entry.id, `${base}.id`)
    const screen = nonEmptyString(entry.screen, `${base}.screen`, 'screen')
    assertRelativePath(screen, `${base}.screen`)
    const { category, severity } = entry
    if (typeof category !== 'string' || !(ADVISORY_CATEGORIES as readonly string[]).includes(category))
      fail(`${base}.category`, `unknown category ${JSON.stringify(category)} (expected one of ${ADVISORY_CATEGORIES.join(', ')})`)
    if (typeof severity !== 'string' || !(ADVISORY_SEVERITIES as readonly string[]).includes(severity))
      fail(`${base}.severity`, `unknown severity ${JSON.stringify(severity)} (expected one of ${ADVISORY_SEVERITIES.join(', ')})`)
    let screenshot: string | undefined
    if (entry.screenshot !== undefined) {
      screenshot = nonEmptyString(entry.screenshot, `${base}.screenshot`, 'screenshot')
      assertRelativePath(screenshot, `${base}.screenshot`)
    }
    return {
      id,
      screen,
      criterionId: nonEmptyString(entry.criterionId, `${base}.criterionId`, 'criterion id'),
      category: category as AdvisoryFinding['category'],
      severity: severity as AdvisoryFinding['severity'],
      saw: nonEmptyString(entry.saw, `${base}.saw`, 'what the reviewer saw'),
      why: nonEmptyString(entry.why, `${base}.why`, 'why it matters'),
      ...(entry.element === undefined ? {} : { element: nonEmptyString(entry.element, `${base}.element`, 'element') }),
      ...(screenshot === undefined ? {} : { screenshot }),
    }
  })
  let dismissed: string[] | undefined
  if (value.dismissed !== undefined) {
    if (!Array.isArray(value.dismissed)) fail('advisory.dismissed', 'advisory.dismissed must be an array of finding ids')
    dismissed = value.dismissed.map((entry, index) => advisoryId(entry, `advisory.dismissed[${index}]`))
  }
  const usage = parseModelUsage(value.usage, 'advisory.usage')
  return {
    status,
    ...(reason === undefined ? {} : { reason }),
    screens,
    findings,
    ...(dismissed === undefined ? {} : { dismissed }),
    ...(usage === undefined ? {} : { usage }),
  }
}

/** A finding's id is the eight hex characters its identity hashes to: what a person types back. */
function advisoryId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}$/.test(value)) fail(field, 'an advisory finding id is 8 lowercase hex characters')
  return value
}

/**
 * The wall clock is optional, so a result.json written before the fields
 * existed still loads (#51). Both fields travel together: a run that carries
 * one carries both, and a malformed pair is named, not guessed around.
 */
function parseTimestamps(input: Record<string, unknown>): { startedAt: string; finishedAt: string } | undefined {
  const { startedAt, finishedAt } = input
  if (startedAt === undefined && finishedAt === undefined) return undefined
  if (!isIsoTimestamp(startedAt) || !isIsoTimestamp(finishedAt))
    fail('startedAt', 'startedAt and finishedAt must both be ISO 8601 timestamps')
  return { startedAt: startedAt as string, finishedAt: finishedAt as string }
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && !isNaN(new Date(value).getTime()) && value === new Date(value).toISOString()
}

function parseModelUsage(value: unknown, field: string): ModelUsage | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || typeof value.inputTokens !== 'number' || typeof value.outputTokens !== 'number')
    fail(field, `${field} must be a JSON object with inputTokens and outputTokens numbers`)
  requireCountable(`${field}.inputTokens`, value.inputTokens)
  requireCountable(`${field}.outputTokens`, value.outputTokens)
  return { inputTokens: value.inputTokens, outputTokens: value.outputTokens }
}

/** A token count is a count: finite, and at least zero as the schema says. */
function requireCountable(field: string, count: number): void {
  if (!Number.isFinite(count) || count < 0) fail(field, `${field} must be a number of at least 0, not ${JSON.stringify(count)}`)
}

/**
 * The execution environment is optional, so a result.json written before the
 * field existed still loads: an old artifact judges the same after an upgrade.
 */
function parseEnvironment(value: unknown): RunEnvironment | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('environment', 'result.json environment must be a JSON object with execution and versions')
  const execution = value.execution
  if (execution !== 'native' && execution !== 'containerised')
    fail('environment.execution', `unknown execution ${JSON.stringify(execution)} (expected "native" or "containerised")`)
  if (!isRecord(value.versions)) fail('environment.versions', 'environment.versions must be a JSON object')
  return {
    execution,
    versions: {
      qare: nonEmptyString(value.versions.qare, 'environment.versions.qare', 'qare version'),
      node: nonEmptyString(value.versions.node, 'environment.versions.node', 'node version'),
      nareContract: typeof value.versions.nareContract === 'number'
        ? value.versions.nareContract
        : fail('environment.versions.nareContract', 'nare contract must be a number'),
    },
    ...(value.image === undefined ? {} : { image: parseRunImage(value.image) }),
    ...(value.host === undefined ? {} : { host: parseHost(value.host) }),
    ...(value.runnerSafety === undefined ? {} : { runnerSafety: parseRunnerSafety(value.runnerSafety) }),
    ...(value.boundary === undefined ? {} : { boundary: parseBoundary(value.boundary) }),
  }
}

/**
 * The boundary record (#314) is optional with the same rule: a result written
 * before it existed, or by a run that asked for no boundary, still loads. Each
 * value is one of the short lists the runner writes, so the record cannot
 * claim a boundary the runner did not name.
 */
function parseBoundary(value: unknown): RunBoundary {
  const field = 'environment.boundary'
  if (!isRecord(value)) fail(field, `${field} must be a JSON object with mode and boundary`)
  if (!(BOUNDARY_MODES as readonly unknown[]).includes(value.mode)) fail(`${field}.mode`, `unknown mode ${JSON.stringify(value.mode)} (expected ${BOUNDARY_MODES.join(' or ')})`)
  if (!(BOUNDARY_KINDS as readonly unknown[]).includes(value.boundary)) fail(`${field}.boundary`, `unknown boundary ${JSON.stringify(value.boundary)} (expected ${BOUNDARY_KINDS.join(' or ')})`)
  if (value.network !== undefined && !(BOUNDARY_NETWORKS as readonly unknown[]).includes(value.network))
    fail(`${field}.network`, `unknown network ${JSON.stringify(value.network)} (expected ${BOUNDARY_NETWORKS.join(' or ')})`)
  const names = (key: 'refused' | 'incomplete'): string[] | undefined => {
    const list = value[key]
    if (list === undefined) return undefined
    if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string' && entry !== '')) fail(`${field}.${key}`, `${field}.${key} must be an array of non-empty strings`)
    return list as string[]
  }
  const refused = names('refused')
  const incomplete = names('incomplete')
  let observations: RunBoundary['observations']
  if (value.observations !== undefined) {
    const data = value.observations
    if (value.boundary !== 'vm' || value.network !== 'allow-list' || !isRecord(data) || typeof data.truncated !== 'boolean')
      fail(field + '.observations', 'observations require a VM allow-list and a boolean truncated flag')
    const read = (key: string): string[] => {
      const items = data[key]
      if (!Array.isArray(items) || items.length > MAX_OBSERVATIONS || !items.every((item) => typeof item === 'string' && item.length > 0 && item.length <= MAX_OBSERVATION_LENGTH))
        fail(field + '.observations.' + key, 'observations must be bounded lists of names')
      return items as string[]
    }
    observations = { allowed: read('allowed'), lookups: read('lookups'), proxied: read('proxied'), truncated: data.truncated }
  }
  let monitor: RunBoundary['monitor']
  if (value.monitor !== undefined) {
    if (!isRecord(value.monitor)) fail(`${field}.monitor`, `${field}.monitor must be a JSON object with name and version`)
    monitor = {
      name: nonEmptyString(value.monitor.name, `${field}.monitor.name`, 'monitor name'),
      version: nonEmptyString(value.monitor.version, `${field}.monitor.version`, 'monitor version'),
    }
  }
  return {
    mode: value.mode as RunBoundary['mode'],
    boundary: value.boundary as RunBoundary['boundary'],
    ...(value.network === undefined ? {} : { network: value.network as NonNullable<RunBoundary['network']> }),
    ...(observations === undefined ? {} : { observations }),
    ...(monitor === undefined ? {} : { monitor }),
    ...(value.image === undefined ? {} : { image: nonEmptyString(value.image, `${field}.image`, 'guest image') }),
    ...(refused === undefined ? {} : { refused }),
    ...(incomplete === undefined ? {} : { incomplete }),
  }
}

function parseRunnerSafety(value: unknown): RunnerSafetyFinding[] {
  const field = 'environment.runnerSafety'
  if (!Array.isArray(value)) fail(field, `${field} must be an array`)
  return value.map((entry, index) => {
    const at = `${field}[${index}]`
    if (!isRecord(entry)) fail(at, `${at} must be a JSON object`)
    if (!(RUNNER_CHECKLIST_ITEMS as readonly unknown[]).includes(entry.checklist)) fail(`${at}.checklist`, `${at}.checklist must name a self-hosted checklist item`)
    if (entry.status !== 'finding' && entry.status !== 'unobservable') fail(`${at}.status`, `${at}.status must be finding or unobservable`)
    return { checklist: entry.checklist as RunnerSafetyFinding['checklist'], status: entry.status, detail: nonEmptyString(entry.detail, `${at}.detail`, 'runner finding detail') }
  })
}

/**
 * The host record is optional with the same rule (#76): a result written
 * before it existed still loads, and one written with it names the kind of
 * host that produced the run. The operating system is whatever the host
 * called itself, so it is held to being a name and no more.
 */
function parseHost(value: unknown): HostKind {
  if (!isRecord(value)) fail('environment.host', 'environment.host must be a JSON object with os, arch and virtualisation')
  if (typeof value.virtualisation !== 'boolean') fail('environment.host.virtualisation', 'environment.host.virtualisation must be true or false')
  if (value.runner !== undefined && !(RUNNER_KINDS as readonly unknown[]).includes(value.runner))
    fail('environment.host.runner', `unknown runner ${JSON.stringify(value.runner)} (expected "github-hosted" or "self-hosted")`)
  if (value.ephemeralRunners !== undefined && value.ephemeralRunners !== true)
    fail('environment.host.ephemeralRunners', 'environment.host.ephemeralRunners must be true when the caller declared ephemeral runners')
  // Both are named in a posted comment: a platform's own name, never markup.
  const name = (entry: unknown, field: string, label: string): string =>
    typeof entry === 'string' && HOST_NAME.test(entry) ? entry : fail(field, `${label} must be a plain name (letters, digits, "_" and "-", at most 32 characters)`)
  return {
    os: name(value.os, 'environment.host.os', 'host operating system'),
    arch: name(value.arch, 'environment.host.arch', 'host architecture'),
    virtualisation: value.virtualisation,
    ...(value.runner === undefined ? {} : { runner: value.runner as RunnerKind }),
    ...(value.ephemeralRunners === true ? { ephemeralRunners: true as const } : {}),
  }
}

const HOST_NAME = /^[A-Za-z0-9_-]{1,32}$/

const REQUIREMENT_KEYS =['os', 'virtualisation', 'devices', 'cell', 'display']

/**
 * What a profile required of the host (#76), read field by field: every
 * value is one of the short lists a run can hold a host to, so the record
 * cannot carry a requirement nothing checked.
 */
function parseRequirements(value: unknown, field: string): Requirements | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail(field, `${field} must be a JSON object with os, virtualisation, devices, cell and display`)
  for (const key of Object.keys(value)) if (!REQUIREMENT_KEYS.includes(key)) fail(`${field}.${key}`, `${field} carries no ${JSON.stringify(key)}`)
  if (value.os !== undefined && !(HOST_OPERATING_SYSTEMS as readonly unknown[]).includes(value.os))
    fail(`${field}.os`, `unknown operating system ${JSON.stringify(value.os)} (expected one of ${HOST_OPERATING_SYSTEMS.join(', ')})`)
  for (const flag of ['virtualisation', 'cell', 'display'] as const)
    if (value[flag] !== undefined && value[flag] !== true) fail(`${field}.${flag}`, `${field}.${flag} is true when it is required, and absent when it is not`)
  if (value.devices !== undefined && !Array.isArray(value.devices)) fail(`${field}.devices`, `${field}.devices must be an array of device kinds`)
  const devices = (value.devices as unknown[] | undefined)?.map((kind, index) =>
    (DEVICE_KINDS as readonly unknown[]).includes(kind)
      ? (kind as DeviceKind)
      : fail(`${field}.devices[${index}]`, `unknown device kind ${JSON.stringify(kind)} (expected one of ${DEVICE_KINDS.join(', ')})`),
  )
  return {
    ...(value.os === undefined ? {} : { os: value.os as HostOperatingSystem }),
    ...(value.virtualisation === true ? { virtualisation: true as const } : {}),
    ...(devices === undefined ? {} : { devices }),
    ...(value.cell === true ? { cell: true as const } : {}),
    ...(value.display === true ? { display: true as const } : {}),
  }
}

/** The image record is optional with the same backward-compatibility rule: a
 * result written before it existed still loads, and one written with it names
 * the image that produced the run (#88). */
function parseRunImage(value: unknown): RunImage {
  if (!isRecord(value)) fail('environment.image', 'environment.image must be a JSON object')
  const drivers: Record<string, string> = {}
  if (value.drivers !== undefined) {
    if (!isRecord(value.drivers))
      fail('environment.image.drivers', 'environment.image.drivers must be a JSON object of names to versions')
    for (const [key, entry] of Object.entries(value.drivers))
      drivers[key] = nonEmptyString(entry, 'environment.image.drivers', `driver ${key}`)
  }
  const versions = value.versions
  if (!isRecord(versions)) fail('environment.image.versions', 'environment.image.versions must be a JSON object')
  return {
    name: nonEmptyString(value.name, 'environment.image.name', 'image name'),
    ref: nonEmptyString(value.ref, 'environment.image.ref', 'image ref'),
    digest: nonEmptyString(value.digest, 'environment.image.digest', 'image digest'),
    ...(value.flavour === undefined ? {} : { flavour: nonEmptyString(value.flavour, 'environment.image.flavour', 'image flavour') }),
    ...(Object.keys(drivers).length === 0 ? {} : { drivers }),
    versions: {
      qare: nonEmptyString(versions.qare, 'environment.image.versions.qare', 'qare version'),
      nare: nonEmptyString(versions.nare, 'environment.image.versions.nare', 'nare version'),
      node: nonEmptyString(versions.node, 'environment.image.versions.node', 'node version'),
    },
  }
}

function parseProfiles(value: unknown): RunProfileSummary[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value))
    fail('profiles', 'result.json profiles must be an array of { name, verdict, criteria, profile }')
  if (value.length === 0) fail('profiles', 'result.json profiles must not be empty when present')
  return value.map((entry, index) => {
    if (!isRecord(entry)) fail(`profiles[${index}]`, 'profile entry must be a JSON object')
    const name = nonEmptyString(entry.name, `profiles[${index}].name`, 'profile name')
    if (isUnsafeProfileName(name))
      fail(`profiles[${index}].name`, `profile name ${JSON.stringify(name)} must not contain path separators, ".." or control characters; judge and redact read every named profile from the .qa root the run publishes, so a crafted name cannot point outside it`)
    const verdict = entry.verdict
    if (typeof verdict !== 'string' || !RUN_VERDICTS.includes(verdict as RunVerdict))
      fail(`profiles[${index}].verdict`, `unknown verdict ${JSON.stringify(verdict)} (expected "passed", "failed", "blocked", "refused" or "waived")`)
    if (!Array.isArray(entry.criteria))
      fail(`profiles[${index}].criteria`, 'profile entry must carry the criterion ids the profile checked')
    // The profile reference the run checked: judge and redact re-read the
    // rules from the result and the .qa artifact alone, so the reference is
    // carried here rather than reconstructed from the app's name alone.
    const profile = entry.profile === undefined ? undefined : parseProfileRef(entry.profile)
    const requirements = parseRequirements(entry.requirements, `profiles[${index}].requirements`)
    const egress = parseEgress(entry.egress, `profiles[${index}].egress`)
    return {
      ...(requirements === undefined ? {} : { requirements }),
      ...(egress === undefined ? {} : { egress }),
      name,
      verdict: verdict as RunVerdict,
      criteria: entry.criteria.map((criterion, criterionIndex) =>
        nonEmptyString(criterion, `profiles[${index}].criteria[${criterionIndex}]`, 'criterion id'),
      ),
      ...(profile === undefined ? {} : { profile }),
    }
  })
}

function parseCompanionRecords(value: unknown): CompanionImage[] {
  if (!Array.isArray(value) || !value.length) fail('companions', 'expected a nonempty list')
  const seen = new Set<string>()
  return value.map((row: unknown, i) => {
    const at = `companions[${i}]`
    if (!isRecord(row)) fail(at, 'expected a companion image')
    const { side, profile, service, repository, revision, image, digest, pullRequest } = row
    if ((side !== 'head' && side !== 'base') ||
        (profile !== undefined && (typeof profile !== 'string' || !/^[\w.-]+$/.test(profile))) ||
        typeof service !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(service) ||
        typeof repository !== 'string' || (repository !== '[redacted]' && !/^[\w-]+\/[\w.-]+$/.test(repository)) ||
        typeof revision !== 'string' || (revision !== '[redacted]' && !COMMIT.test(revision)) ||
        typeof digest !== 'string' || (digest !== '[redacted]' && !DIGEST.test(digest)) ||
        typeof image !== 'string' || (image !== '[redacted]' && (!imageRef(image) || (revision !== '[redacted]' && !image.slice(image.lastIndexOf(':') + 1).includes(revision)))) ||
        (pullRequest !== undefined && (side !== 'head' || typeof pullRequest !== 'number' || !Number.isSafeInteger(pullRequest) || pullRequest < 1)))
      fail(at, 'expected a side, service, repository, commit, image and digest')
    const key = `${side}/${profile ?? ''}/${service}`
    if (seen.has(key)) fail(at, 'duplicate companion service')
    seen.add(key)
    return { side, service, repository, revision, image, digest, ...(profile === undefined ? {} : { profile }), ...(pullRequest === undefined ? {} : { pullRequest }) }
  })
}

function parseTarget(value: unknown): RunTarget | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('target', 'result.json target must be a JSON object with url and comparison')
  const url = nonEmptyString(value.url, 'target.url', 'target URL')
  if (value.comparison !== 'none')
    fail('target.comparison', `unknown comparison ${JSON.stringify(value.comparison)} (a run against a target has one side, so it is "none")`)
  const target: RunTarget = { url, comparison: 'none' }
  for (const key of ['revision', 'expectedRevision', 'dataset', 'expectedDataset'] as const) {
    const marker = value[key]
    if (marker === undefined) continue
    if (!isMarkerText(marker))
      fail(`target.${key}`, 'a deployment marker must be a non-empty single line')
    target[key] = marker
  }
  if (value.revisionChecked !== undefined || target.revision !== undefined || target.expectedRevision !== undefined ||
      target.dataset !== undefined || target.expectedDataset !== undefined) {
    if (typeof value.revisionChecked !== 'boolean' || value.revisionChecked !== (target.revision !== undefined && target.expectedRevision !== undefined))
      fail('target.revisionChecked', 'a revision comparison requires both the observed and expected revision')
    target.revisionChecked = value.revisionChecked
  }
  if (value.name === undefined && value.hosts === undefined) return target
  const name = nonEmptyString(value.name, 'target.name', 'target name')
  if (!Array.isArray(value.hosts) || value.hosts.length === 0) fail('target.hosts', 'a named target records its hosts')
  const hosts = value.hosts.map((entry, i) => nonEmptyString(entry, `target.hosts[${i}]`, 'target host'))
  return { ...target, name, hosts }
}

function parseClient(value: unknown): RunClient | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('client', 'result.json client must be a JSON object with driver, executable and comparison')
  const driver = nonEmptyString(value.driver, 'client.driver', 'client driver')
  const executable = nonEmptyString(value.executable, 'client.executable', 'client executable')
  if (value.comparison !== 'none' && value.comparison !== 'base')
    fail(
      'client.comparison',
      `unknown comparison ${JSON.stringify(value.comparison)} (a run against a client build has one side, so it is "none", unless it provisioned a build of the base, when it is "base")`,
    )
  const artefact = parseClientArtefact(value.artefact, 'client.artefact')
  const base = parseClientArtefact(value.base, 'client.base')
  // The comparison and the builds it names agree: "base" names the build the
  // base side was installed from, and "none" names none.
  if (value.comparison === 'base' && base === undefined)
    fail('client.comparison', 'client.comparison is "base", so client.base must name the artefact the base side was installed from')
  if (value.comparison === 'none' && base !== undefined)
    fail('client.base', 'client.base names a build of the base, but client.comparison is "none": a base build that was checked makes the comparison "base"')
  if (value.egress !== undefined && value.egress !== 'contained' && value.egress !== 'uncontained')
    fail('client.egress', `unknown client egress ${JSON.stringify(value.egress)} (a build ran "contained" or "uncontained")`)
  return {
    driver,
    executable,
    comparison: value.comparison,
    ...(artefact === undefined ? {} : { artefact }),
    ...(base === undefined ? {} : { base }),
    ...(value.egress === undefined ? {} : { egress: value.egress }),
  }
}

function parseClientArtefact(value: unknown, field: string): RunClientArtefact | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail(field, `result.json ${field} must be a JSON object with path, kind and source`)
  const path = nonEmptyString(value.path, `${field}.path`, 'artefact path')
  const kind = nonEmptyString(value.kind, `${field}.kind`, 'artefact kind')
  if (value.source !== 'prebuilt' && value.source !== 'built')
    fail(`${field}.source`, `unknown artefact source ${JSON.stringify(value.source)} (expected "prebuilt" or "built")`)
  if (value.sha256 !== undefined && (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)))
    fail(`${field}.sha256`, 'an artefact sha256 must be 64 lower-case hex characters')
  const leftover = value.leftover === undefined ? undefined : nonEmptyString(value.leftover, `${field}.leftover`, 'what the teardown left behind')
  return {
    path,
    kind,
    source: value.source,
    ...(value.sha256 === undefined ? {} : { sha256: value.sha256 as string }),
    ...(leftover === undefined ? {} : { leftover }),
  }
}

/**
 * The base side is optional, so a one-sided result and one written before the
 * field existed still load (#147). A base that did not execute says why.
 */
function parseRunBase(value: unknown): RunBase | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('base', 'result.json base must be a JSON object with ref and status')
  const ref = nonEmptyString(value.ref, 'base.ref', 'base ref')
  if (value.status !== 'executed' && value.status !== 'not-executed')
    fail('base.status', `unknown base status ${JSON.stringify(value.status)} (expected "executed" or "not-executed")`)
  const egress = parseEgress(value.egress, 'base.egress')
  const boot = parseBootFailure(value.boot, 'base.boot')
  const images = {
    ...(value.images === undefined ? {} : { images: parseBaseImages(value.images) }),
    ...(egress === undefined ? {} : { egress }),
    ...(boot === undefined ? {} : { boot }),
  }
  if (value.status === 'executed')
    return value.reason === undefined ? { ref, status: 'executed', ...images } : { ref, status: 'executed', reason: nonEmptyString(value.reason, 'base.reason', 'reason'), ...images }
  if (value.reason === undefined) fail('base.reason', 'a base side that did not execute names why')
  return { ref, status: 'not-executed', reason: nonEmptyString(value.reason, 'base.reason', 'reason'), ...images }
}

/** The base side's prebuilt images (#381): an image not used names why. */
function parseBaseImages(value: unknown): RunBaseImage[] {
  if (!Array.isArray(value)) fail('base.images', 'base.images must be an array of the images the base side was offered')
  return value.map((entry, index) => {
    const field = `base.images[${index}]`
    if (!isRecord(entry)) fail(field, 'a base image must be a JSON object with ref and used')
    if (typeof entry.used !== 'boolean') fail(`${field}.used`, 'used must be true or false')
    if (!entry.used && entry.reason === undefined) fail(`${field}.reason`, 'a base image the base side did not use names why')
    return {
      ref: nonEmptyString(entry.ref, `${field}.ref`, 'image ref'),
      used: entry.used,
      ...(entry.digest === undefined ? {} : { digest: nonEmptyString(entry.digest, `${field}.digest`, 'digest') }),
      ...(entry.revision === undefined ? {} : { revision: nonEmptyString(entry.revision, `${field}.revision`, 'revision') }),
      ...(entry.reason === undefined ? {} : { reason: nonEmptyString(entry.reason, `${field}.reason`, 'reason') }),
    }
  })
}

/**
 * What the base showed for a criterion, and whether the criterion regressed
 * (#147). A regression is only ever carried over a base that proved the
 * criterion and a head that did not: a hand-written result cannot claim one
 * the two sides do not show.
 */
function parseComparison(value: Record<string, unknown>, field: string, outcome: CriterionOutcome): { base?: CriterionBase; regression?: boolean } {
  let base: CriterionBase | undefined
  if (value.base !== undefined) {
    const record = value.base
    if (!isRecord(record)) fail(`${field}.base`, 'base must be a JSON object with an outcome')
    if (record.outcome !== 'proven' && record.outcome !== 'failed' && record.outcome !== 'not-compared')
      fail(`${field}.base.outcome`, `unknown base outcome ${JSON.stringify(record.outcome)} (expected "proven", "failed" or "not-compared")`)
    if (record.outcome === 'not-compared' && record.reason === undefined)
      fail(`${field}.base.reason`, 'a criterion that was not compared with the base names why')
    base = {
      outcome: record.outcome,
      ...(record.reason === undefined ? {} : { reason: nonEmptyString(record.reason, `${field}.base.reason`, 'reason') }),
      ...(record.evidence === undefined ? {} : { evidence: relativePathArray(record.evidence, `${field}.base.evidence`, 'base evidence') }),
    }
  }
  if (value.regression === undefined) return base === undefined ? {} : { base }
  if (typeof value.regression !== 'boolean') fail(`${field}.regression`, 'regression must be a boolean')
  if (value.regression && (base?.outcome !== 'proven' || outcome === 'proven'))
    fail(`${field}.regression`, 'a regression is a criterion the base proved and the head did not; this one carries no such pair')
  if (!value.regression && base?.outcome !== 'failed')
    fail(`${field}.regression`, 'regression is false only for a criterion that failed at the base too')
  return { ...(base === undefined ? {} : { base }), regression: value.regression }
}

function parseWaived(value: unknown): Array<{ criterionId: string; by: string }> | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) fail('waived', 'result.json waived must be an array of { criterionId, by }')
  if (value.length === 0) fail('waived', 'result.json waived must not be empty when present')
  return value.map((entry, index) => {
    if (!isRecord(entry)) fail(`waived[${index}]`, 'waiver entry must be a JSON object')
    return {
      criterionId: nonEmptyString(entry.criterionId, `waived[${index}].criterionId`, 'criterion id'),
      by: nonEmptyString(entry.by, `waived[${index}].by`, 'waiver actor'),
    }
  })
}

function parseJobSummary(value: unknown): { id: string } | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('job', 'result.json job must be a JSON object carrying an id')
  return { id: nonEmptyString(value.id, 'job.id', 'job id') }
}

function parseCriterionResult(value: unknown, index: number): CriterionResult {
  const base = `criteria[${index}]`
  if (!isRecord(value)) fail(base, 'criterion result must be a JSON object')

  const id = nonEmptyString(value.id, `${base}.id`, 'id')

  const outcome = value.outcome
  if (typeof outcome !== 'string' || !CRITERION_OUTCOMES.includes(outcome as CriterionOutcome))
    fail(`${base}.outcome`, `unknown outcome ${JSON.stringify(outcome)} (expected "proven", "failed" or "unverified")`)

  const repairs = value.repairs === undefined ? undefined : parseRepairs(value.repairs, `${base}.repairs`)
  const withRepairs = <T>(record: T): T => (repairs === undefined ? record : { ...record, repairs })

  // A cached marker is written only as true: a result either is replayed from
  // the run's cache or it is not, so any other value is a malformed record.
  if (value.cached !== undefined && value.cached !== true)
    fail(`${base}.cached`, 'cached must be true when present')
  const cached = value.cached === undefined ? undefined : ({ cached: true } as const)
  const comparison = parseComparison(value, base, outcome as CriterionOutcome)
  const a11y = value.a11y === undefined ? undefined : parseA11yCounts(value.a11y, `${base}.a11y`)
  const a11yAdvisory = value.a11yAdvisory === undefined ? undefined : nonEmptyString(value.a11yAdvisory, `${base}.a11yAdvisory`, 'a11yAdvisory')
  const mail = value.mail === undefined ? undefined : parseMailProofs(value.mail, `${base}.mail`)
  const text = value.text === undefined ? undefined : nonEmptyString(value.text, `${base}.text`, 'text')
  const withCached = <T>(record: T): T => ({ ...record, ...(text === undefined ? {} : { text }), ...(cached ?? {}), ...comparison, ...(a11y === undefined ? {} : { a11y }), ...(a11yAdvisory === undefined ? {} : { a11yAdvisory }), ...(mail === undefined ? {} : { mail }) })

  switch (outcome as CriterionOutcome) {
    case 'proven':
      return withCached(
        withRepairs({
          id,
          outcome: 'proven',
          evidence: requiredEvidence(value.evidence, `${base}.evidence`, id, 'proven'),
        }),
      )
    case 'failed': {
      const evidence = requiredEvidence(value.evidence, `${base}.evidence`, id, 'failed')
      return withCached(
        withRepairs(
          value.reason === undefined
            ? { id, outcome: 'failed', evidence }
            : { id, outcome: 'failed', evidence, reason: nonEmptyString(value.reason, `${base}.reason`, 'reason') },
        ),
      )
    }
    case 'unverified': {
      const reason = nonEmptyString(value.reason, `${base}.reason`, 'reason')
      const evidence = value.evidence === undefined ? undefined : relativePathArray(value.evidence, `${base}.evidence`, 'evidence')
      return withCached(
        withRepairs(
          evidence === undefined ? { id, outcome: 'unverified', reason } : { id, outcome: 'unverified', reason, evidence },
        ),
      )
    }
  }
}

/** What a criterion's accessibility audits counted (#149): five whole numbers, none below zero, and an advisory count when there is one (#419). */
function parseA11yCounts(value: unknown, base: string): A11yCounts {
  if (!isRecord(value)) fail(base, 'a11y must be a JSON object counting new, existing, accepted, reported and uncompared violations')
  const count = (key: Exclude<keyof A11yCounts, 'advisory'>): number => {
    const entry = value[key]
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0) fail(`${base}.${key}`, `a11y.${key} must be a whole number of at least 0`)
    return entry
  }
  const counts: A11yCounts = { new: count('new'), existing: count('existing'), accepted: count('accepted'), reported: count('reported'), uncompared: count('uncompared') }
  const advisory = value.advisory
  if (advisory === undefined) return counts
  if (typeof advisory !== 'number' || !Number.isInteger(advisory) || advisory < 0) fail(`${base}.advisory`, 'a11y.advisory must be a whole number of at least 0')
  return { ...counts, advisory }
}

/** The messages a criterion's mail checks read (#65): text fields and a list of links. */
function parseMailProofs(value: unknown, base: string): MailProof[] {
  if (!Array.isArray(value)) fail(base, 'mail must be an array of the messages the mail checks read')
  return value.map((entry, index) => {
    const at = `${base}[${index}]`
    if (!isRecord(entry)) fail(at, 'a mail message must be a JSON object with check, from, subject, excerpt and links')
    const text = (key: 'check' | 'from' | 'subject' | 'excerpt'): string => {
      const field = entry[key]
      if (typeof field !== 'string') fail(`${at}.${key}`, `mail.${key} must be a string`)
      return field
    }
    const record = { check: text('check'), from: text('from'), subject: text('subject'), excerpt: text('excerpt') }
    const links = entry.links
    if (!Array.isArray(links) || !links.every((link): link is string => typeof link === 'string')) fail(`${at}.links`, 'mail.links must be an array of strings')
    const delivery = entry.delivery
    if (delivery !== undefined && typeof delivery !== 'string') fail(`${at}.delivery`, 'mail.delivery must be a string')
    // Where the message went (#515); absent from a result written before it was recorded.
    const address = entry.address
    if (address !== undefined && typeof address !== 'string') fail(`${at}.address`, 'mail.address must be a string')
    const recipients = (key: 'to' | 'cc'): string[] | undefined => {
      const list = entry[key]
      if (list === undefined) return undefined
      if (!Array.isArray(list) || !list.every((item): item is string => typeof item === 'string')) fail(`${at}.${key}`, `mail.${key} must be an array of strings`)
      return list
    }
    const to = recipients('to')
    const cc = recipients('cc')
    return {
      ...record,
      links,
      ...(address === undefined ? {} : { address }),
      ...(to === undefined ? {} : { to }),
      ...(cc === undefined ? {} : { cc }),
      ...(delivery === undefined ? {} : { delivery }),
    }
  })
}

/** The repairs a criterion result may carry (#83), each named for its check and action. */
function parseRepairs(value: unknown, base: string): RunRepairRecord[] {
  if (!Array.isArray(value)) fail(base, 'repairs must be an array of repair records')
  return value.map((entry, index) => {
    const field = `${base}[${index}]`
    if (!isRecord(entry)) fail(field, 'a repair record must be a JSON object')
    const check = nonEmptyString(entry.check, `${field}.check`, 'check name')
    const action = entry.action
    if (typeof action !== 'number' || !Number.isInteger(action) || action < 0)
      fail(`${field}.action`, 'a repair record names the action it repaired, by index')
    const reference = nonEmptyString(entry.reference, `${field}.reference`, 'reference')
    const identity = nonEmptyString(entry.identity, `${field}.identity`, 'identity comparison')
    const status = entry.status
    if (status !== 'applied' && status !== 'refused')
      fail(`${field}.status`, `unknown repair status ${JSON.stringify(status)} (expected "applied" or "refused")`)
    if (status === 'refused' && entry.refusedReason === undefined)
      fail(`${field}.refusedReason`, 'a refused repair names the reason it went to review')
    if (status === 'applied' && entry.repaired === undefined)
      fail(`${field}.repaired`, 'an applied repair names the reference it re-pointed to')
    return {
      check,
      action,
      reference,
      ...(entry.repaired === undefined ? {} : { repaired: nonEmptyString(entry.repaired, `${field}.repaired`, 'repaired reference') }),
      identity,
      status,
      ...(entry.refusedReason === undefined ? {} : { refusedReason: nonEmptyString(entry.refusedReason, `${field}.refusedReason`, 'refusal reason') }),
    }
  })
}

function requiredEvidence(
  value: unknown,
  field: string,
  id: string,
  outcome: 'proven' | 'failed',
): string[] {
  if (!Array.isArray(value))
    fail(field, `criterion "${id}" is ${outcome} without evidence references; the harness produced no evidence, and a criterion is ${outcome} only by evidence`)
  const paths = relativePathArray(value, field, 'evidence')
  if (paths.length === 0)
    fail(field, `criterion "${id}" is ${outcome} with zero evidence references; carry at least one`)
  return paths
}
