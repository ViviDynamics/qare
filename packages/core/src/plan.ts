import { requireExecute } from './target-login.js'
// The flow vocabulary is the runner's (flow.ts); the plan loader accepts it
// verbatim and rejects anything else. Type-only import: the loader adds no
// runtime dependency on the runner.
import { undeclaredCheckKinds, type FlowAction, type FlowDriverCapabilities, type FlowElement } from './flow.js'
import { suiteFilterViolation } from './suite-filter.js'
import { parseSmsCheck, type SmsCheck } from './sms-check.js'
import { parseMailDelivery, type MailAuthenticationAssertion } from './mail-delivery.js'
import { parseHttpFields, type HttpCheckFields } from './http-check.js'
import { identityOfPath, isSnapshotPath } from './locator.js'
import type { ModelUsage } from './metrics.js'
import { isUnsafeProfileName } from './profile.js'
import { DEFAULT_PROFILE_NAME } from './monorepo.js'
import { UNPLANNABLE_CLASSES, isUnplannableClass, type UnplannableClass } from './reach.js'

export const PLAN_SCHEMA_VERSION = '1'

export type CheckKind = 'pr-template' | 'command' | 'flow' | 'visual' | 'mail' | 'sms' | 'tool' | 'a11y' | 'http'

export type FlowActionStep = FlowAction

export interface PrTemplateCheck {
  kind: 'pr-template'
  name: string
  inferred?: boolean
}

export interface CommandCheck {
  kind: 'command'
  name: string
  command: string
  inferred?: boolean
}

export interface FlowCheck {
  kind: 'flow'
  name: string
  suite?: string
  /** The test name or path a suite that declares a filter runs (#376). */
  filter?: string
  actions?: FlowActionStep[]
  inferred?: boolean
}

export interface VisualCheck {
  kind: 'visual'
  name: string
  screenshot: string
  /** The page to capture (#143): a path on the app, or a URL. The app's root when absent. */
  url?: string
  widths?: number[]
  themes?: string[]
  inferred?: boolean
}

export interface MailCheck {
  kind: 'mail'
  name: string
  address: string
  from?: string
  subject?: string
  body?: string
  timeoutMs?: number
  /** The links in this message are spent when followed, so the harness follows each at most once per run. */
  singleUse?: boolean
  /**
   * The message body carries a one-time code the harness extracts at run time
   * (#64): later checks read it as `{{mail.<name>.code}}`, and it is swept
   * from the evidence like any other secret.
   */
  code?: { pattern?: string }
  /**
   * What the check asserts about how the message was delivered (#218): which
   * of SPF, DKIM and DMARC must pass by the receiving provider's verdict, and
   * the sending domain expected. Never a reason to fail a criterion.
   */
  authentication?: MailAuthenticationAssertion
  /** Where the mailbox must say the message landed (#218), such as `inbox`. */
  placement?: string
  inferred?: boolean
}

/**
 * One explicit assertion on a tool's result (#94). Nothing on a tool result is
 * judged by a model: a matcher is named in the plan, and code decides.
 */
export interface ToolAssertion {
  /** A dot path into the tool's structured result; absent matches the free text itself. */
  path?: string
  equals?: unknown
  contains?: string
  matches?: string
  exists?: boolean
}

/**
 * A check against a system that is not a user interface at all (#94): call a
 * host tool and assert on its result with explicit matchers only.
 */
export interface ToolCheck {
  kind: 'tool'
  name: string
  tool: string
  args?: Record<string, string>
  assert: ToolAssertion[]
  timeoutMs?: number
  inferred?: boolean
}

/**
 * An accessibility audit (#149): the pages the check visits are run through
 * the rule engine at each width and theme. It names its page by `url`, or
 * drives to it with the flow vocabulary in `actions`; neither audits the
 * app's root.
 */
export interface A11yCheck {
  kind: 'a11y'
  name: string
  /** The page to audit: a path on the app, or a URL. */
  url?: string
  /** The flow that reaches the pages to audit, in place of `url`. */
  actions?: FlowActionStep[]
  widths?: number[]
  themes?: string[]
  inferred?: boolean
}

/**
 * A request against the app under test (#378): a method, a path on the booted
 * app or below the profile's target, and matchers on the status, headers and
 * JSON body that code decides. A plan never names a host.
 */
export interface HttpCheck extends HttpCheckFields {
  kind: 'http'
  name: string
  inferred?: boolean
}

export type PlanCheck = PrTemplateCheck | CommandCheck | FlowCheck | VisualCheck | MailCheck | (SmsCheck & { inferred?: boolean }) | ToolCheck | A11yCheck | HttpCheck

export interface PlannedCriterion {
  id: string
  text: string
  checks: PlanCheck[]
  /**
   * True when the checks mutate shared state of the app, so the criterion
   * runs against an app instance of its own instead of the run's shared one
   * (#48). The plan carries the declaration so a sharded run keeps every
   * criterion's verdict what a serial run would have decided.
   */
  isolated?: boolean
  /**
   * The app this criterion is checked against, named after the plan's
   * `profiles`. A plan that names its profiles must name one on every
   * criterion, or nothing runs (#55); a plan that names no profiles
   * cannot name one on any criterion, because the single-profile run
   * would silently ignore it.
   */
  profile?: string
  /**
   * Why the checks are not of the proof type the criterion's text names
   * (#423): a criterion tagged (http) planned with a suite because only a
   * signed-in request could show it, say. The planner writes it; the plan
   * step refuses an (http) criterion with no http check and no proofNote.
   */
  proofNote?: string
}

export interface UnplannableCriterion {
  id: string
  text: string
  unplannable: string
  /**
   * Why no check can show it (#546): a class no pull request run can reach
   * (`ci`, `release`, `deployment`, `after-merge`, `process`), or `gap` for
   * one a pull request run could check that this plan cannot. Absent is a
   * gap: a plan written before classes were, or a criterion code marked
   * unplannable. It changes how the criterion is named and counted, never
   * its outcome, which is unverified.
   */
  unplannableClass?: UnplannableClass
  profile?: string
}

export type PlanCriterion = PlannedCriterion | UnplannableCriterion

/**
 * The apps a plan is planned against (#55). The paths are repo-relative
 * directories under `.qa/`, so the same plan runs wherever the repository is.
 */
export interface PlanProfileRef {
  name: string
  path: string
}

export interface Plan {
  schemaVersion: string
  criteria: PlanCriterion[]
  /**
   * The apps the plan is planned against, named and repo-relative (#55). When
   * it is present, every criterion names the app it is checked against, and
   * `qare run --plan` builds one run that checks them all and reports them in
   * one comment.
   */
  profiles?: PlanProfileRef[]
  /**
   * What the planning model spent on this plan (#51), summed over every
   * attempt the planner made, including the ones whose answer was rejected:
   * a rejected answer cost tokens the same as an accepted one. Absent when
   * the plan was made without a model.
   */
  usage?: ModelUsage
  /**
   * Where planning time went (#418): each batch's criteria, how it ended,
   * how long its turns took and how many model turns they were, its
   * correction round included. Absent when the plan was made without a model.
   */
  timing?: PlanBatchTiming[]
  /**
   * Which profile the plan read (#431): `checkout` for the profile beside the
   * plan step (in the pipeline, the base revision's), `pull-request` for the
   * pull request's own, read as data because the base revision has none, and
   * `none` when the profile named could not be read. Absent when the plan was
   * made without naming a profile.
   */
  profileSource?: PlanProfileSource
  /**
   * The profile the plan read asks to explore the base app, and the base
   * revision has no profile, so there was no base app to explore (#413).
   * Present only then, so the comment can say exploration did not run.
   */
  exploreSkipped?: true
}

export type PlanProfileSource = 'checkout' | 'pull-request' | 'none'

/** One batch's share of planning time (#418). */
export interface PlanBatchTiming {
  criteria: string[]
  outcome: 'planned' | 'failed'
  durationMs: number
  turns: number
}

function parseTiming(value: unknown): PlanBatchTiming[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) fail('timing', 'timing must be an array of batches, each with criteria, outcome, durationMs and turns')
  return value.map((entry, index) => {
    const base = `timing[${index}]`
    if (!isRecord(entry)) fail(base, `${base} must be an object with criteria, outcome, durationMs and turns`)
    if (!Array.isArray(entry.criteria) || !entry.criteria.every((id) => typeof id === 'string'))
      fail(`${base}.criteria`, `${base}.criteria must be an array of criterion ids`)
    if (entry.outcome !== 'planned' && entry.outcome !== 'failed') fail(`${base}.outcome`, `${base}.outcome must be "planned" or "failed"`)
    for (const field of ['durationMs', 'turns'] as const) {
      const number = entry[field]
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) fail(`${base}.${field}`, `${base}.${field} must be a whole number, zero or more`)
    }
    return { criteria: [...(entry.criteria as string[])], outcome: entry.outcome, durationMs: entry.durationMs as number, turns: entry.turns as number }
  })
}

export const PLAN_PROFILE_SOURCES: readonly PlanProfileSource[] = ['checkout', 'pull-request', 'none']

const CHECK_KINDS: CheckKind[] = ['pr-template', 'command', 'flow', 'visual', 'mail', 'sms', 'tool', 'a11y', 'http']

/** The widest viewport a visual check captures at (#143): wider is a typo, not a screen. */
export const MAX_VISUAL_WIDTH = 10000

export class PlanValidationError extends Error {
  readonly field: string

  constructor(field: string, message: string) {
    super(`${field}: ${message}`)
    this.name = 'PlanValidationError'
    this.field = field
  }
}

function fail(field: string, message: string): never {
  throw new PlanValidationError(field, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown, field: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '')
    fail(field, `${label} must be a non-empty string`)
  return value
}

function stringArray(value: unknown, field: string, label: string): string[] {
  if (!Array.isArray(value)) fail(field, `${label} must be an array of strings`)
  return value.map((entry, index) =>
    nonEmptyString(entry, `${field}[${index}]`, `${label} entry`),
  )
}

function numberArray(value: unknown, field: string, label: string): number[] {
  if (!Array.isArray(value)) fail(field, `${label} must be an array of numbers`)
  return value.map((entry, index) => {
    if (typeof entry !== 'number' || !Number.isFinite(entry))
      fail(`${field}[${index}]`, `${label} entry must be a number`)
    return entry
  })
}

export function loadPlan(text: string, extraFlowActions: readonly string[] = [], driver?: FlowDriverCapabilities): Plan {
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch (error) {
    throw new PlanValidationError(
      'json',
      `plan.json is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  return parsePlan(input, extraFlowActions, driver)
}

export function parsePlan(input: unknown, extraFlowActions: readonly string[] = [], driver?: FlowDriverCapabilities): Plan {
  const plan = parseLoose(input, extraFlowActions)
  if (driver !== undefined) rejectUndeclaredActions(plan, driver)
  return plan
}

function parseLoose(input: unknown, extraFlowActions: readonly string[]): Plan {
  if (!isRecord(input)) fail('plan', 'plan.json must be a JSON object')

  const { schemaVersion } = input
  if (typeof schemaVersion !== 'string')
    fail('schemaVersion', `plan.json must carry a schemaVersion string (this loader understands "${PLAN_SCHEMA_VERSION}")`)
  if (schemaVersion !== PLAN_SCHEMA_VERSION)
    fail('schemaVersion', `unknown schemaVersion "${schemaVersion}" (this loader understands "${PLAN_SCHEMA_VERSION}")`)

  if (!Array.isArray(input.criteria)) fail('criteria', 'plan.json must carry a criteria array')
  if (input.criteria.length === 0)
    fail('criteria', 'plan is empty: no criterion was planned, and an empty plan passes nothing, so it fails closed')

  const profiles = input.profiles === undefined ? undefined : parseProfiles(input.profiles)
  const criteria = input.criteria.map((entry, index) => parseCriterion(entry, index, extraFlowActions, profiles))
  if (profiles !== undefined) {
    for (const [index, criterion] of criteria.entries()) {
      if (criterion.profile === undefined)
        fail(`criteria[${index}]`, `criterion "${criterion.id}" names no profile; a plan that names its profiles checks every criterion against the app it names`)
    }
  }
  const usage = parseUsage(input.usage)
  const timing = parseTiming(input.timing)
  const profileSource = parseProfileSource(input.profileSource)
  if (input.exploreSkipped !== undefined && input.exploreSkipped !== true)
    fail('exploreSkipped', 'exploreSkipped is true when present: it says only that exploration did not run because the base has no profile')
  return {
    schemaVersion,
    criteria,
    ...(profiles === undefined ? {} : { profiles }),
    ...(usage === undefined ? {} : { usage }),
    ...(timing === undefined ? {} : { timing }),
    ...(profileSource === undefined ? {} : { profileSource }),
    ...(input.exploreSkipped === true ? { exploreSkipped: true as const } : {}),
  }
}

/** Which profile the plan read (#431), optional, so a plan made before it was recorded still loads. */
export function parseProfileSource(value: unknown, field = 'profileSource'): PlanProfileSource | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !PLAN_PROFILE_SOURCES.includes(value as PlanProfileSource))
    fail(field, `${field} must be one of ${PLAN_PROFILE_SOURCES.map((source) => JSON.stringify(source)).join(', ')}`)
  return value as PlanProfileSource
}

/** The planning model's spend, optional, so an old plan without it still loads (#51). */
function parseUsage(value: unknown): ModelUsage | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as Record<string, unknown>).inputTokens !== 'number' ||
    typeof (value as Record<string, unknown>).outputTokens !== 'number'
  )
    fail('usage', 'usage must be a JSON object with inputTokens and outputTokens numbers')
  const usage = value as { inputTokens: number; outputTokens: number }
  requireCountable('usage.inputTokens', usage.inputTokens)
  requireCountable('usage.outputTokens', usage.outputTokens)
  return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
}

/** A token count is a count: finite, and at least zero as the schema says. */
function requireCountable(field: string, count: number): void {
  if (!Number.isFinite(count) || count < 0) fail(field, `${field} must be a number of at least 0, not ${JSON.stringify(count)}`)
}

function parseProfiles(value: unknown): PlanProfileRef[] {
  if (!Array.isArray(value)) fail('profiles', 'profiles must be an array of { name, path }')
  if (value.length === 0) fail('profiles', 'profiles is empty: a plan that names its profiles names at least one app')
  const seen = new Set<string>()
  const profiles = value.map((entry, index) => {
    const base = `profiles[${index}]`
    if (!isRecord(entry)) fail(base, 'a planned profile must be a JSON object with a name and a path')
    const name = nonEmptyString(entry.name, `${base}.name`, 'name')
    if (name.includes(':'))
      fail(`${base}.name`, `profile name "${name}" contains ":"; ":" is reserved for namespace prefixes, so it cannot appear in a profile name`)
    if (isUnsafeProfileName(name))
      fail(`${base}.name`, `profile name ${JSON.stringify(name)} must not contain path separators, ".." or control characters; profile names become evidence file names`)
    if (name === DEFAULT_PROFILE_NAME)
      fail(
        `${base}.name`,
        `a planned profile cannot be called ${DEFAULT_PROFILE_NAME}: the name is reserved for the single root profile, so a plan naming default is a layout nobody can select from`,
      )
    if (seen.has(name)) fail(`${base}.name`, `two planned profiles are named ${JSON.stringify(name)}; a plan names each app once`)
    seen.add(name)
    const path = nonEmptyString(entry.path, `${base}.path`, 'path')
    if (path.includes('\\')) fail(`${base}.path`, `profile path ${JSON.stringify(path)} must use "/" as its separator; a git diff path never carries a backslash`)
    if (path.startsWith('/')) fail(`${base}.path`, `profile path ${JSON.stringify(path)} must be repo-relative, not absolute`)
    if (path.split('/').includes('..'))
      fail(`${base}.path`, `profile path ${JSON.stringify(path)} climbs out of the repository (".." is not allowed)`)
    if (path !== '.' && path.split('/').includes('.'))
      fail(`${base}.path`, `profile path ${JSON.stringify(path)} carries a "." segment, which no git diff path can match (write the path without it)`)
    // The plan's profiles are re-read by judge and redact from the .qa root
    // the run publishes (#55), so a plan selects its apps from the named
    // directories of that root and nothing else.
    if (path !== `.qa/${name}`)
      fail(`${base}.path`, `planned profile path ${JSON.stringify(path)} must be ${JSON.stringify(`.qa/${name}`)}: judge and redact re-read every named profile from the .qa root the run publishes, so a plan selects its apps from the named directories of .qa`)
    return { name, path }
  })
  return profiles
}

function parseCriterion(value: unknown, index: number, extraFlowActions: readonly string[], profiles?: PlanProfileRef[]): PlanCriterion {
  const base = `criteria[${index}]`
  if (!isRecord(value)) fail(base, 'criterion must be a JSON object')

  const id = nonEmptyString(value.id, `${base}.id`, 'id')
  const text = nonEmptyString(value.text, `${base}.text`, 'text')
  let profile: string | undefined
  if (value.profile !== undefined) {
    profile = nonEmptyString(value.profile, `${base}.profile`, 'profile')
    if (profiles === undefined)
      fail(`${base}.profile`, `criterion "${id}" names ${JSON.stringify(profile)}, but the plan names no profiles; a criterion is checked against one of the apps the plan names, so a plan that routes a criterion must name its profiles`)
    else if (!profiles.some((planned) => planned.name === profile))
      fail(`${base}.profile`, `criterion "${id}" names ${JSON.stringify(profile)}, which the plan does not plan; a criterion is checked against one of the apps the plan names`)
  }

  const hasChecks = value.checks !== undefined
  const hasUnplannable = value.unplannable !== undefined
  if (!hasChecks && !hasUnplannable)
    fail(base, `criterion "${id}" maps to no checks; carry a checks array or an unplannable reason`)
  if (hasChecks && hasUnplannable)
    fail(base, `criterion "${id}" carries both checks and unplannable; a criterion is planned or unplannable, not both`)
  if (hasUnplannable && value.proofNote !== undefined)
    fail(`${base}.proofNote`, `criterion "${id}" is unplannable, so it has no checks for a proofNote to explain; its unplannable reason says why`)
  if (!hasUnplannable && value.unplannableClass !== undefined)
    fail(`${base}.unplannableClass`, `criterion "${id}" has checks, and only an unplannable criterion carries an unplannableClass`)
  if (value.unplannableClass !== undefined && !isUnplannableClass(value.unplannableClass))
    fail(
      `${base}.unplannableClass`,
      `criterion "${id}" is unplannable as ${JSON.stringify(value.unplannableClass)}, and an unplannableClass is one of ${UNPLANNABLE_CLASSES.join(', ')}`,
    )
  if (hasUnplannable)
    return {
      id,
      text,
      unplannable: nonEmptyString(value.unplannable, `${base}.unplannable`, 'unplannable reason'),
      ...(isUnplannableClass(value.unplannableClass) ? { unplannableClass: value.unplannableClass } : {}),
      ...(profile === undefined ? {} : { profile }),
    }

  if (!Array.isArray(value.checks)) fail(`${base}.checks`, 'checks must be an array')
  if (value.checks.length === 0)
    fail(`${base}.checks`, `criterion "${id}" maps to zero checks; carry at least one check or mark the criterion unplannable`)
  if (value.isolated !== undefined && typeof value.isolated !== 'boolean')
    fail(`${base}.isolated`, 'isolated must be a boolean')

  return {
    id,
    text,
    checks: value.checks.map((check, checkIndex) => parseCheck(check, `${base}.checks[${checkIndex}]`, extraFlowActions)),
    ...(value.isolated === undefined ? {} : { isolated: value.isolated as boolean }),
    ...(profile === undefined ? {} : { profile }),
    ...(value.proofNote === undefined ? {} : { proofNote: nonEmptyString(value.proofNote, `${base}.proofNote`, 'proofNote') }),
  }
}

/**
 * The widths and themes a browser check names (#143, #149). Both become
 * evidence file names, so a width is a whole number of pixels and a theme
 * carries nothing a file name may not.
 */
function parseViewports(value: Record<string, unknown>, base: string): { widths?: number[]; themes?: string[] } {
  const widths = value.widths === undefined ? undefined : numberArray(value.widths, `${base}.widths`, 'widths')
  const themes = value.themes === undefined ? undefined : stringArray(value.themes, `${base}.themes`, 'themes')
  if (widths !== undefined)
    for (const [index, width] of widths.entries())
      if (!Number.isInteger(width) || width < 1 || width > MAX_VISUAL_WIDTH)
        fail(`${base}.widths[${index}]`, `width ${JSON.stringify(width)} must be a whole number of pixels between 1 and ${MAX_VISUAL_WIDTH}; a width is the viewport a screenshot is taken at`)
  if (themes !== undefined)
    for (const [index, theme] of themes.entries())
      if (/[/\\]|\.\.|[\x00-\x1f\x7f]/.test(theme))
        fail(
          `${base}.themes[${index}]`,
          `theme ${JSON.stringify(theme)} must not contain path separators, ".." or control characters; themes become evidence file names`,
        )
  return { ...(widths === undefined ? {} : { widths }), ...(themes === undefined ? {} : { themes }) }
}

function parseCheck(value: unknown, base: string, extraFlowActions: readonly string[]): PlanCheck {
  if (!isRecord(value)) fail(base, 'check must be a JSON object')

  const kind = value.kind
  if (typeof kind !== 'string' || !CHECK_KINDS.includes(kind as CheckKind))
    fail(`${base}.kind`, `unknown check kind ${JSON.stringify(kind)} (expected "pr-template", "command", "flow", "visual", "mail", "sms", "tool", "a11y" or "http")`)
  const name = nonEmptyString(value.name, `${base}.name`, 'name')
  const inferred = parseInferred(value.inferred, `${base}.inferred`)

  switch (kind as CheckKind) {
    case 'pr-template': {
      for (const key of Object.keys(value)) {
        if (!['kind', 'name', 'inferred'].includes(key)) fail(base + '.' + key, 'pr-template takes only a name and optional inferred flag')
      }
      return finish({ kind: 'pr-template', name }, inferred)
    }
    case 'command': {
      const command = nonEmptyString(value.command, `${base}.command`, 'command')
      return finish({ kind: 'command', name, command }, inferred)
    }
    case 'flow': {
      const hasSuite = value.suite !== undefined
      const hasActions = value.actions !== undefined
      if (!hasSuite && !hasActions)
        fail(`${base}.suite`, 'flow check needs a suite (an existing suite name) or actions (a fixed action set)')
      if (hasSuite && hasActions)
        fail(`${base}.suite`, 'flow check carries both suite and actions; a flow check is one or the other')
      if (value.filter !== undefined && !hasSuite)
        fail(`${base}.filter`, 'a filter names the test a suite runs, so only a flow check that names a suite carries one')
      if (hasSuite) {
        const suite = nonEmptyString(value.suite, `${base}.suite`, 'suite')
        const filter = parseSuiteFilter(value.filter, `${base}.filter`)
        return finish({ kind: 'flow', name, suite, ...(filter === undefined ? {} : { filter }) }, inferred)
      }
      const actions = parseCheckActions(value, base, extraFlowActions)
      return finish({ kind: 'flow', name, actions }, inferred)
    }
    case 'visual': {
      const screenshot = nonEmptyString(value.screenshot, `${base}.screenshot`, 'screenshot')
      const url = value.url === undefined ? undefined : nonEmptyString(value.url, `${base}.url`, 'url')
      const { widths, themes } = parseViewports(value, base)
      return finish({ kind: 'visual', name, screenshot, ...(url !== undefined ? { url } : {}), ...(widths !== undefined ? { widths } : {}), ...(themes !== undefined ? { themes } : {}) }, inferred)
    }
    case 'a11y': {
      // The page is named, or driven to: a check that carried both would
      // leave it to the runner to guess which one the plan meant (#149).
      if (value.url !== undefined && value.actions !== undefined)
        fail(`${base}.url`, 'an a11y check names its page by url or drives to it with actions, not both')
      const url = value.url === undefined ? undefined : nonEmptyString(value.url, `${base}.url`, 'url')
      const actions = value.actions === undefined ? undefined : parseCheckActions(value, base, extraFlowActions)
      const { widths, themes } = parseViewports(value, base)
      return finish(
        {
          kind: 'a11y',
          name,
          ...(url !== undefined ? { url } : {}),
          ...(actions !== undefined ? { actions } : {}),
          ...(widths !== undefined ? { widths } : {}),
          ...(themes !== undefined ? { themes } : {}),
        },
        inferred,
      )
    }
    case 'sms':
      return finish(parseSmsCheck(value, base, fail, true), inferred)
    case 'mail': {
      const address = nonEmptyString(value.address, `${base}.address`, 'address')
      const from = value.from === undefined ? undefined : nonEmptyString(value.from, `${base}.from`, 'from')
      const subject = value.subject === undefined ? undefined : nonEmptyString(value.subject, `${base}.subject`, 'subject')
      const body = value.body === undefined ? undefined : nonEmptyString(value.body, `${base}.body`, 'body')
      const timeoutMs = value.timeoutMs === undefined ? undefined : parseTimeoutMs(value.timeoutMs, `${base}.timeoutMs`)
      const singleUse = value.singleUse === undefined ? undefined : parseSingleUse(value.singleUse, `${base}.singleUse`)
      const code = parseCode(value.code, `${base}.code`)
      const delivery = parseMailDelivery(value, base, (field, message) => fail(field, message))
      return finish(
        {
          kind: 'mail',
          ...delivery,
          name,
          address,
          ...(from !== undefined ? { from } : {}),
          ...(subject !== undefined ? { subject } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(singleUse !== undefined ? { singleUse } : {}),
          ...(code !== undefined ? { code } : {}),
        },
        inferred,
      )
    }
    case 'http':
      return finish({ kind: 'http', name, ...parseHttpFields(value, base, fail) }, inferred)
    case 'tool': {
      const tool = nonEmptyString(value.tool, `${base}.tool`, 'tool name')
      const args = parseToolArgs(value.args, `${base}.args`)
      const assert = parseToolAssertions(value.assert, `${base}.assert`)
      const timeoutMs = value.timeoutMs === undefined ? undefined : parseTimeoutMs(value.timeoutMs, `${base}.timeoutMs`)
      return finish(
        {
          kind: 'tool',
          name,
          tool,
          ...(args === undefined ? {} : { args }),
          assert,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
        inferred,
      )
    }
  }
}

/**
 * A tool check's arguments and its matchers carry user-authored strings, so
 * both are shallow records of strings: anything else is refused where the
 * plan loads, never interpreted downstream (#94).
 */
export function parseToolArgs(value: unknown, base: string): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail(base, 'args must be an object of string values')
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, nonEmptyString(entry, `${base}.${key}`, 'argument value')]))
}

export function parseToolAssertions(value: unknown, base: string): ToolAssertion[] {
  if (!Array.isArray(value) || value.length === 0)
    fail(base, 'a tool check asserts nothing unless the plan names explicit matchers on the result; nothing is judged by a model')
  return value.map((entry, index) => {
    const assertionBase = `${base}[${index}]`
    if (!isRecord(entry)) fail(assertionBase, 'an assertion must be an object with a path and a matcher')
    const path = entry.path === undefined ? undefined : nonEmptyString(entry.path, `${assertionBase}.path`, 'result path')
    const matchers = ['equals', 'contains', 'matches', 'exists'].filter((matcher) => entry[matcher] !== undefined)
    if (matchers.length === 0)
      fail(assertionBase, 'an assertion names a matcher: equals, contains, matches or exists; a result is never handed to a model to judge')
    if (matchers.length > 1) fail(assertionBase, `an assertion carries one matcher, not several (${matchers.join(', ')})`)
    const matcher = matchers[0] ?? fail(assertionBase, 'an assertion names a matcher: equals, contains, matches or exists; a result is never handed to a model to judge')
    const matched = entry[matcher]
    if (matcher === 'contains' || matcher === 'matches') {
      if (typeof matched !== 'string' || matched === '') fail(`${assertionBase}.${matcher}`, `${assertionBase}.${matcher} must be a non-empty string`)
    }
    if (matcher === 'exists' && typeof matched !== 'boolean')
      fail(`${assertionBase}.exists`, `${assertionBase}.exists must be a boolean`)
    if (matcher === 'matches') {
      try {
        new RegExp(matched as string)
      } catch (error) {
        fail(`${assertionBase}.matches`, `${assertionBase}.matches is not a valid pattern (${error instanceof Error ? error.message : String(error)})`)
      }
    }
    return { ...(path === undefined ? {} : { path }), [matcher]: entry[matcher] } as ToolAssertion
  })
}

export function parseCheckActions(check: Record<string, unknown>, base: string, extra: readonly string[] = []): FlowActionStep[] {
  const actions = parseFlowActions(check.actions, `${base}.actions`, extra)
  if (actions.some(({ action }) => action === 'password' || action === 'totp' || action === 'backupCode'))
    requireExecute(check.step, base, fail)
  return actions
}

/**
 * Flow actions are typed, not free-form strings (#121): a plan whose actions
 * are instructions a human improvises is rejected here, where it loads, so
 * nothing downstream is left to interpret them.
 */
export function parseFlowActions(value: unknown, base: string, extraFlowActions: readonly string[] = []): FlowActionStep[] {
  if (!Array.isArray(value)) fail(base, 'actions must be an array of typed actions')
  const actions = value.map((entry, index) => parseFlowAction(entry, `${base}[${index}]`, extraFlowActions))
  // An absence read off a page nothing was seen on yet holds for a page still
  // rendering (#503): it follows an assertion that the page shows something,
  // with nothing that acts on the page between them.
  let seen = false
  for (const [index, action] of actions.entries()) {
    if (POSITIVE_ASSERTIONS.includes(action.action)) seen = true
    else if (action.action === 'assertAbsent' && !seen)
      fail(
        `${base}[${index}]`,
        'an assertAbsent follows an assertion that the page shows something (assertText, assertElement, assertOrder or waitFor), with nothing that acts on the page between them: a page that has not rendered holds no text at all',
      )
    else if (action.action !== 'assertAbsent' && action.action !== 'assertUrl' && action.action !== 'capture') seen = false
  }
  return actions
}

/** The assertions that show the page has rendered something (#503). */
const POSITIVE_ASSERTIONS: readonly string[] = ['assertText', 'assertElement', 'assertOrder', 'waitFor']

export const FLOW_ACTION_KINDS = [
  'open',
  'type',
  'click',
  'choose',
  'waitFor',
  'assertText',
  'assertElement',
  'assertUrl',
  'assertOrder',
  'assertAbsent',
  'capture',
  'totp',
  'backupCode',
  'password',
] as const

/**
 * A plan naming an action the target driver lacks is rejected here, where it
 * loads, with the action and the driver named (#70): nothing downstream gets
 * to boot and fail halfway through.
 */
function rejectUndeclaredActions(plan: Plan, driver: FlowDriverCapabilities): void {
  const unserved = undeclaredCheckKinds(driver)
  for (const [criterionIndex, criterion] of plan.criteria.entries()) {
    if ('unplannable' in criterion) continue
    for (const [checkIndex, check] of criterion.checks.entries()) {
      const base = `criteria[${criterionIndex}].checks[${checkIndex}]`
      // A check kind that needs a seam the driver does not have is refused
      // the same way an action is (#72): here, not halfway through a run.
      if (unserved.includes(check.kind))
        fail(`${base}.kind`, `a ${check.kind} check is not one the ${driver.name} driver declares, so the plan cannot run against it`)
      if ((check.kind !== 'flow' && check.kind !== 'a11y') || check.actions === undefined) continue
      for (const [actionIndex, action] of check.actions.entries()) {
        if (!driver.actions.includes(action.action)) {
          fail(
            `${base}.actions[${actionIndex}].action`,
            `flow action ${JSON.stringify(action.action)} is not one of the actions the ${driver.name} driver declares, so the plan cannot run against it (declared: ${driver.actions.map((k) => JSON.stringify(k)).join(', ')})`,
          )
        }
      }
    }
  }
}

function parseFlowAction(value: unknown, base: string, extraFlowActions: readonly string[] = []): FlowActionStep {
  if (!isRecord(value)) fail(base, 'a flow action must be an object, not a free-form string')
  const kind = value.action
  if (kind === 'password' || kind === 'totp' || kind === 'backupCode') requireExecute(value.step, base, fail)
  if (typeof kind !== 'string' || (!FLOW_ACTION_KINDS.includes(kind as 'open') && !extraFlowActions.includes(kind))) {
    const expected = [...FLOW_ACTION_KINDS, ...extraFlowActions.filter((extra) => !FLOW_ACTION_KINDS.includes(extra as 'open'))]
      .map((k) => `"${k}"`)
      .join(', ')
    fail(`${base}.action`, `unknown flow action ${JSON.stringify(kind)} (expected ${expected})`)
  }
  if (!FLOW_ACTION_KINDS.includes(kind as 'open') && extraFlowActions.includes(kind)) {
    // A kind the change under review introduces, so this loader — running at
    // the base revision — has no strict shape for it, and the plan it writes
    // is carried to the head revision's run, whose loader knows its own
    // vocabulary and is the authority for the shape. The cast is the seam:
    // every kind this revision knows is validated strictly below.
    return { ...value, action: kind } as unknown as FlowActionStep
  }
  switch (kind) {
    case 'open': {
      const url = nonEmptyString(value.url, `${base}.url`, 'url')
      return { action: 'open', url }
    }
    case 'type': {
      const element = parseFlowElement(value.element, `${base}.element`)
      const actionValue = nonEmptyString(value.value, `${base}.value`, 'typed value')
      return { action: 'type', element, value: actionValue }
    }
    case 'click': {
      const element = parseFlowElement(value.element, `${base}.element`)
      return { action: 'click', element }
    }
    case 'choose': {
      const element = parseFlowElement(value.element, `${base}.element`)
      const actionValue = nonEmptyString(value.value, `${base}.value`, 'chosen option')
      return { action: 'choose', element, value: actionValue }
    }
    case 'waitFor': {
      const element = parseFlowElement(value.element, `${base}.element`)
      return { action: 'waitFor', element }
    }
    case 'assertText': {
      const text = nonEmptyString(value.text, `${base}.text`, 'asserted text')
      return { action: 'assertText', text }
    }
    case 'assertElement': {
      const element = parseFlowElement(value.element, `${base}.element`)
      return { action: 'assertElement', element }
    }
    case 'assertUrl': {
      // The path a page is at, and the query parameters named beside it
      // (#430): each held apart, so the harness compares them in code.
      const path = nonEmptyString(value.path, `${base}.path`, 'asserted path')
      if (!path.startsWith('/'))
        fail(`${base}.path`, `an asserted path starts with /: the path on the app the page is at, not ${JSON.stringify(path)}`)
      if (path.includes('?')) fail(`${base}.path`, 'an asserted path carries no query: name the query parameters in "query" beside it')
      if (path.includes('#')) fail(`${base}.path`, 'an asserted path carries no fragment: the browser never sends one, so where the page landed does not show it')
      if (value.query === undefined) return { action: 'assertUrl', path }
      if (!isRecord(value.query) || Object.keys(value.query).length === 0)
        fail(`${base}.query`, 'query names each parameter the page must carry and its value: {"tab":"billing"}')
      // Built as own entries, so a parameter named like an object's own
      // property (__proto__) is held as a parameter, never dropped.
      const query: Record<string, string> = Object.fromEntries(
        Object.entries(value.query).map(([name, held]) => {
          if (typeof held !== 'string') fail(`${base}.query.${name}`, `the query parameter ${name} must be a string`)
          return [name, held]
        }),
      )
      return { action: 'assertUrl', path, query }
    }
    case 'assertOrder': {
      // Where named items of one role sit (#498): each part held apart, so
      // the harness reads the order from the snapshot in code.
      const role = nonEmptyString(value.role, `${base}.role`, 'role of the ordered items')
      if (!Array.isArray(value.names) || value.names.length === 0)
        fail(`${base}.names`, 'names lists the accessible names of the items, in the order the page must show them: ["first", "second"]')
      const names = value.names.map((name, index) => nonEmptyString(name, `${base}.names[${index}]`, 'item name'))
      const repeated = names.find((name, index) => names.indexOf(name) !== index)
      if (repeated !== undefined) fail(`${base}.names`, `names lists ${JSON.stringify(repeated)} more than once, and one item holds one place`)
      let position: number | undefined
      if (value.position !== undefined) {
        if (typeof value.position !== 'number' || !Number.isSafeInteger(value.position) || value.position < 1)
          fail(`${base}.position`, 'position is the place of the first name among the items, a whole number from 1')
        position = value.position
      }
      if (names.length < 2 && position === undefined)
        fail(`${base}.names`, 'an order needs two names, or a position for one: {"names":["third"],"position":3}')
      let within: { role: string; name: string } | undefined
      if (value.within !== undefined) {
        // A container is found in the snapshot by role and name, which holds no test id.
        if (!isRecord(value.within) || value.within.testId !== undefined || value.within.role === undefined || value.within.name === undefined)
          fail(`${base}.within`, 'within names the container by role and accessible name: {"role":"table","name":"Tasks"}')
        within = {
          role: nonEmptyString(value.within.role, `${base}.within.role`, 'container role'),
          name: nonEmptyString(value.within.name, `${base}.within.name`, 'container name'),
        }
      }
      return { action: 'assertOrder', role, names, ...(within === undefined ? {} : { within }), ...(position === undefined ? {} : { position }) }
    }
    case 'assertAbsent': {
      // A text no node of the page holds (#503), of one role or of any.
      const text = nonEmptyString(value.text, `${base}.text`, 'text that must not be on the page')
      const role = value.role === undefined ? undefined : nonEmptyString(value.role, `${base}.role`, 'role of the nodes the text must not be in')
      return { action: 'assertAbsent', text, ...(role === undefined ? {} : { role }) }
    }
    case 'capture':
      return { action: 'capture' }
    case 'totp': {
      // The element only: the code comes from the profile's seeded secret at
      // run time, so no plan carries a secret or a code (#64).
      const element = parseFlowElement(value.element, `${base}.element`)
      return { action: 'totp', element }
    }
    case 'backupCode': {
      const element = parseFlowElement(value.element, `${base}.element`)
      return { action: 'backupCode', element }
    }
    case 'password': {
      // The element only: the password is the login fixture's, typed at run
      // time, so no plan carries it (#488).
      const element = parseFlowElement(value.element, `${base}.element`)
      return { action: 'password', element }
    }
    default:
      throw new Error(`unreachable: ${String(kind)} was validated against the vocabulary above`)
  }
}

function parseFlowElement(value: unknown, base: string): FlowElement {
  if (!isRecord(value)) fail(base, 'an element reference must be an object: {"role":...,"name":...} or {"testId":...}')
  const hasRole = value.role !== undefined
  const hasName = value.name !== undefined
  const hasTestId = value.testId !== undefined
  if (hasTestId) {
    if (hasRole || hasName)
      fail(base, 'an element reference is a test id or a role with its accessible name, not both')
    if (value.at !== undefined) fail(`${base}.at`, 'a test-id reference carries no snapshot path: a test id needs no repair')
    if (value.page !== undefined) fail(`${base}.page`, 'a test-id reference names no explored page: a snapshot shows roles and names, never a test id')
    if (value.renamedFrom !== undefined) fail(`${base}.renamedFrom`, 'a test-id reference names no label it was renamed from: a test id is no label')
    if (value.added !== undefined) fail(`${base}.added`, 'a test-id reference is never one the change adds: name the control by its role and the label the change gives it')
    return { testId: nonEmptyString(value.testId, `${base}.testId`, 'test id') }
  }
  if (!hasRole || !hasName)
    fail(base, 'an element reference names a role with its accessible name, or a test id')
  const role = nonEmptyString(value.role, `${base}.role`, 'role')
  const name = nonEmptyString(value.name, `${base}.name`, 'accessible name')
  // The path the element sat at in the snapshot the plan was shown (#83): the
  // one reference locator repair can compare an identity against. Optional,
  // and only the shape the normalised snapshot itself produces.
  const at =
    value.at === undefined
      ? undefined
      : isSnapshotPath(value.at)
        ? value.at
        : fail(
            `${base}.at`,
            'a snapshot path starts at document and walks roles, quoted accessible names and occurrence indexes: document/main/region "Billing"/button "Save"[2]',
          )
  // The path ends on the element the reference names: a path whose terminal
  // role or accessible name differs would have the driver reach for an
  // element the reference itself does not name, repairs included.
  if (at !== undefined) {
    const terminal = identityOfPath(at)
    if (terminal.role !== role || terminal.name !== name)
      fail(`${base}.at`, 'a snapshot path ends on the element the reference names: its last role and accessible name must match the role and accessible name beside it')
  }
  // The explored page the element was read from (#377): a path on the app,
  // because the run boots the app on a port of its own.
  const page = value.page === undefined ? undefined : explorePage(value.page, `${base}.page`)
  // The label the explored snapshot showed before the change renamed the
  // control (#504): the plan step holds it to the snapshot and the diff, and
  // the base side reaches the control by it.
  const renamedFrom = value.renamedFrom === undefined ? undefined : nonEmptyString(value.renamedFrom, `${base}.renamedFrom`, 'label it was renamed from')
  if (renamedFrom === name)
    fail(`${base}.renamedFrom`, 'renamedFrom names the label the snapshot showed before the change, so it differs from name, the label the change gives it')
  // A control the change adds (#503): no snapshot of the base showed it, so
  // it has no path there, and it was not renamed from anything.
  if (value.added !== undefined && value.added !== true) fail(`${base}.added`, 'added is true, or left out')
  const added = value.added === true
  if (added && at !== undefined) fail(`${base}.at`, 'an element the change adds carries no snapshot path: no snapshot showed it')
  if (added && renamedFrom !== undefined) fail(`${base}.renamedFrom`, 'an element the change adds was renamed from nothing: say added or renamedFrom, not both')
  return {
    role,
    name,
    ...(at === undefined ? {} : { at }),
    ...(page === undefined ? {} : { page }),
    ...(renamedFrom === undefined ? {} : { renamedFrom }),
    ...(added ? { added: true as const } : {}),
  }
}

const MAX_PAGE_LENGTH = 512

/**
 * A page an element was read from while the planner explored (#377): the
 * path and query of a URL on the app, starting with one `/`, with no space,
 * control character or fragment. Never an origin: the run boots the app on a
 * port of its own, and a page elsewhere is not a page of the app.
 */
export function isExplorePage(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_PAGE_LENGTH &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !/[\s#\x00-\x1f\x7f\\]/.test(value)
  )
}

function explorePage(value: unknown, field: string): string {
  if (!isExplorePage(value))
    fail(field, `an explored page is a path on the app, such as /settings, starting with one "/", at most ${MAX_PAGE_LENGTH} characters, with no space or fragment`)
  return value
}

function parseInferred(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') fail(field, 'inferred must be a boolean')
  return value
}

function parseSingleUse(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') fail(field, 'singleUse must be a boolean')
  return value
}

/**
 * The `code` section of a mail check: a one-time code is extracted from the
 * message body at run time (#64). The pattern is compiled here, so an
 * unusable one is named at load rather than in the middle of a run.
 */
function parseCode(value: unknown, field: string): { pattern?: string } | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail(field, 'code must be a YAML object with an optional pattern')
  const pattern = value.pattern === undefined ? undefined : nonEmptyString(value.pattern, `${field}.pattern`, 'code pattern')
  if (pattern !== undefined) {
    try {
      new RegExp(pattern)
    } catch {
      fail(`${field}.pattern`, `code pattern ${JSON.stringify(pattern)} is not a valid regular expression`)
    }
  }
  return pattern === undefined ? {} : { pattern }
}

function parseTimeoutMs(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    fail(field, 'timeoutMs must be a positive number of milliseconds')
  return value
}

function parseSuiteFilter(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail(field, 'filter must be a string: the test name or path the suite runs')
  const violation = suiteFilterViolation(value)
  if (violation !== undefined) fail(field, violation)
  return value
}

function finish<T extends PlanCheck>(check: T, inferred: boolean | undefined): T {
  return inferred === undefined ? check : { ...check, inferred }
}
