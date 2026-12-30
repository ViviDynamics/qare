import { spawn } from 'node:child_process'
import { companionImages, companionRequests, pinnedImage, type CompanionImage, type ResolveCompanion } from './companions.js'
import { checkDeployment } from './deployment.js'
import { checkPrTemplate } from './pr-template.js'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { a11yConfigOf, asksForAccessibility, type A11yCounts, type ProfileA11y } from './a11y.js'
import { DEFAULT_A11Y_THEME, settleA11y, type A11yContext } from './a11y-run.js'
import { parseDurationMs, shellCharacter } from './duration.js'
import { prepareBaseCheckout, type BaseCheckout, type BaseCheckoutInput, type BaseCheckoutOutcome } from './base-checkout.js'
import { baseImageRef, defaultRunDocker, resolveBaseImage } from './base-image.js'
import { executionLogin, fixtureProblem, withoutFixtures, type FixtureProblems, type LoginValues } from './target-login.js'
import { collectCriterionFiles, criterionCacheKey, FileCheckCache, planFingerprint, profileFingerprint, resolveRefSha } from './cache.js'
import { Artefacts } from './artefacts.js'
import { inspectRunnerSafety, type RunnerSafetyProbes } from './runner-safety.js'
import { detectExecution, runEnvironment, type ExecutionKind } from './environment.js'
import type { RunBoundary } from './vm-boundary.js'
import { composeImages, ImageCollector, type ImageList, type ReadText } from './vm-images.js'
import { bootApp, CANCEL_DOWN_TIMEOUT_MS, captureServiceLogs, clientCellStarter, clientExecutablePath, COMMAND_BOOT_SERVICE, defaultRunCompose, inPlaceBuild, killActiveCompose, serviceFailed, stopApp, type BootOpts, type BootedClient, type ServiceLog, type StackEgress } from './boot.js'
import { removeLiveInstalls } from './provision.js'
import { detectHost, placementProblem, rememberProbes, requirementsOf, unmetReason, unmetRequirements, type HostProbes, type Requirements } from './placement.js'
import { hasMintedProject, isolatedHealthUrl, isolateRun, type RunIsolation } from './isolation.js'
import { matchesStub, mergeVerdicts, type EgressAttempt } from './egress.js'
import { StackEgressLedger, stackEgressVerdict } from './egress-record.js'
import { atBaseLabels, runFlowCheck, runSuiteCheck, undeclaredCheckKinds, type FlowCheckResult, type FlowDriverCapabilities, type FlowPage, type FlowTotpConfig, type FlowTrace, type SuiteCheckOutcome } from './flow.js'
import type { FlowRepairRecord } from './locator.js'
import { flowDriverFor } from './flow-driver.js'
import { applicationPathProblem, electronDisplayProblem, makeElectronFlowSession } from './flow-electron.js'
import { reapLiveCells, type CellProcess, type CellRecord } from './client-cell.js'
import { startCommandCell, type CommandCell, type CommandCellOptions } from './command-cell.js'
import { makePlaywrightFlowSession } from './flow-playwright.js'
import type { BrowserHost } from './stack-egress.js'
import { excerptAround, type PlatformLogEntry } from './platform-log.js'
import { evidenceOf, judgeRun, toBaseSideResults, toSideResults } from './judge.js'
import { JobValidationError, type Job, type JobCheck, type JobCommandCheck, type JobCriterion, type JobFlowCheck, type JobHttpCheck, type JobProfileGroup, type JobProfileRef, type JobToolCheck, type SeveralProfilesJob, type SingleProfileJob } from './job.js'
import type { FlowActionStep } from './plan.js'
import { feedRunLedger } from './ledger-feed.js'
import { FileLedgerStore } from './ledger.js'
import { readSms, withSms, type MessageSourceFactory, type SmsSession } from './sms-run.js'
import { mailReader, mailSourceOf, type DeclaredMailSource, type MailSource } from './mail-source.js'
import { assessDelivery } from './mail-auth.js'
import { extractCode, mailEvidence, recipientsOf, runMailCheck, type MailProof, type ReadMail } from './mailbox.js'
import { connectMcpDriver, connectMcpServer, evaluateToolAssertions, mcpDriverCapabilities, mcpDriverServer, type McpToolResult } from './mcp.js'
import { boundaryPolicyOf, type BoundaryPolicy } from './vm-policy.js'
import { ProfileMissingError, TargetSelectionError, selectTarget, clientExecutableName, isCommandBoot, loadProfile, loginSecrets, pathOnTarget, validateProfileConfig, type ProfileClient, type ProfileCommand, type ReportFormat, type ProfileMcpServer, type ProfileSuite, type ProfileTarget, type QaProfile } from './profile.js'
import { mostlyBinary, renderPieces, splitBinary, type StreamPiece } from './binary-output.js'
import { BUILTIN_REDACTION_RULES, REDACTED, decodeText, redactEvidenceDir, redactResult, redactText, mailEvidenceRules, redactValue, redactionRules, valueRules, type RedactionRule } from './redact.js'
import { BOOT_TAIL_LINES, RESULT_SCHEMA_VERSION, type CriterionBase, type CriterionResult, type RunBase, type RunBaseImage, type RunBootFailure, type RunBootService, type RunEgress, type RunProfileSummary, type RunRepairRecord, type RunResult, type RunVerdict } from './result.js'
import { shardCriteria, type LanePlan } from './shards.js'
import { flowOpenUrl } from './app-address.js'
import { runHttpCheckJob, type HttpCredential } from './http-run.js'
import { runVisualCheckJob, visualPageUrl, type VisualComparison, type VisualContext, type VisualSessionFactory } from './visual-run.js'
import { runSeed, SEED_LOG, unrunnableSeedReason } from './seed.js'
import { mintRunValues, mintedMailAddress, substituteValues, validateRunReferences, validateValueReferences, type RunValues, REFERENCE } from './values.js'
import { suiteFilterViolation } from './suite-filter.js'
import {
  addQuarantineRecord,
  checkFingerprint,
  openQuarantine,
  quarantineCheckName,
  quarantinedRecord,
  saveQuarantine,
  type QuarantineContext,
  type QuarantineRecord,
} from './quarantine.js'

export const DEFAULT_CHECK_TIMEOUT_MS = 60000
const NO_CHECKS_REASON = 'no checks were given for this criterion, so nothing ran'

/**
 * A host port compose can publish and a health URL can name: an integer in
 * 1..65535 (#53).
 */
function hasUsablePort(port: number | undefined): boolean {
  return port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65535
}

/**
 * How a run handles a check that cannot decide (#50): `attempts` bounds how
 * many times a failing check repeats before it is judged, and `quarantine`
 * is the store the run consults before anything runs and persists unstable
 * checks into. One attempt, the default, is today's behavior: every check
 * is judged on what it did the first time.
 */
interface FlakePolicy {
  attempts: number
  quarantine?: QuarantineContext
}

function flakeAttemptsOf(attempts: number | undefined): number {
  if (attempts === undefined) return 1
  if (!Number.isInteger(attempts) || attempts < 1)
    throw new Error(`a flaky check repeats a whole number of times, one or more, not ${JSON.stringify(attempts)}`)
  return attempts
}

async function flakePolicyOf(opts: { flakeAttempts?: number; quarantineDir?: string }): Promise<FlakePolicy> {
  return {
    attempts: flakeAttemptsOf(opts.flakeAttempts),
    ...(opts.quarantineDir === undefined ? {} : { quarantine: await openQuarantine(opts.quarantineDir) }),
  }
}

/**
 * Write the store the run quarantined checks into, after every criterion has
 * run. A store that could not be read stays as it is: the run has already
 * said so on its own error stream, and no check is quarantined by a store the
 * run cannot read.
 */
async function persistQuarantine(policy: FlakePolicy): Promise<void> {
  if (policy.quarantine === undefined) return
  if (policy.quarantine.unreadable !== undefined) {
    console.error(`quarantine skipped: the store at ${policy.quarantine.dir} could not be read (${policy.quarantine.unreadable}), so this run quarantined nothing`)
    return
  }
  await saveQuarantine(policy.quarantine)
}

/** What one attempt of a check decided, evidence already written. */
interface CheckAttempt {
  status: 'passed' | 'failed' | 'unverified'
  reason?: string
}

/** How a check's attempts fold together: unstable means the run quarantines it. */
type AttemptFold =
  | { kind: 'passed' }
  | { kind: 'failed'; reason?: string }
  | { kind: 'unverified'; reason?: string }
  | { kind: 'unstable'; attempts: number }

/**
 * Run a check up to `attempts` times while it keeps failing, then judge it
 * once from what its attempts did (#50). A check that fails and then passes
 * is unstable: it did not decide, and a check that did not decide is what
 * quarantine is for. A check that fails every attempt is a failure, and a
 * check that passes its first attempt is proven and never runs again. An
 * unverified attempt decides nothing, so it is never retried: the reason
 * says what the harness could not do, and the criterion carries it.
 */
async function settleCheck(run: (attempt: number) => Promise<CheckAttempt>, attempts: number): Promise<AttemptFold> {
  let last = await run(0)
  let attemptsRun = 1
  let sawFailure = false
  while (last.status === 'failed' && attemptsRun < attempts) {
    sawFailure = true
    last = await run(attemptsRun)
    attemptsRun += 1
  }
  if (last.status === 'passed') return sawFailure ? { kind: 'unstable', attempts: attemptsRun } : { kind: 'passed' }
  if (last.status === 'failed') return { kind: 'failed', ...(last.reason === undefined ? {} : { reason: last.reason }) }
  return { kind: 'unverified', ...(last.reason === undefined ? {} : { reason: last.reason }) }
}

/**
 * Where the flow check gets its browser: the run hands over a session factory,
 * and tests hand over a fake, so the runner never imports the backend twice (#121).
 * The factory receives the profile's masks (#119), so an injected backend takes
 * them like the playwright one and the action log's masks note stays honest.
 * `outbound` lists every connection the session's page attempted, which a run
 * against a target checks against the hosts the profile declares (#122).
 */
export type FlowSessionFactory = (opts: {
  masks: string[]
  /**
   * Where the browser reaches each stub the profile says it reaches (#454):
   * the session maps each host and port to its address. Absent when the
   * run's stack has no such stub, or was not contained.
   */
  browserHosts?: BrowserHost[]
}) => Promise<{
  capabilities?: FlowDriverCapabilities
  page: FlowPage
  trace?: FlowTrace
  dispose: () => Promise<void>
  outbound?: () => EgressAttempt[]
  /**
   * What the application under test wrote, and which windows it opened and
   * closed, in order (#72). A backend that has it gets a `console.log` in
   * each flow check's evidence, read once the session is disposed so what
   * the application wrote on its way out is in it.
   */
  console?: () => string[]
  /**
   * The same output, each line with the moment it was written (#78). A
   * backend that has it gets a `failure.log` beside the `console.log` of a
   * check that did not pass: the lines from the window around the failure.
   */
  platformLog?: () => PlatformLogEntry[]
  /**
   * What a contained client build reached for, as its cell's gate recorded
   * it (#223). Read once the session is disposed; throws when the record
   * never came back.
   */
  reached?: () => CellRecord
}>

/**
 * The session a client profile's flows run in (#72): the build the profile
 * names, resolved from the repository the run checks, launched fresh for
 * every flow check. Undefined for a profile with no client, which takes the
 * MCP mapping or the browser.
 */
function clientSessionFactory(
  profile: QaProfile,
  repoPath: string,
  opts: Pick<BootOpts, 'clientEnv' | 'clientCell'>,
  execution: ExecutionKind,
  booted?: BootedClient,
  seam?: (executable: string) => FlowSessionFactory,
): FlowSessionFactory | undefined {
  const client = profile.client
  if (client === undefined) return undefined
  // A build the run installed is launched from where it was installed (#75);
  // one the profile names in the checkout is launched in place.
  const executable = booted?.executable ?? clientExecutablePath(client, repoPath)
  if (seam !== undefined) return seam(executable)
  // Contained unless the profile says otherwise (#223): each launch gets a
  // cell of its own, made from the image the run is in, holding the hosts
  // the profile declares.
  const startCell = clientCellStarter(opts.clientCell)
  return async ({ masks }) => {
    // A contained build is launched from a copy of its own directory: the
    // one the run installed it to, or the one its executable is in.
    const contained = client.egress === 'uncontained' ? undefined : booted?.install !== undefined ? { executable, install: booted.install } : await inPlaceBuild(client, repoPath)
    return makeElectronFlowSession({
      executable: contained?.executable ?? executable,
      args: client.args,
      masks,
      ...opts.clientEnv,
      ...(contained === undefined ? {} : { cell: () => startCell({ repoPath, hosts: client.hosts ?? [], install: contained.install }) }),
      // The build is pull request code: on a host it gets the minimal
      // environment a command step gets there, never the host's own (#91).
      environment: execution === 'native' ? 'minimal' : 'inherit',
    })
  }
}

/** What a target run's flow checks need: where relative URLs point, and which hosts they may reach. */
interface FlowTargetContext {
  loginValues?: string[]
  url: string
  hosts: string[]
  /** Undeclared connections found so far; any one of them refuses the run. */
  undeclared: string[]
}

/** What a client run's flow checks record about the build's network (#223). */
interface FlowClientContext {
  /** The build, as the profile names it. */
  executable: string
  /** The hosts the profile declares; empty when it declares none. */
  hosts: string[]
  /** False when the profile opts out with `client.egress: uncontained`. */
  contained: boolean
  /** What the build reached for that the gate refused; any one of them refuses the run. */
  undeclared: string[]
}

function clientContext(client: ProfileClient): FlowClientContext {
  return { executable: clientExecutableName(client), hosts: client.hosts ?? [], contained: client.egress !== 'uncontained', undeclared: [] }
}

/**
 * How a run contains a named command (#224). `request` is the cell's fixed
 * shape, decided once the stack is known: the declared hosts, the app and
 * the network they are reached through. `start` makes one cell, handed the
 * checkout, scratch and name of the command that runs in it. Absent when
 * the profile names no command that runs contained.
 */
interface CommandCellContext {
  request: Omit<CommandCellOptions, 'checkout' | 'scratch' | 'id' | 'image'>
  start: (request: Omit<CommandCellOptions, 'image'>) => Promise<CommandCell>
}

/**
 * The scheme the run reaches its booted app through: the health URL's own, so
 * a cell holding a command reaches an https app the way the run's browser
 * does. Http, when the profile names no health URL to read it from.
 */
function appSchemeOf(profile: QaProfile, values: RunValues): 'http' | 'https' {
  const health = profile.app?.health?.http
  if (health === undefined) return 'http'
  try {
    return new URL(substituteValues(health, values)).protocol.replace(':', '') as 'http' | 'https'
  } catch {
    return 'http'
  }
}

/**
 * What a run declares for the commands it contains (#224): the booted app,
 * every stub's hosts as the compose services that provide them, and the
 * network the gate joins. Undefined when the profile names no command that
 * runs contained, for then nothing asks for a cell.
 */
/** The names a URL's host takes when it means the machine the run itself is on (#224). */
function isLoopbackName(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '::1' || hostname === '::' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
}

function commandCellContextOf(profile: QaProfile, isolation: RunIsolation | undefined, values: RunValues, opts: SideOpts): CommandCellContext | undefined {
  const commands = Object.values(profile.commands ?? {})
  if (commands.length === 0 || commands.every((command) => command.egress === 'uncontained')) return undefined
  const stubs = profile.stubs ?? []
  const map = Object.fromEntries(stubs.flatMap((stub) => stub.hosts.map((host) => [host, stub.provided_by.compose_service])))
  const hosts = [...new Set(stubs.flatMap((stub) => stub.hosts))]
  // The ports the stubs name are the cell's to carry: a command dials a
  // declared host on the port its service answers at, and the shim
  // intercepts the pair by address (#224).
  const stubPorts = [...new Map(stubs.flatMap((stub) => (stub.ports ?? []).flatMap((port) => stub.hosts.map((host) => ({ host, port })))).map((entry) => [`${entry.host}:${entry.port}`, entry] as const)).values()]
  let request: Omit<CommandCellOptions, 'checkout' | 'scratch' | 'id' | 'image'>
  if (isolation !== undefined) {
    // The app is published on the port the run gave it: a command reaches it
    // at localhost, dialled as the compose service that publishes the app,
    // on the port inside the stack the published port leads to. The scheme
    // is the health URL's, not always http: an app that answers over https
    // is dialed as it answers.
    request = { hosts, map, ...(stubPorts.length === 0 ? {} : { stubPorts }), app: { host: 'localhost', port: isolation.port ?? 3000, scheme: appSchemeOf(profile, values) }, composeProject: isolation.project }
  } else if (profile.target !== undefined) {
    // A target is reached as itself: the gate dials it with the egress it
    // has, and carries the port the URL names when it is not the gate's own.
    // The destinations the profile declares the target may reach besides its
    // own host are the cell's to carry too, wildcards and all (#122, #224).
    // A target on the machine's own loopback is the one target the gate
    // cannot carry: the gate runs beside the cell, on the bridge, and no
    // container reaches a loopback but its own (#224).
    const url = new URL(substituteValues(profile.target.url, values))
    if (isLoopbackName(url.hostname))
      throw new Error(
        'a contained command cannot reach a target on the machine\'s own loopback, which the gate reaches no more than its own container does: mark the command egress: uncontained, or name the target by a host the machine\'s network carries',
      )
    const scheme = url.protocol.replace(':', '') as 'http' | 'https'
    const port = url.port === '' ? (scheme === 'https' ? 443 : 80) : Number(url.port)
    const declaredHosts = [...new Set([...hosts, url.hostname, ...(profile.target.hosts ?? [])])]
    request = {
      hosts: declaredHosts,
      map,
      ...(stubPorts.length === 0 ? {} : { stubPorts }),
      ...(port === 80 || port === 443 ? {} : { ports: [{ port, protocol: scheme }] }),
    }
  } else {
    request = { hosts, map, ...(stubPorts.length === 0 ? {} : { stubPorts }) }
  }
  return { request, start: opts.commandCell?.start ?? ((made) => startCommandCell({ ...made, image: process.env.QARE_IMAGE_REF ?? '' })) }
}

/**
 * The profile commands a check's run filled in (#224): the plan carries the
 * run with the run's values substituted, so the match is by tokens, the way
 * the filter of a selection is matched. Empty for a command the profile does
 * not name, and more than one means the profile's commands overlap, which no
 * check can be held to.
 */
function commandOf(check: JobCommandCheck, commands: Record<string, ProfileCommand> | undefined): ProfileCommand[] {
  if (commands === undefined) return []
  const tokens = check.run.split(/\s+/).filter((token) => token !== '')
  return Object.values(commands).filter((command) => {
    const template = command.run.split(/\s+/).filter((token) => token !== '')
    return template.length === tokens.length && template.every((token, index) => tokenFillsTemplate(token, tokens[index]))
  })
}

/** The program a command runs: its first word, by name, whatever path it was written with. */
function programOf(run: string): string {
  const first = run.split(/\s+/).find((token) => token !== '') ?? ''
  return first.slice(first.lastIndexOf('/') + 1)
}

/** Where a command check runs, and for an uncontained one, why. */
type CommandContainment =
  | { where: 'cell'; scratch?: string[] }
  | { where: 'step'; reason: string }

const NOT_RECORDED = 'the command ran with the network its step has and what it reached was not recorded'

/**
 * Where a command check runs (#286). It is decided by what the check runs,
 * its program, and not by how the check is written: the plan is a model's
 * output, made with the pull request's diff in front of it, and a form of a
 * command must not be a way out of the cell.
 *
 * - A check that fills a declared command is held to that declaration: its
 *   scratch paths, or its opt-out, which is the profile's own word for that
 *   form and for no other.
 * - Any other check of a program the profile declares is as contained as the
 *   most contained declaration of that program: in the cell unless every one
 *   of them opts out, and with no scratch path, since none was declared for
 *   it.
 * - A program the profile declares nothing for runs in the cell whenever the
 *   run has one.
 * - Only a run with no cell at all (a profile that declares no command that
 *   runs contained) leaves a command check with the network its step has,
 *   and the check's evidence says so.
 */
function containmentOf(
  check: JobCommandCheck,
  declared: ProfileCommand | undefined,
  commands: Record<string, ProfileCommand> | undefined,
  hasCell: boolean,
): CommandContainment {
  const noCell = `the profile declares no command that runs contained, so this run has no cell: ${NOT_RECORDED}`
  if (declared !== undefined) {
    if (declared.egress === 'uncontained') return { where: 'step', reason: `the profile opts out with egress: uncontained, so ${NOT_RECORDED}` }
    return hasCell ? { where: 'cell', ...(declared.scratch === undefined ? {} : { scratch: declared.scratch }) } : { where: 'step', reason: noCell }
  }
  const program = programOf(check.run)
  const ofProgram = Object.values(commands ?? {}).filter((command) => programOf(command.run) === program)
  if (ofProgram.length > 0 && ofProgram.every((command) => command.egress === 'uncontained'))
    return { where: 'step', reason: `every command the profile declares for ${program} opts out with egress: uncontained, so ${NOT_RECORDED}` }
  return hasCell ? { where: 'cell' } : { where: 'step', reason: noCell }
}

/**
 * Execute a job's checks against the head revision and write result.json into the
 * job's evidence directory.
 *
 * Limitations of this slice: each command's `run` string is
 * split on whitespace and spawned directly without a shell, so quoting, pipes
 * and shell syntax are not interpreted. Flow checks run last-in-class: suite
 * flows through their declared command, action flows through the page seam.
 *
 * A check without `env` inherits the harness environment unchanged. A check that
 * carries `env` opts into a minimal deterministic environment (PATH, HOME and the
 * check's own entries), so its checks do not inherit harness secrets. That is the
 * rule for every command step on a host (#91): a host's environment is nobody's
 * contract, so the harness imposes the minimal deterministic one itself, and
 * pull request code never inherits a host's tokens. A containerised run keeps
 * the inherit contract, because the image controls that environment.
 *
 * The booted app is intentionally left up after the checks so evidence (logs) can
 * be inspected; teardown is the caller's job (stopApp).
 *
 * A run that boots an app is isolated per run (#53): its compose project is
 * `qare-<run id>` and its app is published on a host port allocated for the run,
 * so two runs of the same repository at the same time never share a stack, a
 * network, or a port. The isolation is recorded in `isolation.json` in the
 * evidence, and a canceled run stops its own project before exiting. The run's
 * isolation is returned with the result, so the caller can stop what was booted.
 *
 * Everything written to the evidence directory, and the result returned, is
 * redacted with the profile's rules and the built-in ones (#52): evidence is
 * published, and output from the app under test can carry its secrets.
 */
export type RunJobOpts = BootOpts & {
  resolveCompanion?: ResolveCompanion
  ledgerFeed?: { dir: string }
  readMail?: ReadMail
  /** How a declared mail source becomes an adapter (#65); the adapter its kind names by default. */
  mailSource?: MailSourceFactory
  messageSource?: MessageSourceFactory
  flowSession?: FlowSessionFactory
  /**
   * How the build a client profile launches becomes a flow session (#75):
   * handed the executable the run resolved or installed for the side it is
   * checking. The client driver's own launch by default.
   */
  clientSession?: (executable: string) => FlowSessionFactory
  /** Where the run's visual checks get their screenshots (#143); the Playwright backend by default. */
  visualSession?: VisualSessionFactory
  /** What the driver behind this run's flows declares (#70); the browser driver by default. */
  flowDriver?: FlowDriverCapabilities
  /** Where the run executes; detected from the process when not pinned (issue #91). */
  execution?: ExecutionKind
  /**
   * The host the run is held to (#76): its operating system, whether it
   * offers hardware virtualisation, the devices attached to it, and the
   * runner it is. The machine the run is on by default.
   */
  host?: HostProbes
  /** Probes for the operational self-hosted checklist; observations do not set a verdict. */
  runnerSafety?: RunnerSafetyProbes
  /**
   * How many workers the run shards its independent criteria across (#48).
   * One is the serial run: plan order against the one booted app, which is
   * what every run did before sharding existed.
   */
  workers?: number
  /** How many times a failing check repeats before it is judged (#50). */
  flakeAttempts?: number
  /** Where the run's quarantine store lives; the ledger directory in the pipeline (#50). */
  quarantineDir?: string
  /**
   * Ask for the base side (#147): the same plan, run against the app booted
   * from `baseRef`, so a criterion that worked there and fails at the head is
   * named a regression. Absent, the run has one side, as it always had.
   */
  base?: BaseSideRequest
  /**
   * How a run makes the cell a contained command runs in (#224): the
   * caller's own way, or docker and the image the run is in.
   */
  commandCell?: {
    start?: (opts: Omit<CommandCellOptions, 'image'>) => Promise<CommandCell>
  }
}

type SideOpts = Omit<RunJobOpts, 'base'> & { companionPins?: CompanionImage[] }

export interface RunJobOutcome {
  result: RunResult
  isolation?: RunIsolation
  isolations?: Array<{ name: string; isolation: RunIsolation }>
}

/**
 * Run a job. With `opts.base`, a job whose profile boots an app runs both
 * sides (#147): the base first, under an isolation of its own and torn down
 * when its checks are done, then the head. Base evidence lands under `base/`,
 * head evidence under `head/`, and the top-level result.json is the
 * comparison: the head's outcomes and verdict, what the base showed for each
 * criterion, and the regressions the judge computed from the two.
 *
 * A profile that names a target has one side only (#122), and a repository
 * with no profile is refused before anything runs, so both go the one-sided
 * way whatever the caller asked for.
 */
export async function runJob(job: Job, opts: RunJobOpts = {}): Promise<RunJobOutcome> {
  const { base: request, ...given } = opts
  // Read the job's environment before any repository code can change it.
  const runnerSafety = await inspectRunnerSafety(given.host?.env, given.runnerSafety)
  // One host for the whole run (#76): every app and both sides are held to
  // it, and it is asked each thing once. The cell and the display a client
  // profile implies are asked through the seams the boot already had.
  const cell = given.clientCell?.problem
  const asked: SideOpts = {
    ...given,
    host: rememberProbes({ ...(cell === undefined ? {} : { cell }), display: () => electronDisplayProblem(given.clientEnv), ...given.host }),
  }
  // Where the run can execute is settled first, before either side starts:
  // no base checkout, no build, no install and no boot happens on a host
  // the run then turns out not to be able to use.
  const placed = await placeRun(job, asked)
  const outcome = 'refused' in placed ? placed.refused : await runPlaced(job, placed.opts, request)
  if (runnerSafety !== undefined && outcome.result.environment !== undefined) {
    outcome.result.environment.runnerSafety = runnerSafety
    await writeFile(join(job.evidenceDir, 'result.json'), `${JSON.stringify(outcome.result, null, 2)}\n`)
  }
  return outcome
}

async function runPlaced(job: Job, opts: SideOpts, request?: BaseSideRequest): Promise<RunJobOutcome> {
  const both = request !== undefined && await hasSecondSide(job)
  const profiles = await headProfilesOf(job)
  try {
    const needed = companionRequests(profiles, job.pairs, both)
    if (needed.length) {
      opts.companionPins = await companionImages(needed, opts)
      // A cache keyed only on this checkout cannot cover the other repositories.
      delete opts.cacheDir
    }
  } catch (error) {
    return { result: await refuseWholeRun(job, 'blocked', error instanceof Error ? error.message : 'could not prepare companion services') }
  }
  return both ? runBothSides(job, opts, request, profiles) : runSide(job, opts)
}

function selectedCompanions(opts: SideOpts, side?: SideContext): Pick<RunResult, 'companions'> {
  const companions = opts.companionPins?.filter((pin) => pin.side === (side?.name ?? 'head'))
  return companions?.length ? { companions } : {}
}

/** What a result says about the profile it ran under: the target or the build, and what the profile required of the host. */
type ProfileNote = Pick<RunResult, 'companions' | 'target' | 'client' | 'requirements'>

function profileNote(profile: QaProfile): ProfileNote {
  const requirements = requirementsOf(profile)
  return {
    // A run against a target has one side only, and the result says so rather
    // than implying a base comparison it never made (#122).
    ...(profile.target !== undefined
      ? {
          target: {
            url: profile.target.url,
            revisionChecked: false,
            comparison: 'none' as const,
            ...(profile.target.name === undefined ? {} : { name: profile.target.name, hosts: targetContext(profile.target).hosts }),
          },
        }
      : profile.client !== undefined
        ? // A build the run launches has one side too, and the result names it (#72).
          {
            client: {
              driver: profile.client.driver,
              executable: clientExecutableName(profile.client),
              comparison: 'none' as const,
              // Whether the build ran in a cell or, by its profile's own word, without one (#223).
              egress: profile.client.egress === 'uncontained' ? ('uncontained' as const) : ('contained' as const),
            },
          }
        : {}),
    // What the profile required of the host (#76), whether or not it was met.
    ...(Object.keys(requirements).length === 0 ? {} : { requirements }),
  }
}

/** The login role's API credential an http check may carry (#492), from the fixture: never from the plan. */
export function httpCredentialOf(login: LoginValues | undefined): HttpCredential | undefined {
  const token = login?.account?.apiToken
  if (login === undefined || token === undefined) return undefined
  return { role: login.role, token, ...(login.account?.apiHeader === undefined ? {} : { header: login.account.apiHeader }) }
}

/** The rules a single profile's evidence is swept with: its own, and the second-factor secrets it seeds (#52, #64). */
function profileRules(profile: QaProfile): RedactionRule[] {
  const login = profile.app?.login
  return [...redactionRules(profile.redact), ...valueRules(loginSecrets(login))]
}

/**
 * Decide whether the run may execute here (#76), before anything is
 * provisioned. Two things can refuse it, each by name: the runner it landed
 * on (a public repository on a self-hosted runner that nobody opted into),
 * and a host that does not have what the profile requires. The cell and the
 * display a client profile implies are held to the host here, through the
 * seams the boot already had, so each is asked about once. A run over
 * several apps holds each app to its own profile where it plans them.
 */
async function placeRun(job: Job, opts: SideOpts): Promise<{ refused: RunJobOutcome } | { opts: SideOpts }> {
  const startedAt = new Date().toISOString()
  const execution = opts.execution ?? detectExecution()
  const host = detectHost(opts.host)
  // A profile that cannot be read requires nothing anyone can name: the
  // side refuses the run for it, or throws, exactly as it did.
  const readable = (ref: JobProfileRef): Promise<QaProfile | undefined> => resolveProfileRef(job.repoPath, ref, job.targetName).catch(() => undefined)
  const misplaced = placementProblem(host, opts.host?.env)
  if (misplaced !== undefined) {
    // The refusal still says what each profile required (#76): reading a
    // profile provisions nothing, and the record is the same either way.
    const reason = `refused: placement: ${misplaced}`
    if ('profiles' in job) {
      const required = new Map<string, Requirements>()
      for (const group of job.profiles) {
        const profile = await readable(group.profile)
        if (profile !== undefined && Object.keys(requirementsOf(profile)).length > 0) required.set(group.name, requirementsOf(profile))
      }
      return { refused: await refuseEveryApp(job, opts, () => reason, execution, startedAt, required) }
    }
    const profile = await readable(job.profile)
    return {
      refused: await refuseRun(
        job,
        opts,
        profile === undefined ? BUILTIN_REDACTION_RULES : profileRules(profile),
        reason,
        profile === undefined ? undefined : profileNote(profile),
        undefined,
        execution,
        startedAt,
      ),
    }
  }
  if ('profiles' in job) return { opts }
  const profile = await readable(job.profile)
  if (profile === undefined) return { opts }
  const requirements = requirementsOf(profile)
  const missing = await unmetRequirements(requirements, host, opts.host)
  if (missing.length > 0)
    return { refused: await refuseRun(job, opts, profileRules(profile), unmetReason(missing), profileNote(profile), undefined, execution, startedAt) }
  // The host can make a cell, and the boot is not asked a second time.
  if (requirements.cell !== true) return { opts }
  return { opts: { ...opts, clientCell: { ...opts.clientCell, problem: async () => undefined } } }
}

/**
 * The job as the base side runs it (#504): every flow and every audit that
 * drives a page reaches a control the change renames by the label the base
 * showed (`atBaseLabels`). Nothing else about a check changes.
 */
function withBaseLabels(job: Job): Job {
  const relabel = (criteria: JobCriterion[]): JobCriterion[] =>
    criteria.map((criterion) =>
      criterion.checks === undefined
        ? criterion
        : {
            ...criterion,
            checks: criterion.checks.map((check) =>
              (check.kind === 'flow' || check.kind === 'a11y') && check.actions !== undefined ? { ...check, actions: atBaseLabels(check.actions) } : check,
            ),
          },
    )
  if ('profiles' in job) return { ...job, profiles: job.profiles.map((group) => ({ ...group, criteria: relabel(group.criteria) })) }
  return { ...job, criteria: relabel(job.criteria) }
}

async function runSide(job: Job, opts: SideOpts = {}, side?: SideContext): Promise<RunJobOutcome> {
  // The run's wall clock (#51): when it started, so the metrics record can
  // say what a run cost in time as well as in model tokens.
  const startedAt = new Date().toISOString()
  // Where this run executes is evidence like the verdict is: recorded in
  // result.json with the version set, so a host run and an image run are
  // readable side by side (issue #91).
  const execution = opts.execution ?? detectExecution()
  // The base side reaches a control the change renames by its old label (#504).
  if (side?.name === 'base') job = withBaseLabels(job)
  if ('profiles' in job) return runSeveralProfiles(job, opts, execution, startedAt, side)
  let profile: QaProfile
  try {
    profile = atBaseTree(await resolveProfileRef(job.repoPath, job.profile, job.targetName), side, '', opts.companionPins)
  } catch (error) {
    if (error instanceof TargetSelectionError)
      return refuseRun(job, opts, BUILTIN_REDACTION_RULES, `refused: ${error.message}`, undefined, undefined, execution, startedAt)
    if (!(error instanceof ProfileMissingError)) throw error
    // The base revision may predate the profile: nothing boots there, and
    // the comparison says so (#147).
    if (side?.name === 'base')
      return refuseRun(job, opts, BUILTIN_REDACTION_RULES, `${BASE_HAS_NO_PROFILE}, so nothing boots at the base: ${error.message}`, undefined, undefined, execution, startedAt)
    // A repository that has not onboarded is refused, not a caller mistake
    // (#107). Every criterion is still reported, unverified, naming the gap,
    // so the evidence says what nobody checked and what onboarding needs.
    return refuseRun(job, opts, BUILTIN_REDACTION_RULES, `this repository has no usable .qa/ profile yet, so qare will not claim to have checked it: ${error.message}`, undefined, undefined, execution, startedAt)
  }
  if (job.expectedDataset !== undefined && profile.target === undefined)
    return refuseRun(job, opts, profileRules(profile), 'refused: expectedDataset requires a deployed target', undefined, undefined, execution, startedAt)
  // A base whose profile names a running target has no app of its own to
  // boot: checking the live target would compare the head with itself (#147).
  if (side?.name === 'base' && profile.target !== undefined)
    return refuseRun(job, opts, BUILTIN_REDACTION_RULES, 'the profile at the base revision names a running target, which has one side only, so nothing boots at the base', undefined, undefined, execution, startedAt)
  // One compose project per run (#53), minted before anything boots. A run
  // against a target boots nothing, so it needs no isolation, and a run that
  // cannot mint one is refused with the reason named: a run that cannot say
  // which project it boots under does not boot.
  let isolation: RunIsolation | undefined
  if (profile.app !== undefined) {
    try {
      isolation = opts.isolation ?? (await isolateRun())
    } catch (error) {
      return refuseRun(job, opts, BUILTIN_REDACTION_RULES, `the harness could not isolate this run, so it will not boot an app: ${error instanceof Error ? error.message : String(error)}`, undefined, undefined, execution, startedAt)
    }
    // A run that boots an app always publishes it on a port of its own: an
    // isolation without a usable one would fall back to the compose default
    // and put two concurrent runs on the same host port, or name a port the
    // health URL cannot, so it is refused (#53). A caller-carried isolation
    // is unvalidated otherwise: only an integer in the host-port range is
    // something compose can publish and a health URL can name.
    if (!hasUsablePort(isolation.port)) {
      return refuseRun(
        job,
        opts,
        BUILTIN_REDACTION_RULES,
        'the run isolation carries no usable app port, so two runs could publish their apps on the same host port; a run that boots an app needs an isolation with a host port in 1..65535 (isolateRun)',
        undefined,
        undefined,
        execution,
        startedAt,
      )
    }
    // A caller-carried isolation is only usable if it is one the harness could
    // have minted: the compose project is `qare-<run id>`, so a leftover stack
    // is always findable by the reap sweep, and a project qare never minted is
    // never touched (#53).
    if (!hasMintedProject(isolation)) {
      return refuseRun(
        job,
        opts,
        BUILTIN_REDACTION_RULES,
        'the run isolation does not carry a usable project: the compose project is qare-<run id>, so a leftover stack is always findable by reap and a project qare never minted is never touched',
        undefined,
        undefined,
        execution,
        startedAt,
      )
    }
  }
  // Run values exist per run, so they are minted here and referenced by name
  // from user-authored strings (#68). An unknown reference fails closed at
  // plan time: nothing boots, and the refusal names the field and the name.
  // The isolation's run id is the run's id: the compose project and the mail
  // address name the same run (#53).
  const values = mintRunValues({
    ...(profile.target === undefined ? {} : { targetUrl: profile.target.url }),
    ...(isolation === undefined ? {} : { runId: isolation.runId }),
    ...(isolation?.port === undefined ? {} : { appPort: String(isolation.port) }),
    ...(profile.mail?.domain === undefined ? {} : { mailDomain: profile.mail.domain }),
  })
  const targetNote: ProfileNote = { ...profileNote(profile), ...selectedCompanions(opts, side) }
  // The seeded second-factor secret and any backup code never reach the
  // evidence either: they sweep alongside the profile's own rules (#64).
  // The rules are built before the plan is validated, so a refusal that
  // publishes minted values still sweeps them with the profile's own (#55).
  const { login, problems, values: fixtureValues } = executionLogin(profile)
  const rules = [...profileRules(profile), ...valueRules(fixtureValues), ...(side?.extraRules ?? [])]
  try {
    validatePlanValues(job.criteria, profile, values, opts.flowDriver ?? flowDriverFor(profile))
  } catch (error) {
    if (!(error instanceof JobValidationError)) throw error
    return refuseRun(job, opts, rules, error.message, targetNote, isolation, execution, startedAt)
  }
  // The flake policy (#50) is settled before anything runs, so the store is
  // read once and every criterion consults the same one.
  const policy = await flakePolicyOf(opts)
  // The run's check cache (#47): opened after the plan validates, so a refused
  // run writes nothing cached, and before the checks run, so every criterion
  // the run reaches is looked up and recorded. A run without a cache dir
  // executes every check for real. The flake bound is part of what a stored
  // result was proven under (#50): a failure judged under one bound is not
  // served to a run that judged the same checks under another.
  const cache = await openRunCache(job, job.criteria, profile, opts.cacheDir, policy.attempts)
  if (isolation !== undefined) {
    await mkdir(job.evidenceDir, { recursive: true })
    // Evidence is published: this names the compose project a leftover stack
    // runs under, which is what an orchestrator needs to reap it (#53).
    await writeFile(
      join(job.evidenceDir, 'isolation.json'),
      `${JSON.stringify({ run_id: isolation.runId, project: isolation.project, started_at: isolation.startedAt, ...(isolation.port === undefined ? {} : { port: isolation.port }) }, null, 2)}\n`,
    )
  }
  // The health URL is authored in the profile: run values are substituted
  // here (a profile may name the port as {{run.app_port}}), and a local URL
  // is then pinned to the port this run published the app on (#53), so the
  // run proves the app it booted and not another run's.
  const bootedProfile =
    isolation === undefined || profile.app === undefined
      ? profile
      : { ...profile, app: { ...profile.app, health: { ...profile.app.health, http: isolatedHealthUrl(substituteValues(profile.app.health.http, values), isolation.port) } } }
  // A canceled run tears its own project down before the process exits (#53),
  // and the disposer is released when the run finishes either way.
  const cancelCleanup = isolation === undefined ? undefined : installCancelCleanup(bootedProfile, { ...opts, isolation })
  // A client artefact is installed for the run and removed with it (#75): a
  // cancelled run exits through the hook that removes what it installed.
  // A contained build's cell is made for the launch and removed with it
  // (#223): a cancelled run exits through the same hook, which takes its
  // cells along.
  const cancelProvision = profile.client === undefined ? undefined : installProvisionCancel()
  let client: BootedClient | undefined
  // The run tears a provisioned client down itself, and says so in the log
  // it publishes. Safe to call on every path out of the run.
  const releaseClient = async (): Promise<void> => {
    if (client === undefined) return
    const released = client
    client = undefined
    const torn = await released.teardown()
    if (!torn.ok) {
      // State left behind is part of the record: the result names it, so the
      // comment never says an install was removed when it was not.
      const leftover = torn.reason ?? 'the install could not be removed'
      console.error(`teardown left state behind: ${leftover}`)
      if (targetNote.client?.artefact !== undefined) targetNote.client = { ...targetNote.client, artefact: { ...targetNote.client.artefact, leftover } }
    }
    await writeProvisionLog(job.evidenceDir, released.log(), rules)
  }
  try {
    if (isolation !== undefined) side?.booted.push({ profile: bootedProfile, isolation })
    const boot = await bootApp(bootedProfile, {
      ...opts,
      isolation,
      root: job.repoPath,
      ...(profile.client === undefined
        ? {}
        : {
            side: side?.name ?? ('head' as const),
            ...(side?.buildRoot === undefined ? {} : { buildRoot: side.buildRoot }),
            // A build command and the health check's launch are pull request
            // code: on a host they get the minimal environment (#91).
            clientEnvironment: execution === 'native' ? ('minimal' as const) : ('inherit' as const),
          }),
    })
    client = boot.client
    // What the side was provisioned from, or got as far as obtaining (#75).
    const obtained = boot.client?.artefact ?? boot.artefact
    if (targetNote.client !== undefined && obtained !== undefined) {
      const { side: _side, ...named } = obtained
      void _side
      targetNote.client = { ...targetNote.client, artefact: named }
    }
    let deploymentProblem: string | undefined
    if (boot.kind === 'up' && profile.target && targetNote.target) {
      const deployment = await checkDeployment(profile.target, job, opts.pollIntervalMs)
      targetNote.target = { ...targetNote.target, ...deployment.markers }
      deploymentProblem = deployment.problem
    }
    if (boot.kind === 'blocked' || deploymentProblem !== undefined) {
      // A provisioning failure is blocked with its log attached (#75), never
      // a failed criterion: nothing was checked, and the log says why.
      const attached = await writeProvisionLog(job.evidenceDir, boot.logs, rules)
      const criteria: CriterionResult[] = job.criteria.map((criterion) => ({
        id: criterion.id,
        outcome: 'unverified',
        reason: deploymentProblem ?? boot.reason ?? 'boot did not come up',
        ...(attached ? { evidence: [PROVISION_LOG] } : {}),
      }))
      // Each service of the stack, read before anything took it down, and
      // what a contained stack looked up before it failed (#407).
      const failure = await recordBootFailure(job.evidenceDir, boot.services, rules, bootServiceOf(profile))
      const ledger = new StackEgressLedger()
      ledger.record(boot.egress, boot.lookups)
      const stackEgress = ledger.summary()
      const finished = await finishRun(
        job,
        {
          schemaVersion: RESULT_SCHEMA_VERSION,
          verdict: 'blocked',
          criteria,
          startedAt,
          ...targetNote,
          ...(stackEgress === undefined ? {} : { egress: stackEgress }),
          ...(failure === undefined ? {} : { boot: failure }),
        },
        rules,
        values,
        execution,
        opts.host,
      )
      await feedIfOptedIn(opts, job, finished.result)
      return { result: finished.result, ...(isolation === undefined ? {} : { isolation }) }
    }
    // Written as soon as the build is up, so a run that dies half way still
    // left what it installed and how; rewritten with the teardown at the end.
    if (client !== undefined) await writeProvisionLog(job.evidenceDir, client.log(), rules)

    // The app is up: its seed runs now, once, before any check (#240). An
    // app that was not seeded proves nothing, so the run stops here, blocked,
    // with the seed's output attached and no criterion read as failed.
    const unseeded = await seedBooted(profile, values, isolation, job.repoPath, job.evidenceDir, rules, execution)
    if (unseeded !== undefined) {
      const criteria: CriterionResult[] = job.criteria.map((criterion) => ({ id: criterion.id, outcome: 'unverified', ...unseeded }))
      // The stack is still up: its services and what it looked up are read before the teardown (#407).
      const failure = isolation === undefined ? undefined : await recordBootFailure(job.evidenceDir, await captureServiceLogs(isolation, opts), rules, bootServiceOf(profile))
      const ledger = new StackEgressLedger()
      await ledger.note(boot.egress, isolation, opts)
      const stackEgress = ledger.summary()
      const finished = await finishRun(
        job,
        {
          schemaVersion: RESULT_SCHEMA_VERSION,
          verdict: 'blocked',
          criteria,
          startedAt,
          ...targetNote,
          ...(stackEgress === undefined ? {} : { egress: stackEgress }),
          ...(failure === undefined ? {} : { boot: failure }),
        },
        rules,
        values,
        execution,
        opts.host,
      )
      await feedIfOptedIn(opts, job, finished.result)
      return { result: finished.result, ...(isolation === undefined ? {} : { isolation }) }
    }

    const mail = mailContextOf(profile, values, opts)
    // Single-use artefacts are a per-run ledger: what was consumed in this run
    // says nothing about any other run (#69).
    const artefacts = new Artefacts()
    const target = profile.target === undefined ? undefined : targetContext(profile.target, fixtureValues)
    const reaching = profile.client === undefined ? undefined : clientContext(profile.client)
    // The flow types the code the profile's seeded secret generates; the secret
    // itself never crosses into the plan (#64).
    const totp =
      login?.totp === undefined ? undefined : { ...login.totp, ...(login.backupCode === undefined ? {} : { backupCode: login.backupCode.value }) }
    // The login role's password, from its fixture (#488): typed by a
    // password action, never carried by the plan.
    const password = login?.account?.password
    const httpCredential = httpCredentialOf(login)
    if (side !== undefined) side.ran = true
    const visual = visualContextOf(profile, profile.redact?.masks ?? [], opts.visualSession, side)
    const commands = commandCellContextOf(profile, isolation, values, opts)
    const flow = {
      session: opts.flowSession ?? clientSessionFactory(profile, job.repoPath, opts, execution, boot.client, opts.clientSession),
      masks: profile.redact?.masks ?? [],
      suites: profile.suites,
      target,
      ...(reaching === undefined ? {} : { client: reaching }),
      ...(commands === undefined ? {} : { commands }),
      totp,
      problems,
      ...(password === undefined ? {} : { password }),
      ...(httpCredential === undefined ? {} : { httpCredential }),
      mcp: profile.mcp,
      visual,
      a11y: a11yContextOf(profile, visual.comparison, side, job.criteria),
      ...(side === undefined ? {} : { tracesRoot: side.tracesRoot }),
      ...(boot.browserHosts === undefined ? {} : { browserHosts: boot.browserHosts }),
    }
    const egress = new StackEgressLedger()
    const criteria = await runCriteriaAcrossLanes(
      job.criteria,
      shardCriteria(job.criteria, opts.workers ?? 1, isolatedSuitesOf(profile)),
      { job, profile, rules, values, mail, artefacts, flow, execution, cache, policy, opts, egress, ...(side?.gate === undefined ? {} : { gate: side.gate }) },
    )
    await cleanMail(mail, values.mail_address, job.evidenceDir, 'mail-cleanup.json', rules)
    // What the run's own stack looked up (#382), read once its checks are done.
    await egress.note(boot.egress, isolation, opts)
    const stackEgress = egress.summary()
    await persistQuarantine(policy)
    await writeCacheHits(job.evidenceDir, cache?.hits ?? [])
    await sweepLoginValues(job, rules, fixtureValues)
    await releaseClient()
    // The judge is the verdict decision. A target run records what its
    // browser reached, and a host the profile does not declare refuses the run.
    // A client run records what its build reached through the gate, and holds
    // it to the same rule (#223). A booted stack is held to its stubs by the
    // run's resolver, and a name no stub declares refuses the run too (#382).
    const undeclared = (target?.undeclared.length ?? 0) + (reaching?.undeclared.length ?? 0)
    const verdict = stackVerdictOver(judgeRun({ base: [], head: toSideResults({ criteria }), egressVerdict: undeclared > 0 ? 'refused' : 'allowed' }).verdict, stackEgress)
    const finished = await finishRun(
      job,
      { schemaVersion: RESULT_SCHEMA_VERSION, verdict, criteria, startedAt, ...targetNote, ...(stackEgress === undefined ? {} : { egress: stackEgress }) },
      rules,
      values,
      execution,
      opts.host,
    )
    await feedIfOptedIn(opts, job, finished.result)
    return { result: finished.result, ...(isolation === undefined ? {} : { isolation }) }
  } finally {
    // Whatever stopped the run, what it installed does not outlive it (#75).
    await releaseClient().catch((error: unknown) => console.error(`teardown failed: ${error instanceof Error ? error.message : String(error)}`))
    cancelProvision?.()
    cancelCleanup?.()
  }
}

/**
 * What a booted stack's record does to the judge's verdict (#382): a name no
 * stub declares refuses the run, and a record that cannot say what the stack
 * looked up keeps a pass from standing. Nothing here raises a verdict.
 */
function stackVerdictOver(verdict: RunVerdict, egress: RunEgress | undefined): RunVerdict {
  const stack = stackEgressVerdict(egress)
  if (stack === 'refused') return mergeVerdicts([verdict, 'refused'])
  if (stack === 'blocked' && verdict === 'passed') return 'blocked'
  return verdict
}

/**
 * Seed an app that has just come up (#240), and publish what the seed did as
 * evidence either way: the harness ran it, so the record is the harness's
 * (rule 4). Says why when the app is not seeded, with the log to attach; a
 * profile that boots no app has nothing to seed.
 */
async function seedBooted(
  profile: QaProfile,
  values: RunValues,
  isolation: RunIsolation | undefined,
  repoPath: string,
  evidenceDir: string,
  rules: readonly RedactionRule[],
  execution: ExecutionKind,
  name: string = SEED_LOG,
): Promise<{ reason: string; evidence?: string[] } | undefined> {
  if (profile.app === undefined) return undefined
  const seed = await runSeed(profile.app, values, isolation, repoPath, execution)
  const attached = await writeProvisionLog(evidenceDir, seed.log, rules, name)
  if (seed.ok) return undefined
  return { reason: seed.reason ?? 'the seed command did not succeed', ...(attached ? { evidence: [name] } : {}) }
}

/** The provisioning log's name in a side's evidence (#75). */
const PROVISION_LOG = 'provision.log'
/** Where a side keeps each service's log of a stack that did not come up (#407). */
const SERVICES_DIR = 'services'
/** A compose service name a log file may be named for: a plain name, never a path. */
const SERVICE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
/** How much of one log line the result carries: a line is the application's, and the comment stays readable. */
const MAX_TAIL_LINE_CHARACTERS = 400

/** The service a profile's boot waits on: the profile's own, or the one a command boot runs as. */
function bootServiceOf(profile: QaProfile): string | undefined {
  const boot = profile.app?.boot
  if (boot === undefined) return undefined
  return isCommandBoot(boot) ? COMMAND_BOOT_SERVICE : boot.service
}

/** The last lines of a redacted log, at most BOOT_TAIL_LINES, each cut to a readable length. */
function logTail(log: string): string[] {
  const lines = log.split('\n').map((line) => line.replace(/\r$/, ''))
  while (lines.length > 0 && (lines.at(-1) ?? '').trim() === '') lines.pop()
  return lines.slice(-BOOT_TAIL_LINES).map((line) => (line.length <= MAX_TAIL_LINE_CHARACTERS ? line : `${line.slice(0, MAX_TAIL_LINE_CHARACTERS)} [cut]`))
}

/**
 * Publish each service of a stack that did not come up (#407): its log,
 * redacted by the run's rules, at `services/<service>.log`, and in the
 * result its state, exit code and health, with the last lines of its log
 * for each service that failed. When none failed (a health check that never
 * passed against a running stack), the service the boot waited on is the
 * one whose lines are kept. A stack nothing could be read of records nothing.
 */
async function recordBootFailure(
  evidenceDir: string,
  services: readonly ServiceLog[] | undefined,
  rules: readonly RedactionRule[],
  bootService: string | undefined,
): Promise<RunBootFailure | undefined> {
  if (services === undefined || services.length === 0) return undefined
  const failing = services.filter(serviceFailed)
  const shown = new Set((failing.length > 0 ? failing : services.filter((service) => service.service === bootService)).map((service) => service.service))
  const recorded: RunBootService[] = []
  for (const service of services) {
    const file = SERVICE_FILE_NAME.test(service.service) ? `${SERVICES_DIR}/${service.service}.log` : undefined
    const attached = file === undefined ? false : await writeProvisionLog(evidenceDir, service.log, rules, file)
    const tail = shown.has(service.service) ? logTail(redactText(service.log, rules)) : []
    recorded.push({
      service: service.service,
      state: service.state,
      ...(service.exitCode === undefined ? {} : { exitCode: service.exitCode }),
      ...(service.health === undefined ? {} : { health: service.health }),
      ...(attached && file !== undefined ? { log: file } : {}),
      ...(tail.length === 0 ? {} : { tail }),
    })
  }
  return { services: recorded }
}
/** What the published log keeps: a boot's output is the application's, and it is bounded like any other evidence. */
const MAX_PROVISION_LOG_CHARACTERS = 256 * 1024

/**
 * Publish what provisioning did (#75), swept by the run's redaction rules
 * like everything else in the evidence. An empty log writes nothing, and the
 * caller is told, so nothing links to a file that is not there (rule 4).
 */
async function writeProvisionLog(evidenceDir: string, log: string, rules: readonly RedactionRule[], name: string = PROVISION_LOG): Promise<boolean> {
  if (log.trim() === '') return false
  const kept =
    log.length <= MAX_PROVISION_LOG_CHARACTERS
      ? log
      : `[the log is cut to its last ${MAX_PROVISION_LOG_CHARACTERS} characters]\n${log.slice(-MAX_PROVISION_LOG_CHARACTERS)}`
  // A name may carry a directory: a criterion's own log sits in its own.
  await mkdir(dirname(join(evidenceDir, name)), { recursive: true })
  await writeFile(join(evidenceDir, name), redactText(kept.endsWith('\n') ? kept : `${kept}\n`, rules))
  return true
}

/**
 * A cancelled run that installed a client exits through the process's exit
 * hooks (#75), which remove every install it still has and end the build it
 * launched. Without a handler a signal ends the process with no hook run.
 */
function installProvisionCancel(): () => void {
  const stop = (): void => {
    removeLiveInstalls()
    reapLiveCells()
    // The exit is the shared one (#53): this run's part is done at once, and
    // it joins the stops other runs in this process still have pending, so a
    // compose down a neighbouring run queued on the same signal is waited
    // for. Every listener of the signal has run by the next turn of the loop.
    const entry = new Promise<void>((resolve) => setImmediate(resolve))
    pendingStops.add(entry)
    void entry.finally(() => {
      pendingStops.delete(entry)
      if (pendingStops.size === 0) process.exit(4)
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  return () => {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

/**
 * A several-profile job (#55): one run boots and checks every app the job
 * names, one after another, and writes one result that carries a verdict per
 * app, in the order the job named them. Each group runs exactly as a
 * single-profile run does, under an isolation of its own — its own compose
 * project, network and host port — so one app's stack is never another's, and
 * every project the run boots is one the reap sweep finds.
 *
 * A group that cannot run — a profile that is not there, an isolation that
 * will not mint, a plan value the harness does not mint, a boot that never
 * came up — reports its criteria unverified with the reason named, and the
 * other apps still run: the comment says what happened per app, and the
 * verdict judges the whole from every criterion it saw.
 */
interface ProfileGroupOutcome {
  criteria: CriterionResult[]
  verdict: RunVerdict
  values?: RunValues
  isolation?: RunIsolation
  egressRefused?: boolean
  /** The app's stack record could not say what it looked up (#382). */
  egressBlocked?: boolean
  /** What the app's stack reached for (#382). */
  egress?: RunEgress
  /** The criteria this group served from the run's cache (#47). */
  cacheHits?: RunCacheContext['hits']
}

async function runSeveralProfiles(
  job: SeveralProfilesJob,
  opts: SideOpts,
  execution: ExecutionKind = detectExecution(),
  startedAt: string = new Date().toISOString(),
  side?: SideContext,
): Promise<RunJobOutcome> {
  const groups = job.profiles
  // Every profile is resolved before any other refusal is decided, and before
  // any app runs: a malformed profile fails closed wherever the run stops, so
  // a refusal about the caller's isolation cannot carry it past validation,
  // and evidence is swept with the union of every app's rules (#55).
  const planned: Array<{ group: JobProfileGroup; profile?: QaProfile; refusal?: string; requirements?: Requirements }> = []
  for (const group of groups) {
    try {
      const profile = atBaseTree(await resolveProfileRef(job.repoPath, group.profile, job.targetName), side, group.name, opts.companionPins)
      // The driver mapping is preflighted before anything runs (#94): an
      // action the mapping does not bind refuses this app's group here,
      // wherever the plan came from, so no group runs while a later one's
      // profile is about to refuse its own flows.
      const driver = mcpDriverCapabilities(profile.mcp)
      if (driver !== undefined) {
        const unmapped = [
          ...new Set(
            (group.criteria ?? []).flatMap((criterion) =>
              (criterion.checks ?? []).flatMap((check) =>
                check.kind === 'flow' || check.kind === 'a11y' ? (check.actions ?? []).filter((action) => !driver.actions.includes(action.action)) : [],
              ),
            ),
          ),
        ]
        if (unmapped.length > 0) {
          planned.push({
            group,
            refusal: `this profile maps an MCP driver that does not bind ${unmapped.join(', ')}, so the flow cannot run: a plan names only the intents the mapping binds`,
          })
          continue
        }
      }
      planned.push({ group, profile })
    } catch (error) {
      if (error instanceof TargetSelectionError) {
        planned.push({ group, refusal: `check this target in a single run. ${error.message}` })
        continue
      }
      if (!(error instanceof ProfileMissingError)) throw error
      // Absent is refusal — for this app alone, so the other apps still run (#107).
      planned.push({
        group,
        refusal:
          side?.name === 'base'
            ? `${BASE_HAS_NO_PROFILE} for ${group.name}, so nothing boots for it at the base: ${error.message}`
            : `this repository has no usable .qa/ profile for ${group.name} yet, so qare will not claim to have checked it: ${error.message}`,
      })
    }
  }
  const rules: RedactionRule[] = [...BUILTIN_REDACTION_RULES]
  for (const entry of planned) {
    const login = entry.profile?.app?.login
    rules.push(...redactionRules(entry.profile?.redact), ...valueRules(loginSecrets(login)))
  }
  rules.push(...(side?.extraRules ?? []))
  // A caller-carried isolation belongs to a single-profile run: one isolation
  // cannot be several apps' own, so a several-profile run that was handed one
  // refuses instead of quietly sharing it (#55).
  if (opts.isolation !== undefined)
    return refuseEveryApp(
      job,
      opts,
      (group) =>
        `the run was given an isolation of its own, but a run over several apps gives each app an isolation of its own, so nothing can attach to the one the caller carried; check ${group.name} on its own to reuse an isolation`,
      execution,
      startedAt,
    )
  // Flow masks are swept the same way, before any app runs: a screenshot one
  // app captures must carry every app's mask regions, or one app's pixels can
  // publish another app's secret (#55).
  const masks = [...new Set(planned.flatMap((entry) => entry.profile?.redact?.masks ?? []))]
  // A several-app result names no target: the result's target metadata says a
  // run against a target has one side only. An app that declares a hosted
  // target is refused for this run, and the other apps still run, so the run
  // never silently drops which URL it was checked against (#55).
  for (const [index, entry] of planned.entries()) {
    if (entry.profile?.target === undefined) continue
    planned[index] = {
      group: entry.group,
      refusal:
        'the profile declares a hosted target, and a run over several apps reports no target of its own; check this app in its own single run so the result can name what it was checked against',
    }
  }
  // A client build is launched for one side only, and nothing provisions one
  // for the base side a several-app run compares against (#72): the app is
  // refused for this run, named, and the other apps still run.
  for (const [index, entry] of planned.entries()) {
    if (entry.profile?.client === undefined) continue
    planned[index] = {
      group: entry.group,
      refusal:
        'the profile names a client build, which a run launches for one side only; check this app in its own single run so the result can name the build it drove',
    }
  }
  // What each app's profile requires of the host (#76), held to the host
  // before any app boots: an app this host cannot run is refused for this
  // run, named, and the other apps still run. An app already refused above
  // is asked nothing.
  const host = detectHost(opts.host)
  for (const [index, entry] of planned.entries()) {
    if (entry.profile === undefined || entry.refusal !== undefined) continue
    const requirements = requirementsOf(entry.profile)
    if (Object.keys(requirements).length === 0) continue
    const missing = await unmetRequirements(requirements, host, opts.host)
    planned[index] = { ...entry, requirements, ...(missing.length === 0 ? {} : { refusal: unmetReason(missing) }) }
  }
  const criteria: CriterionResult[] = []
  const profiles: RunProfileSummary[] = []
  const recorded: Array<{ name: string; values: RunValues }> = []
  const isolations: Array<{ name: string; isolation: RunIsolation }> = []
  const cacheHits: RunCacheContext['hits'] = []
  // One flake policy for the whole run (#50): every app consults and
  // persists into the same quarantine store.
  const policy = await flakePolicyOf(opts)
  let egressRefused = false
  let egressBlocked = false
  // Every started group's cancellation disposer is collected here and released
  // only when the whole run is over, so a SIGINT at any point of the run tears
  // down every app the run has booted (#55).
  const cleanups: Array<() => void> = []
  try {
    for (const entry of planned) {
      const outcome: ProfileGroupOutcome =
        entry.refusal !== undefined
          ? { criteria: entry.group.criteria.map((criterion) => ({ id: criterion.id, outcome: 'unverified' as const, reason: entry.refusal! })), verdict: 'refused' }
          : await runProfileGroup(job, entry.group, entry.profile!, rules, masks, opts, cleanups, execution, policy, side)
      criteria.push(...outcome.criteria)
      profiles.push({
        name: entry.group.name,
        verdict: outcome.verdict,
        criteria: outcome.criteria.map((criterion) => criterion.id),
        profile: entry.group.profile,
        ...(entry.requirements === undefined ? {} : { requirements: entry.requirements }),
        ...(outcome.egress === undefined ? {} : { egress: outcome.egress }),
      })
      if (outcome.values !== undefined) recorded.push({ name: entry.group.name, values: outcome.values })
      if (outcome.isolation !== undefined) isolations.push({ name: entry.group.name, isolation: outcome.isolation })
      if (outcome.egressRefused === true) egressRefused = true
      if (outcome.egressBlocked === true) egressBlocked = true
      if (outcome.cacheHits !== undefined) cacheHits.push(...outcome.cacheHits)
    }
  } finally {
    for (const cleanup of cleanups) cleanup()
  }
  await persistQuarantine(policy)
  // The minted values of each app are written through the same redaction sweep
  // as everything else the run publishes, with every app's rules applied: the
  // evidence says which app ran under which project, and nothing else (#68).
  for (const entry of recorded) {
    await mkdir(job.evidenceDir, { recursive: true })
    await writeFile(
      join(job.evidenceDir, `values-${entry.name}.json`),
      `${redactText(JSON.stringify(entry.values, null, 2), rules)}\n`,
    )
  }
  const judged = judgeRun({ base: [], head: toSideResults({ criteria }), egressVerdict: egressRefused ? 'refused' : 'allowed' }).verdict
  const verdict = egressBlocked && judged === 'passed' ? 'blocked' : judged
  await writeCacheHits(job.evidenceDir, cacheHits)
  const finished = await finishRun(job, { schemaVersion: RESULT_SCHEMA_VERSION, verdict, criteria, startedAt, profiles, ...selectedCompanions(opts, side) }, rules, undefined, execution, opts.host)
  await feedIfOptedIn(opts, job, finished.result)
  return { result: finished.result, ...(isolations.length > 0 ? { isolations } : {}) }
}

/** Refuse a run over several apps whole, before any app runs: every app is refused, each criterion naming why. */
async function refuseEveryApp(
  job: SeveralProfilesJob,
  opts: { ledgerFeed?: { dir: string }; host?: HostProbes },
  reasonFor: (group: JobProfileGroup) => string,
  execution: ExecutionKind,
  startedAt: string,
  required: ReadonlyMap<string, Requirements> = new Map(),
): Promise<RunJobOutcome> {
  const criteria = job.profiles.flatMap((group) =>
    group.criteria.map((criterion) => ({ id: criterion.id, outcome: 'unverified' as const, reason: reasonFor(group) })),
  )
  const finished = await finishRun(
    job,
    {
      schemaVersion: RESULT_SCHEMA_VERSION,
      verdict: 'refused',
      criteria,
      startedAt,
      profiles: job.profiles.map((group) => ({
        name: group.name,
        verdict: 'refused' as const,
        criteria: group.criteria.map((criterion) => criterion.id),
        profile: group.profile,
        ...(required.has(group.name) ? { requirements: required.get(group.name) as Requirements } : {}),
      })),
    },
    BUILTIN_REDACTION_RULES,
    undefined,
    execution,
    opts.host,
  )
  await feedIfOptedIn(opts, job, finished.result)
  return { result: finished.result }
}

async function runProfileGroup(
  job: SeveralProfilesJob,
  group: JobProfileGroup,
  profile: QaProfile,
  rules: RedactionRule[],
  masks: string[],
  opts: BootOpts & {
    ledgerFeed?: { dir: string }
    readMail?: ReadMail
    mailSource?: MailSourceFactory
    messageSource?: MessageSourceFactory
    flowSession?: FlowSessionFactory
    visualSession?: VisualSessionFactory
    flowDriver?: FlowDriverCapabilities
    workers?: number
    /** How many times a failing check repeats before it is judged (#50). */
    flakeAttempts?: number
    /** Where the run's quarantine store lives; the ledger directory in the pipeline (#50). */
    quarantineDir?: string
  },
  cleanups: Array<() => void>,
  execution: ExecutionKind = detectExecution(),
  policy: FlakePolicy = { attempts: 1 },
  side?: SideContext,
): Promise<ProfileGroupOutcome> {
  const unverifiedAll = (reason: string): CriterionResult[] =>
    group.criteria.map((criterion) => ({ id: criterion.id, outcome: 'unverified' as const, reason }))
  // One compose project per app (#53), minted before anything boots, so two
  // apps of one run never share a stack, a network, or a port. A caller-carried
  // isolation is refused before any app runs, so none is reused here.
  let isolation: RunIsolation | undefined
  if (profile.app !== undefined) {
    try {
      isolation = await isolateRun()
    } catch (error) {
      return { criteria: unverifiedAll(`the harness could not isolate the run for ${group.name}, so it will not boot an app: ${error instanceof Error ? error.message : String(error)}`), verdict: 'refused' }
    }
    if (!hasUsablePort(isolation.port)) {
      return {
        criteria: unverifiedAll(`the run isolation for ${group.name} carries no usable app port, so two runs could publish their apps on the same host port; a run that boots an app needs an isolation with a host port in 1..65535 (isolateRun)`),
        verdict: 'refused',
      }
    }
    if (!hasMintedProject(isolation)) {
      return {
        criteria: unverifiedAll(`the run isolation for ${group.name} does not carry a usable project: the compose project is qare-<run id>, so a leftover stack is always findable by reap and a project qare never minted is never touched`),
        verdict: 'refused',
      }
    }
  }
  // Run values are minted per app: the address a mail check waits for, the
  // port an app is published on, and the target it points at name that app's
  // run, while `{{run.id}}` names the run that booted it (#68).
  const values = mintRunValues({
    ...(profile.target === undefined ? {} : { targetUrl: profile.target.url }),
    ...(isolation === undefined ? {} : { runId: isolation.runId }),
    ...(isolation?.port === undefined ? {} : { appPort: String(isolation.port) }),
    ...(profile.mail?.domain === undefined ? {} : { mailDomain: profile.mail.domain }),
  })
  // One isolation file per app, written before validation, so a refusal still
  // names the compose project a leftover stack runs under — the caller holds
  // the isolation either way, which is what an orchestrator needs to reap it
  // (#53, #55).
  if (isolation !== undefined) {
    await mkdir(job.evidenceDir, { recursive: true })
    await writeFile(
      join(job.evidenceDir, `isolation-${group.name}.json`),
      `${JSON.stringify({ run_id: isolation.runId, project: isolation.project, started_at: isolation.startedAt, ...(isolation.port === undefined ? {} : { port: isolation.port }) }, null, 2)}\n`,
    )
  }
  try {
    validatePlanValues(group.criteria, profile, values, opts.flowDriver ?? flowDriverFor(profile))
  } catch (error) {
    if (!(error instanceof JobValidationError)) throw error
    // The rules sweep the values the refusal publishes: they are the union of
    // every app's, built before any app ran (#55).
    return { criteria: unverifiedAll(error.message), verdict: 'refused', values, ...(isolation === undefined ? {} : { isolation }) }
  }
  // This app's cache (#47): per group, as the isolation and the artefact
  // ledger are, so one app's cached results are never served to another's.
  const cache = await openRunCache(job, group.criteria, profile, opts.cacheDir, policy.attempts)
  const login = profile.app?.login
  const bootedProfile =
    isolation === undefined || profile.app === undefined
      ? profile
      : { ...profile, app: { ...profile.app, health: { ...profile.app.health, http: isolatedHealthUrl(substituteValues(profile.app.health.http, values), isolation.port) } } }
  const cancelCleanup = isolation === undefined ? undefined : installCancelCleanup(bootedProfile, { ...opts, isolation })
  try {
    if (isolation !== undefined) side?.booted.push({ profile: bootedProfile, isolation })
    const boot = await bootApp(bootedProfile, { ...opts, isolation, root: job.repoPath })
    if (boot.kind === 'blocked') {
      // Each app's provisioning log is its own, named for the app (#75).
      const logName = `provision-${group.name}.log`
      const attached = await writeProvisionLog(job.evidenceDir, boot.logs, rules, logName)
      return {
        criteria: unverifiedAll(boot.reason ?? 'boot did not come up').map((criterion) => (attached ? { ...criterion, evidence: [logName] } : criterion)),
        verdict: 'blocked',
        values,
        ...(isolation === undefined ? {} : { isolation }),
      }
    }
    // Each app is seeded by its own profile's command, and its seed log is
    // its own, named for the app (#240).
    const unseeded = await seedBooted(profile, values, isolation, job.repoPath, job.evidenceDir, rules, execution, `seed-${group.name}.log`)
    if (unseeded !== undefined) {
      return {
        criteria: unverifiedAll(unseeded.reason).map((criterion) => ({ ...criterion, ...unseeded })),
        verdict: 'blocked',
        values,
        ...(isolation === undefined ? {} : { isolation }),
      }
    }
    const mail = mailContextOf(profile, values, opts)
    // Single-use artefacts are a per-run ledger; per app, the ledger starts
    // empty, so one app's checks cannot spend another app's artefacts (#69).
    const artefacts = new Artefacts()
    const target = profile.target === undefined ? undefined : targetContext(profile.target)
    const totp =
      login?.totp === undefined ? undefined : { ...login.totp, ...(login.backupCode === undefined ? {} : { backupCode: login.backupCode.value }) }
    const password = login?.account?.password
    const httpCredential = httpCredentialOf(login)
    // The masks are the union of every app's, built before any app ran, so
    // one app's screenshots cannot publish another app's secret region (#55).
    if (side !== undefined) side.ran = true
    const visual = visualContextOf(profile, masks, opts.visualSession, side)
    const commands = commandCellContextOf(profile, isolation, values, opts)
    const flow = {
      session: opts.flowSession ?? clientSessionFactory(profile, job.repoPath, opts, execution),
      masks,
      suites: profile.suites,
      target,
      ...(commands === undefined ? {} : { commands }),
      totp,
      ...(password === undefined ? {} : { password }),
      ...(httpCredential === undefined ? {} : { httpCredential }),
      mcp: profile.mcp,
      visual,
      a11y: a11yContextOf(profile, visual.comparison, side, group.criteria),
      ...(side === undefined ? {} : { tracesRoot: side.tracesRoot }),
      ...(boot.browserHosts === undefined ? {} : { browserHosts: boot.browserHosts }),
    }
    const ledger = new StackEgressLedger()
    const criteria = await runCriteriaAcrossLanes(
      group.criteria,
      shardCriteria(group.criteria, opts.workers ?? 1, isolatedSuitesOf(profile)),
      { job, profile, rules, values, mail, artefacts, flow, execution, cache, policy, opts, egress: ledger, ...(side?.gate === undefined ? {} : { gate: side.gate }) },
      `sms-cleanup-${group.name}.json`,
    )
    await cleanMail(mail, values.mail_address, job.evidenceDir, `mail-cleanup-${group.name}.json`, rules)
    // Each app's stack is held to its own profile's stubs (#382).
    await ledger.note(boot.egress, isolation, opts)
    const egress = ledger.summary()
    const egressRefused = (target !== undefined && target.undeclared.length > 0) || stackEgressVerdict(egress) === 'refused'
    const verdict = stackVerdictOver(judgeRun({ base: [], head: toSideResults({ criteria }), egressVerdict: egressRefused ? 'refused' : 'allowed' }).verdict, egress)
    return {
      criteria,
      verdict,
      values,
      ...(isolation === undefined ? {} : { isolation }),
      egressRefused,
      egressBlocked: stackEgressVerdict(egress) === 'blocked',
      ...(egress === undefined ? {} : { egress }),
      ...(cache === undefined ? {} : { cacheHits: cache.hits }),
    }
  } finally {
    // The disposer stays installed until the whole several-app run ends, not
    // just this group: the earlier apps' stacks are still up while a later
    // group runs, so a SIGINT mid-run must tear down every started app, not
    // only the one in flight (#55).
    if (cancelCleanup !== undefined) cleanups.push(cancelCleanup)
  }
}

/**
 * The suite names a profile declares isolated (#48): a suite whose command
 * mutates shared state of the app, so a criterion the ledger verifies by it
 * runs against an app of its own instead of the run's shared one.
 */
function isolatedSuitesOf(profile: QaProfile): Set<string> {
  return new Set(profile.suites.filter((suite) => suite.isolated === true).map((suite) => suite.name))
}

/**
 * Everything the lane executor needs to run one criterion: the pieces a run
 * builds once (the job, the shared booted profile, the rules, the run's
 * values, the mail, the run's artefact ledger, the flow context, the
 * detected execution, the run's cache) plus the boot options a shard boots
 * its own app with (#48).
 */
/**
 * What a criterion's browser checks run with: the flow session seam, the
 * masks, the suites, where a trace is kept, and what its visual checks
 * capture with and compare against (#143).
 */
interface FlowContext {
  session?: FlowSessionFactory
  masks: string[]
  visual: VisualContext
  /** What the accessibility audits of its flows and `a11y` checks run with (#149). */
  a11y: A11yContext
  suites: ProfileSuite[]
  target?: FlowTargetContext
  /** What a client run records about its build's network (#223). */
  client?: FlowClientContext
  /** How a run contains a named command (#224); absent when nothing is contained. */
  commands?: CommandCellContext
  totp?: FlowTotpConfig
  problems?: FixtureProblems
  /** The login role's password, from the profile's fixture (#488). */
  password?: string
  /** The login role's API credential, from the profile's fixture (#492): what an http check that asks for it carries. */
  httpCredential?: HttpCredential
  mcp?: ProfileMcpServer[]
  /** Where traces go; beside the evidence directory when the run names none. */
  tracesRoot?: string
  /** Where the browser reaches each stub it reaches, through the relay of the stack the criterion runs against (#454). */
  browserHosts?: BrowserHost[]
}

/**
 * Where a run's mail checks read from (#65): the source the profile declares,
 * addressed with the run's values, behind the reader a mail check waits on.
 * `label` is what a reason calls it.
 */
interface MessageContext {
  sms?: SmsSession
  smsDeclared?: boolean
  label?: string
  /** The receiving provider the profile declares its source to be (#218), by the id its results are written under. */
  authserv?: string
  readMail?: ReadMail
  source?: MailSource
  /** Every address a mail check of this run waited at, for the cleanup. */
  waited: Set<string>
}

/** How a run turns the source a profile declares into an adapter; tests hand in one that reads a fake. */
export type MailSourceFactory = (declared: DeclaredMailSource) => MailSource

function mailContextOf(profile: QaProfile, values: RunValues, opts: { readMail?: ReadMail; mailSource?: MailSourceFactory }): MessageContext {
  const injected = opts.readMail
  const declared: DeclaredMailSource | undefined =
    profile.mail?.source ?? (profile.mail?.inbox === undefined ? undefined : { kind: 'inbox', url: profile.mail.inbox })
  const waited = new Set<string>()
  if (declared === undefined) return { ...(injected === undefined ? {} : { readMail: injected }), waited }
  const source = (opts.mailSource ?? mailSourceOf)({ kind: declared.kind, url: substituteValues(declared.url, values) })
  return {
    // The inbox contract has always been named by its URL alone.
    label: profile.mail?.inbox ?? source.describe,
    ...(declared.authserv === undefined ? {} : { authserv: declared.authserv }),
    readMail: injected ?? mailReader(source),
    source,
    waited,
  }
}

const MAIL_CLEANUP_TIMEOUT_MS = 10_000

/**
 * Delete the mail a run leaves behind (#65), so the address it minted is
 * never found again with stale mail behind it. Only the address the run
 * minted is cleaned: a literal address may be shared, and another run may be
 * waiting at it. What happened is recorded beside the evidence. Cleanup
 * decides nothing: a source that cannot delete is named in the record, and
 * the verdict stands.
 */
async function cleanMail(mail: MessageContext, minted: string | undefined, evidenceDir: string, file: string, rules: readonly RedactionRule[]): Promise<void> {
  if (mail.source === undefined || mail.waited.size === 0) return
  const addresses: Array<{ address: string; deleted?: number; left?: string; error?: string }> = []
  for (const address of mail.waited) {
    if (address !== minted) {
      addresses.push({ address, left: 'not an address this run minted' })
      continue
    }
    try {
      addresses.push({ address, deleted: await mail.source.delete({ address }, AbortSignal.timeout(MAIL_CLEANUP_TIMEOUT_MS)) })
    } catch (error) {
      addresses.push({ address, error: error instanceof Error ? error.message : String(error) })
    }
  }
  await mkdir(evidenceDir, { recursive: true })
  await writeFile(join(evidenceDir, file), `${JSON.stringify(redactValue({ source: mail.source.describe, addresses }, rules), null, 2)}\n`)
}

interface LaneContext {
  job: Job
  profile: QaProfile
  rules: readonly RedactionRule[]
  values: RunValues
  mail: MessageContext
  artefacts: Artefacts
  flow: FlowContext
  execution: ExecutionKind
  cache: RunCacheContext | undefined
  /** The run's flake policy (#50): every criterion in every lane consults the same one. */
  policy: FlakePolicy
  opts: BootOpts & { ledgerFeed?: { dir: string }; readMail?: ReadMail; mailSource?: MailSourceFactory; messageSource?: MessageSourceFactory; flowSession?: FlowSessionFactory; flowDriver?: FlowDriverCapabilities; workers?: number }
  /**
   * The base side's limits (#147): a reason a criterion does not run at all,
   * asked just before it would. A gated criterion is unverified with that
   * reason, and the comparison reports it as not compared.
   */
  gate?: (criterion: JobCriterion) => string | undefined
  /** What the side's booted stacks reached for (#382): a criterion that boots its own stack adds its record here. */
  egress?: StackEgressLedger
}

/**
 * Run one criterion against an app instance of its own (#48). The criterion
 * boots the app under an isolation minted for it — its own compose project,
 * its own host port, its own volumes — so whatever its checks mutate is
 * gone, with the app, when the criterion is done, and no other criterion
 * sharing the run's app can see it. The isolation is recorded in evidence
 * next to the run's, named for the criterion, so a leftover stack is still
 * named for reap (#53). A run against a target has no app to boot, so the
 * criterion runs against the declared target like its neighbours do.
 */
async function runOwnBootCriterion(criterion: JobCriterion, ctx: LaneContext): Promise<CriterionResult> {
  const { job, profile, opts } = ctx
  if (profile.app === undefined)
    return runCriterion(criterion, job, ctx.rules, ctx.values, ctx.mail, ctx.artefacts, ctx.flow, ctx.execution, ctx.cache, ctx.policy, ctx.profile?.commands)
  let shardIsolation: RunIsolation
  try {
    shardIsolation = await isolateRun()
  } catch (error) {
    return { id: criterion.id, outcome: 'unverified', reason: `the criterion's own app did not start: ${(error as Error).message}` }
  }
  await mkdir(job.evidenceDir, { recursive: true })
  // Evidence is published: this names the compose project a leftover stack
  // runs under, which is what an orchestrator needs to reap it (#53).
  await writeFile(
    join(job.evidenceDir, `isolation-${criterion.id}.json`),
    `${JSON.stringify(
      { run_id: shardIsolation.runId, project: shardIsolation.project, started_at: shardIsolation.startedAt, ...(shardIsolation.port === undefined ? {} : { port: shardIsolation.port }) },
      null,
      2,
    )}\n`,
  )
  // The shard keeps the run's values except the identity it now owns: its
  // own run id (the compose project and the mail address name the criterion's
  // app, not the run's), and the host port its app is published on, so a
  // check that names `{{run.app_port}}` names the app this criterion booted.
  const shardValues: RunValues = {
    ...ctx.values,
    id: shardIsolation.runId,
    mail_address: mintedMailAddress(shardIsolation.runId, profile.mail?.domain),
    ...(shardIsolation.port === undefined ? {} : { app_port: String(shardIsolation.port) }),
  }
  delete shardValues.sms_number
  const bootedShard = {
    ...profile,
    app: { ...profile.app, health: { ...profile.app.health, http: isolatedHealthUrl(substituteValues(profile.app.health.http, shardValues), shardIsolation.port) } },
  }
  const cancelCleanup = installCancelCleanup(bootedShard, { ...opts, isolation: shardIsolation })
  let shardEgress: StackEgress | undefined
  try {
    const boot = await bootApp(bootedShard, { ...opts, isolation: shardIsolation, root: job.repoPath })
    if (boot.kind === 'blocked') {
      // What the boot or its image build said (#75, #241) is kept with the
      // criterion it stopped, in the criterion's own evidence directory.
      const logName = `checks/${criterion.id}/${PROVISION_LOG}`
      const attached = await writeProvisionLog(job.evidenceDir, boot.logs, ctx.rules, logName)
      return { id: criterion.id, outcome: 'unverified', reason: boot.reason ?? 'boot did not come up', ...(attached ? { evidence: [logName] } : {}) }
    }
    // An app of the criterion's own starts as empty as the run's did, so it
    // is seeded the same way before the criterion's checks (#240).
    // Its log is in the criterion's own evidence directory, where no app's
    // seed log can have the same name.
    shardEgress = boot.egress
    const unseeded = await seedBooted(bootedShard, shardValues, shardIsolation, job.repoPath, job.evidenceDir, ctx.rules, ctx.execution, `checks/${criterion.id}/${SEED_LOG}`)
    if (unseeded !== undefined) return { id: criterion.id, outcome: 'unverified', ...unseeded }
    // The criterion's artefact ledger starts empty: what its flow checks
    // publish or spend belongs to this app alone, never the run's (#69).
    // The criterion's app carries its own catcher, published on its own port:
    // the source is addressed with the shard's values, not the run's (#65).
    const shardMail = mailContextOf(profile, shardValues, opts)
    // The commands' cell is the shard's too: the app a contained command
    // reaches for is the one this criterion booted, under the project and
    // at the port the shard was given, never the run's shared app (#224).
    const shardCommands = commandCellContextOf(profile, shardIsolation, shardValues, opts)
    // So is its relay: the browser reaches the stubs of the criterion's own stack, never the run's (#454).
    const sharedFlow: FlowContext = { ...ctx.flow }
    delete sharedFlow.browserHosts
    const shardFlow = {
      ...sharedFlow,
      ...(shardCommands === undefined ? {} : { commands: shardCommands }),
      ...(boot.browserHosts === undefined ? {} : { browserHosts: boot.browserHosts }),
    }
    const result = await withSms(usesSms(criterion, profile) ? profile.sms : undefined, shardValues, opts.messageSource,
      join(job.evidenceDir, `sms-cleanup-${criterion.id}.json`), sms =>
        runCriterion(criterion, job, ctx.rules, shardValues, { ...shardMail, sms, smsDeclared: !!profile.sms }, new Artefacts(), shardFlow, ctx.execution, ctx.cache, ctx.policy, profile.commands))
    await cleanMail(shardMail, shardValues.mail_address, job.evidenceDir, `mail-cleanup-${criterion.id}.json`, ctx.rules)
    return result
  } finally {
    // The criterion's app is torn down with the criterion: a sharded run
    // leaves no stack of its own holding a port or a volume the next
    // criterion or run could collide with (#48). The run's own app stays
    // with the run, exactly as an unsharded one does. What the criterion's
    // stack looked up is read first, while its resolver is still up (#382).
    await ctx.egress?.note(shardEgress, shardIsolation, opts).catch(() => {})
    await stopApp(bootedShard, { ...opts, isolation: shardIsolation })
    cancelCleanup()
  }
}

/**
 * Run a job's criteria across the lanes its sharding plan names (#48): the
 * independent ones across the workers against the one booted app, the rest
 * one after another in plan order, booting their own app where the job or a
 * suite declares one. Results come back in plan order whatever the workers
 * did, so a sharded run's result.json reads exactly as a serial run's does.
 *
 * What may be in flight at once (#278). With one worker: nothing, ever. With
 * more: the shared criteria, beside each other, and one sequential criterion
 * with an app of its own beside them. Never two sequential criteria, and
 * never a sequential criterion on the shared app beside a shared criterion.
 */
async function runCriteriaAcrossLanes(criteria: JobCriterion[], lanes: LanePlan, ctx: LaneContext, cleanup = 'sms-cleanup.json'): Promise<CriterionResult[]> {
  const own = new Set(lanes.sequential.filter(lane => lane.ownBoot).map(lane => lane.index))
  const needed = criteria.some((criterion, i) => !own.has(i) && usesSms(criterion, ctx.profile))
  return withSms(needed ? ctx.profile.sms : undefined, ctx.values, ctx.opts.messageSource, join(ctx.job.evidenceDir, cleanup),
    sms => executeLanes(criteria, lanes, { ...ctx, mail: { ...ctx.mail, sms, smsDeclared: !!ctx.profile.sms } }))
}

function checkNeedsSms(check: JobCheck, suites: QaProfile['suites']): boolean {
  return check.kind === 'sms' || JSON.stringify(check).includes('{{run.sms_number}}') ||
    (check.kind === 'flow' && suites.some(suite => suite.name === check.suite && suite.command.includes('{{run.sms_number}}')))
}

function usesSms(criterion: JobCriterion, profile: QaProfile): boolean {
  return (criterion.checks ?? []).some(check => checkNeedsSms(check, profile.suites))
}

async function executeLanes(criteria: JobCriterion[], lanes: LanePlan, ctx: LaneContext): Promise<CriterionResult[]> {
  const results: CriterionResult[] = new Array(criteria.length)
  const criterionAt = (index: number): JobCriterion => {
    const criterion = criteria[index]
    if (criterion === undefined) throw new Error('sharding: the plan named an index that names no criterion')
    return criterion
  }
  const gated = (criterion: JobCriterion): CriterionResult | undefined => {
    const reason = ctx.gate?.(criterion)
    return reason === undefined ? undefined : { id: criterion.id, outcome: 'unverified', reason }
  }
  // A criterion the workers run beside others shares nothing with them: its
  // artefact ledger starts empty, so its flow checks cannot spend or publish
  // what another criterion's do (#69).
  const runShared = async (index: number): Promise<void> => {
    const criterion = criterionAt(index)
    results[index] = gated(criterion) ?? (await runCriterion(criterion, ctx.job, ctx.rules, ctx.values, ctx.mail, new Artefacts(), ctx.flow, ctx.execution, ctx.cache, ctx.policy, ctx.profile?.commands))
  }
  // The sequential criteria share the run's artefact ledger, in plan order:
  // a mail message's link published by one criterion is what the next one
  // consumes, exactly as a serial run hands it over.
  const runSequential = async ({ index, ownBoot }: { index: number; ownBoot: boolean }): Promise<void> => {
    const criterion = criterionAt(index)
    results[index] =
      gated(criterion) ??
      (ownBoot
        ? await runOwnBootCriterion(criterion, ctx)
        : await runCriterion(criterion, ctx.job, ctx.rules, ctx.values, ctx.mail, ctx.artefacts, ctx.flow, ctx.execution, ctx.cache, ctx.policy, ctx.profile?.commands))
  }

  // One worker is the serial run (#278): one criterion at a time, in plan
  // order, whichever lane each belongs to. The lanes decide how a criterion
  // runs (its own ledger, the run's ledger, an app of its own), never that
  // two of them run at once. Starting the sequential lane beside the one
  // shared lane put two criteria on one booted app, and each one's suite
  // undid the other's data.
  if (lanes.shared.length <= 1) {
    const sequential = new Map(lanes.sequential.map((entry) => [entry.index, entry]))
    for (let index = 0; index < criteria.length; index += 1) {
      const entry = sequential.get(index)
      if (entry === undefined) await runShared(index)
      else await runSequential(entry)
    }
    return results
  }

  // More workers: the shared criteria run side by side across the workers,
  // which is what more workers asks for. The sequential criteria still run
  // one at a time, in plan order. One with an app of its own may run while
  // the workers do, because nothing it touches is theirs. One on the shared
  // app (it hands mail on, or it is isolated where there is no app to boot
  // for it) waits until the workers have drained: it never runs beside a
  // shared criterion on the app they share (#278).
  const workers = Promise.all(
    lanes.shared.map(async (slice) => {
      for (const index of slice) await runShared(index)
    }),
  )
  // A worker that throws must not be left unobserved while the sequential
  // lane is still running: the failure is raised when the workers are awaited.
  workers.catch(() => {})
  // An app of its own is something only a profile that boots one can give:
  // on a target or a client build an isolated criterion runs on the shared
  // one like its neighbours, so it waits for the workers like a mail
  // criterion does.
  const ownsApp = (entry: { ownBoot: boolean }): boolean => entry.ownBoot && ctx.profile.app !== undefined
  let drained = false
  for (const entry of lanes.sequential) {
    if (!ownsApp(entry) && !drained) {
      await workers
      drained = true
    }
    await runSequential(entry)
  }
  await workers
  return results
}

/**
 * What a caller asks of the base side (#147). A checkout of the base revision
 * the caller already has is used as it is; without one the run makes a git
 * worktree of `baseRef` and removes it when the base side is done.
 */
export interface BaseSideRequest {
  repoPath?: string
  /** How the base tree is obtained; `prepareBaseCheckout` by default. */
  checkout?: (input: BaseCheckoutInput) => Promise<BaseCheckoutOutcome>
}

/** An app a side booted, with what stopping it takes. */
interface BootedApp {
  profile: QaProfile
  isolation: RunIsolation
}

/**
 * What makes one side of a two-sided run its own (#147). The side reports
 * back through it: every app it booted, so the base's can be torn down
 * whatever happened, and whether it got as far as running checks.
 */
interface SideContext {
  name: 'base' | 'head'
  /** Traces stay beside the evidence directory, never inside what is published (#52). */
  tracesRoot: string
  booted: BootedApp[]
  ran: boolean
  /** The other side's redaction rules, swept over this side's evidence too. */
  extraRules?: readonly RedactionRule[]
  /**
   * The head profile's masks, in force at the base too (#143): both sides
   * black out the same regions, so masking never shows as a difference.
   */
  extraMasks?: readonly string[]
  /**
   * What the head profile audits accessibility under, by criterion (#149).
   * It is in force at the base too: the two sides are compared under one
   * rule set, so a pull request that turns the audit on finds the old debt
   * at the base instead of failing on it.
   */
  headA11y?: (criterionId: string) => { a11y?: ProfileA11y; visual: QaProfile['visual'] } | undefined
  /** On the head side: where the base side saved its screenshots, and why a criterion has none (#143). */
  visualBase?: Extract<VisualComparison, { with: 'base' }>
  /** The base boots from the base tree: where a compose path of the profile lands there. */
  composePath?: (path: string) => string
  /**
   * The prebuilt image each app runs at the base in place of its build
   * (#381), by the key of the head profile that named it (the group's name,
   * or '' for a run of one profile): only images shown to be the base
   * commit's are here.
   */
  baseImages?: ReadonlyMap<string, string>
  /** The tree a client artefact's build command runs in on this side (#75): a checkout of the base, at the base. */
  buildRoot?: string
  gate?: (criterion: JobCriterion) => string | undefined
}

/**
 * What a side's visual checks run with (#143). A run with one side compares
 * with nothing and says why; the base side of a two-sided run only captures;
 * the head side compares its captures with the ones the base side saved.
 */
function visualContextOf(profile: QaProfile, masks: readonly string[], session: VisualSessionFactory | undefined, side: SideContext | undefined): VisualContext {
  const oneSided: VisualComparison = {
    with: 'nothing',
    reason:
      profile.target !== undefined
        ? 'the profile names a running target, which has one side only, so there is no base to compare with'
        : 'nothing ran at a base revision in this run, so there is no base to compare with',
  }
  return {
    ...(session === undefined ? {} : { session }),
    defaults: profile.visual,
    masks: [...new Set([...masks, ...(side?.extraMasks ?? [])])],
    comparison: side === undefined ? oneSided : side.name === 'base' ? { with: 'base-side' } : (side.visualBase ?? oneSided),
    ...(profile.app === undefined ? {} : { appHealth: profile.app.health.http }),
    ...(profile.target === undefined ? {} : { targetUrl: profile.target.url }),
  }
}

/**
 * What a side's accessibility audits run with (#149): the profile's `a11y`
 * section with its defaults, the widths and themes of its `visual` section,
 * and the comparison its visual checks use. The base side takes the head
 * profile's, so both sides are audited under the same rules.
 */
function a11yContextOf(profile: QaProfile, comparison: VisualComparison, side: SideContext | undefined, criteria: readonly JobCriterion[]): A11yContext {
  const head = side?.name === 'base' ? criteria.map((criterion) => side.headA11y?.(criterion.id)).find((entry) => entry !== undefined) : undefined
  const section = head === undefined ? profile.a11y : head.a11y
  return {
    config: a11yConfigOf(section),
    defaults: head === undefined ? profile.visual : head.visual,
    standing: section?.standing === true,
    comparison,
  }
}

/**
 * The base side as the comparison reads it: the raw result of a base that
 * ran, or why none did. `images` are the prebuilt images the base side was
 * offered (#381), and what it did with each.
 */
type BaseSideOutcome =
  | { status: 'executed'; result: RunResult; images?: RunBaseImage[] }
  /** `evidence` is what the base side saved on its way to not running: the log of a provisioning that blocked (#75). */
  | { status: 'not-executed'; reason: string; evidence?: string[]; images?: RunBaseImage[]; egress?: RunEgress; boot?: RunBootFailure }

const NOT_RUN_AT_BASE = 'not run at the base: '

/** How the base side names a base revision with no profile to run under (#147, #419). */
const BASE_HAS_NO_PROFILE = 'the base revision has no usable .qa/ profile'

/** A full commit id: a base ref that is one names the base commit itself (#381). */
const COMMIT_ID = /^[0-9a-f]{40,64}$/i

/**
 * A job has a second side when it boots an app (#147). A target profile is
 * one side by definition (#122), and a profile that cannot be read is the
 * one-sided run's to refuse or to throw on, exactly as before.
 */
async function hasSecondSide(job: Job): Promise<boolean> {
  if ('profiles' in job) return true
  try {
    const profile = await resolveProfileRef(job.repoPath, job.profile, job.targetName)
    // A client has a second side when its profile names a build of the base (#75).
    return profile.app !== undefined || profile.client?.artefact?.base !== undefined
  } catch {
    return false
  }
}

/**
 * The base side boots the base tree's own recipe: its compose file resolves
 * there. A prebuilt image the head's profile named, shown to be the base
 * commit's, runs in place of the build (#381).
 */
function atBaseTree(profile: QaProfile, side: SideContext | undefined, key: string, pins?: CompanionImage[]): QaProfile {
  const matches = pins?.filter((pin) => pin.side === (side?.name ?? 'head') && (pin.profile ?? '') === key)
  if (matches?.length) {
    if (!profile.app || isCommandBoot(profile.app.boot)) throw new Error('companion services require a Compose application on both sides')
    const companions = Object.fromEntries(matches.map((pin) => [pin.service, pinnedImage(pin)]))
    profile = { ...profile, app: { ...profile.app, boot: { ...profile.app.boot, companions } } }
  }
  if (side?.composePath === undefined || profile.app === undefined) return profile
  const prebuilt = side.baseImages?.get(key)
  const image = prebuilt === undefined ? {} : { prebuilt }
  // A command boot names no file: its context is the side's own checkout,
  // which the boot is handed as its root (#379).
  if (isCommandBoot(profile.app.boot)) return prebuilt === undefined ? profile : { ...profile, app: { ...profile.app, boot: { ...profile.app.boot, ...image } } }
  return { ...profile, app: { ...profile.app, boot: { ...profile.app.boot, compose: side.composePath(profile.app.boot.compose), ...image } } }
}

/** Where a path inside the head checkout lands in the base checkout; undefined for a path outside it. */
function intoBaseTree(headRepo: string, baseRepo: string, absolute: string): string | undefined {
  const rel = relative(headRepo, absolute)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return join(baseRepo, rel)
}

/** The job the base side runs: the same plan, against the base tree, writing under `base/`. */
function baseJobOf(job: Job, basePath: string): Job {
  // A relative profile path resolves against the repo path, so it follows the
  // base tree by itself; an absolute one inside the head checkout is moved.
  const ref = (profile: JobProfileRef): JobProfileRef =>
    'inline' in profile || !isAbsolute(profile.path) ? profile : { path: intoBaseTree(job.repoPath, basePath, profile.path) ?? profile.path }
  const evidenceDir = join(job.evidenceDir, 'base')
  if ('profiles' in job)
    return { ...job, repoPath: basePath, evidenceDir, profiles: job.profiles.map((group) => ({ ...group, profile: ref(group.profile) })) }
  return { ...job, repoPath: basePath, evidenceDir, profile: ref(job.profile) }
}

/** A head profile, the key its app is known by on the base side (#381), and the criteria it checks. */
interface HeadProfile {
  key: string
  profile: QaProfile
  criteria: JobCriterion[]
}

/** The head's profiles with the criteria each one checks: where the base side's limits and the head's redaction rules are read from. */
async function headProfilesOf(job: Job): Promise<HeadProfile[]> {
  const groups = 'profiles' in job ? job.profiles : [{ name: '', profile: job.profile, criteria: job.criteria }]
  const loaded: HeadProfile[] = []
  for (const group of groups) {
    try {
      loaded.push({ key: 'profiles' in job ? group.name : '', profile: await resolveProfileRef(job.repoPath, group.profile, job.targetName), criteria: group.criteria })
    } catch {
      // A profile the head cannot read sets no limits; the head side says what is wrong with it.
    }
  }
  return loaded
}

/**
 * The VM boundary's allow list for the job a run executes (#314, phase 4),
 * read with no network: every profile of the job, each labelled as the
 * evidence names it (its name in a plan over several, else its directory).
 * A profile that cannot be read adds nothing and is named; the run in the VM
 * says what is wrong with it, as it would on a runner.
 */
export async function boundaryPolicyOfJob(job: Job): Promise<BoundaryPolicy> {
  const groups = 'profiles' in job ? job.profiles : [{ name: '', profile: job.profile, criteria: job.criteria }]
  const loaded: Array<{ label: string; profile: QaProfile }> = []
  const unread: string[] = []
  for (const group of groups) {
    const label = 'profiles' in job ? group.name : 'path' in group.profile ? group.profile.path : 'the inline profile'
    try {
      loaded.push({ label, profile: await resolveProfileRef(job.repoPath, group.profile, job.targetName) })
    } catch (error) {
      if (error instanceof TargetSelectionError) return { ...boundaryPolicyOf([]), refuse: error.message }
      unread.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return boundaryPolicyOf(loaded, unread)
}

/** Runs compose with these arguments: the seam the image listing resolves compose files through. */
type ComposeConfigRunner = (args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>

/** The project name the listing hands compose: nothing is started under it, compose only needs one to resolve a file. */
const IMAGE_LISTING_PROJECT = 'qare-boundary-images'

/**
 * The images a run inside the VM needs beside the flavour image (#314,
 * ADR-0014, phase 3), read from the job it executes with no network: for
 * each of the head's profiles, a command boot's image, every image its
 * compose file starts or builds from, on the head and, with `baseRepo`, on the
 * base side (the head's profile, the base tree's compose file, as the base
 * side boots it), and `base.image` for the base commit, which the base side
 * can do without. compose resolves each file itself (`config --format json`),
 * so an `include:`, an override or an interpolated name reads as it boots.
 */
export async function stackImagesOf(job: Job, opts: { baseRepo?: string; runCompose?: ComposeConfigRunner; read?: ReadText } = {}): Promise<ImageList> {
  const into = new ImageCollector()
  const runCompose = opts.runCompose ?? ((args, timeoutMs) => defaultRunCompose(args, timeoutMs))
  const read = opts.read ?? ((path: string) => readFile(path, 'utf8').catch(() => undefined))
  const profiles = await headProfilesOf(job)
  // The CLI asks for a base comparison even without an existing base checkout.
  const companions = companionRequests(profiles, job.pairs, true)
  for (const { key, profile } of profiles) {
    const app = profile.app
    if (app === undefined) continue
    const named = key === '' ? '' : `${key} `
    if (isCommandBoot(app.boot)) {
      into.add(app.boot.image, `${named}app.boot.image`)
    } else {
      const head = resolve(job.repoPath, app.boot.compose)
      const sides: Array<{ label: string; file: string }> = [{ label: `head${key === '' ? '' : ` ${key}`}`, file: head }]
      const inBase = opts.baseRepo === undefined ? undefined : intoBaseTree(job.repoPath, opts.baseRepo, head)
      // A base tree without the file has no stack to boot there; the base side says so itself.
      if (inBase !== undefined && (await exists(inBase))) sides.push({ label: `base${key === '' ? '' : ` ${key}`}`, file: inBase })
      for (const side of sides) {
        const config = await runCompose(['-p', IMAGE_LISTING_PROJECT, '-f', side.file, 'config', '--format', 'json'], 60_000).catch((error: unknown) => ({ code: -1, stdout: '', stderr: String(error) }))
        const said = `${config.stderr}`.trim().split('\n').filter((line) => line.trim() !== '').slice(-1)[0]?.trim() ?? ''
        if (config.code !== 0) {
          into.unresolve(`${side.label} compose file ${side.file}`, `compose config exited ${config.code}${said === '' ? '' : `: ${said}`}`)
          continue
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(config.stdout) as unknown
        } catch {
          into.unresolve(`${side.label} compose file ${side.file}`, 'compose config did not answer with JSON')
          continue
        }
        const replaced = (profile.companions ?? []).map(({ service }) => service)
        await composeImages(parsed, { label: side.label, read, into, replaced })
      }
    }
    if (profile.base?.image !== undefined) {
      if (COMMIT_ID.test(job.baseRef)) into.add(baseImageRef(profile.base.image, job.baseRef), `${named}base.image`, true)
      else into.unresolve(`${named}base.image`, `the base ${job.baseRef} is not a full commit, so ${profile.base.image} names no one image`)
    }
  }
  return companions.length ? { ...into.list(), companions } : into.list()
}

/**
 * What `base.criteria` is when the profile says nothing (#381): `ledger` for
 * a booted app, and `all` for a client, whose base is installed from an
 * artefact with no base tree to read a ledger from.
 */
function baseCriteriaOf(profile: QaProfile): { criteria: 'all' | 'ledger' | 'none'; defaulted: boolean } {
  if (profile.base?.criteria !== undefined) return { criteria: profile.base.criteria, defaulted: false }
  return { criteria: profile.client !== undefined ? 'all' : 'ledger', defaulted: true }
}

/**
 * Whether a criterion runs at the base under a ledger limit (#147, #381):
 * when the ledger at the base carries it as active. When the limit is only
 * the default, a criterion whose check is decided against the base runs
 * there whatever the ledger says, because the base decides its outcome: a
 * visual check (#143), an accessibility audit (#149), and a flow check when
 * the profile audits every flow. An explicit `ledger` means the ledger
 * alone.
 */
export function gateOf(profile: QaProfile, carried: ReadonlySet<string>, criterion: JobCriterion): boolean {
  const { criteria, defaulted } = baseCriteriaOf(profile)
  if (criteria === 'all') return true
  if (criteria === 'none') return false
  if (carried.has(criterion.id)) return true
  if (!defaulted) return false
  const standing = profile.a11y?.standing === true
  return (criterion.checks ?? []).some((check) => check.kind === 'visual' || check.kind === 'a11y' || (standing && check.kind === 'flow'))
}

const LEDGER_DEFAULT_NOTE = ' (base.criteria: ledger, the default; base.criteria: all compares every criterion)'

/**
 * The base side's limits, from the profile the run was configured with
 * (#147): `base.criteria: ledger` (the default since #381) runs only the
 * criteria the ledger at the base already carries as active, and
 * `base.budget` bounds the side's wall clock from the moment it starts.
 * Both are read as a reason a criterion does not run, so what the limits
 * leave out is reported, not dropped.
 */
async function baseLimits(
  profiles: HeadProfile[],
  basePath: string,
): Promise<{ nothingToRun: boolean; reason: string; gate: (criterion: JobCriterion) => string | undefined }> {
  const leftOutWhy = new Map<string, string>()
  const budgets = new Map<string, { ms: number; label: string }>()
  const limited = profiles.some(({ profile }) => baseCriteriaOf(profile).criteria === 'ledger')
  let carried = new Set<string>()
  if (limited) {
    try {
      const entries = await new FileLedgerStore(join(basePath, '.qa')).load()
      carried = new Set(entries.filter((entry) => entry.status === 'active').map((entry) => entry.criterion))
    } catch {
      // A ledger that cannot be read carries nothing: nothing runs at the base on its word.
    }
  }
  let defaultNote = ''
  for (const { profile, criteria } of profiles) {
    const { criteria: limit, defaulted } = baseCriteriaOf(profile)
    for (const criterion of criteria) {
      if (profile.base?.budget !== undefined) budgets.set(criterion.id, { ms: parseDurationMs(profile.base.budget), label: profile.base.budget })
      if (gateOf(profile, carried, criterion)) continue
      if (limit === 'none') leftOutWhy.set(criterion.id, `${NOT_RUN_AT_BASE}the profile runs no criteria at the base (base.criteria: none)`)
      else {
        const note = defaulted ? LEDGER_DEFAULT_NOTE : ''
        if (defaulted) defaultNote = LEDGER_DEFAULT_NOTE
        leftOutWhy.set(criterion.id, `${NOT_RUN_AT_BASE}the profile limits the base side to the criteria already in the ledger${note}, and the ledger at the base does not carry ${criterion.id}`)
      }
    }
  }
  const all = profiles.flatMap((entry) => entry.criteria)
  const startedMs = Date.now()
  return {
    nothingToRun: all.length > 0 && all.every((criterion) => leftOutWhy.has(criterion.id)),
    reason: `the profile's limits leave nothing to run at the base: the ledger at the base carries none of the criteria this run checks${defaultNote}`,
    gate: (criterion) => {
      const why = leftOutWhy.get(criterion.id)
      if (why !== undefined) return why
      const budget = budgets.get(criterion.id)
      if (budget !== undefined && Date.now() - startedMs >= budget.ms)
        return `${NOT_RUN_AT_BASE}the base side's time budget of ${budget.label} was spent before this criterion ran`
      return undefined
    },
  }
}

/**
 * Run the plan against the base revision (#147). Nothing here throws into the
 * run: a base that cannot be checked out, will not boot, or stops half way is
 * a named reason, and the head is checked regardless. Every app the base
 * booted is stopped, and a checkout the run made is removed, before the head
 * starts, so the two sides never contend for the machine.
 */
async function runBaseSide(
  job: Job,
  opts: SideOpts,
  request: BaseSideRequest,
  profiles: HeadProfile[],
  headRules: readonly RedactionRule[],
): Promise<BaseSideOutcome> {
  const booted: BootedApp[] = []
  let checkout: BaseCheckout | undefined
  try {
    // A profile that runs nothing at the base costs nothing there: no
    // checkout, no boot, and the result says the run had one side.
    if (profiles.length > 0 && profiles.every(({ profile }) => profile.base?.criteria === 'none'))
      return { status: 'not-executed', reason: 'the profile runs no criteria at the base (base.criteria: none)' }
    // A client's base side is a build of the base, installed from the
    // artefact the profile names (#75). The profile and the artefact's path
    // are the head's, the run's own configuration; a checkout of the base is
    // made only when that artefact is not there and has to be built.
    const clientBase = 'profiles' in job ? undefined : profiles[0]?.profile.client?.artefact?.base
    if (clientBase !== undefined) {
      let buildRoot: string | undefined
      if (clientBase.build !== undefined && !(await exists(resolve(job.repoPath, clientBase.path)))) {
        const built = await (request.checkout ?? prepareBaseCheckout)({
          repoPath: job.repoPath,
          baseRef: job.baseRef,
          headRef: job.headRef,
          ...(request.repoPath === undefined ? {} : { given: request.repoPath }),
        })
        if (!built.ok)
          return {
            status: 'not-executed',
            reason: `the base artefact ${clientBase.path} is not there, and the base revision could not be checked out to build it: ${built.reason}`,
          }
        checkout = built.checkout
        buildRoot = checkout.path
      }
      const limits = await baseLimits(profiles, buildRoot ?? job.repoPath)
      const side: SideContext = {
        name: 'base',
        tracesRoot: resolve(job.evidenceDir, '..', 'traces', 'base'),
        booted,
        ran: false,
        extraRules: headRules,
        gate: limits.gate,
        ...(buildRoot === undefined ? {} : { buildRoot }),
      }
      const baseOpts: SideOpts = { ...opts }
      delete baseOpts.ledgerFeed
      delete baseOpts.quarantineDir
    // The base side reads the build cache and never writes it (#381): the
    // head's build is the one the next run's cache is made from.
    if (opts.buildCache !== undefined) {
      const { from } = opts.buildCache
      if (from === undefined) delete baseOpts.buildCache
      else baseOpts.buildCache = { from }
    }
      if (opts.cacheDir !== undefined) baseOpts.cacheDir = join(opts.cacheDir, 'base')
      const { result } = await runSide({ ...job, evidenceDir: join(job.evidenceDir, 'base') }, baseOpts, side)
      if (side.ran) return { status: 'executed', result }
      const first = result.criteria.find((criterion) => criterion.outcome === 'unverified')
      return {
        status: 'not-executed',
        reason: first?.outcome === 'unverified' ? first.reason : `the base side reached no check (verdict ${result.verdict})`,
        ...(first?.evidence === undefined ? {} : { evidence: first.evidence }),
      }
    }
    const outcome = await (request.checkout ?? prepareBaseCheckout)({
      repoPath: job.repoPath,
      baseRef: job.baseRef,
      headRef: job.headRef,
      ...(request.repoPath === undefined ? {} : { given: request.repoPath }),
    })
    if (!outcome.ok) return { status: 'not-executed', reason: outcome.reason }
    checkout = outcome.checkout
    const basePath = checkout.path
    const limits = await baseLimits(profiles, basePath)
    if (limits.nothingToRun) return { status: 'not-executed', reason: limits.reason }
    // The prebuilt images the head's profiles name for the base (#381),
    // each used only when it shows it was built from the base commit.
    const commit = COMMIT_ID.test(job.baseRef) ? job.baseRef : checkout.commit
    const images: RunBaseImage[] = []
    const baseImages = new Map<string, string>()
    for (const { key, profile } of profiles) {
      if (profile.base?.image === undefined || profile.app === undefined) continue
      const record = await resolveBaseImage(profile.base.image, commit, opts.runDocker ?? defaultRunDocker)
      images.push(record)
      if (record.used) baseImages.set(key, record.digest ?? record.ref)
    }
    const offered = images.length === 0 ? {} : { images }
    const side: SideContext = {
      name: 'base',
      tracesRoot: resolve(job.evidenceDir, '..', 'traces', 'base'),
      booted,
      ran: false,
      extraRules: headRules,
      extraMasks: profiles.flatMap(({ profile }) => profile.redact?.masks ?? []),
      headA11y: (criterionId) => {
        const owner = profiles.find(({ criteria }) => criteria.some((criterion) => criterion.id === criterionId))?.profile
        return owner === undefined ? undefined : { ...(owner.a11y === undefined ? {} : { a11y: owner.a11y }), visual: owner.visual }
      },
      composePath: (path) => intoBaseTree(job.repoPath, basePath, resolve(path)) ?? (isAbsolute(path) ? path : resolve(basePath, path)),
      baseImages,
      gate: limits.gate,
    }
    // The base side is a comparison, not a record: it feeds no ledger and
    // quarantines nothing, it boots under isolations of its own whatever the
    // caller carried for the head, and its cache is its own, because both
    // sides resolve the same two revisions and would otherwise share keys.
    const baseOpts: SideOpts = { ...opts }
    delete baseOpts.isolation
    delete baseOpts.ledgerFeed
    delete baseOpts.quarantineDir
    // The base side reads the build cache and never writes it (#381): the
    // head's build is the one the next run's cache is made from.
    if (opts.buildCache !== undefined) {
      const { from } = opts.buildCache
      if (from === undefined) delete baseOpts.buildCache
      else baseOpts.buildCache = { from }
    }
    if (opts.cacheDir !== undefined) baseOpts.cacheDir = join(opts.cacheDir, 'base')
    const { result } = await runSide(baseJobOf(job, basePath), baseOpts, side)
    if (!side.ran) {
      const first = result.criteria.find((criterion) => criterion.outcome === 'unverified')
      return {
        status: 'not-executed',
        reason: first?.outcome === 'unverified' ? first.reason : `the base side reached no check (verdict ${result.verdict})`,
        // What stopped the side is kept with it: a seed that failed at the
        // base left its log there (#240), as a blocked provisioning does.
        ...(first?.evidence === undefined ? {} : { evidence: first.evidence }),
        // A stack that did not come up at the base names its services, and
        // what it looked up before it failed (#407).
        ...(result.egress === undefined ? {} : { egress: result.egress }),
        ...(result.boot === undefined ? {} : { boot: result.boot }),
        ...offered,
      }
    }
    return { status: 'executed', result, ...offered }
  } catch (error) {
    return { status: 'not-executed', reason: `the base side stopped before it finished: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    const downTimeoutMs = opts.downTimeoutMs !== undefined && opts.downTimeoutMs > 0 ? opts.downTimeoutMs : CANCEL_DOWN_TIMEOUT_MS
    for (const app of booted) await stopApp(app.profile, { ...opts, isolation: app.isolation, downTimeoutMs })
    try {
      await checkout?.dispose()
    } catch (error) {
      console.error(`the base checkout could not be removed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * Both sides of a run (#147): the base, then the head, then the comparison.
 * The head is the verdict source, as it always was. The base only says which
 * head failures are regressions, so nothing the base does can turn a
 * criterion green, and what was not run there is "not compared".
 */
async function runBothSides(job: Job, opts: SideOpts, request: BaseSideRequest, profiles: HeadProfile[]): Promise<RunJobOutcome> {
  const startedAt = new Date().toISOString()
  const headRules = profiles.flatMap(({ profile }) => [
    ...redactionRules(profile.redact),
    ...valueRules(loginSecrets(profile.app?.login)),
  ])
  const base = await runBaseSide(job, opts, request, profiles, headRules)
  // The comparison is what the ledger hears about, once, so the head side
  // feeds nothing itself.
  const headOpts: SideOpts = { ...opts }
  delete headOpts.ledgerFeed
  const headSide: SideContext = {
    name: 'head',
    tracesRoot: resolve(job.evidenceDir, '..', 'traces', 'head'),
    booted: [],
    ran: false,
    // The base screenshots of a visual check are the ones the base side just
    // saved (#143): there is no second way to capture a base.
    visualBase: {
      with: 'base',
      evidenceDir: join(job.evidenceDir, 'base'),
      why: (criterionId) => noBaseScreenshots(base, criterionId),
      noProfile: (criterionId) => baseHasNoProfile(base, criterionId),
    },
  }
  const head = await runSide({ ...job, evidenceDir: join(job.evidenceDir, 'head') }, headOpts, headSide)
  const compared = redactResult(compareSides(job, head.result, base, startedAt), [...BUILTIN_REDACTION_RULES, ...headRules])
  await mkdir(job.evidenceDir, { recursive: true })
  await writeFile(join(job.evidenceDir, 'result.json'), `${JSON.stringify(compared, null, 2)}\n`)
  await feedIfOptedIn(opts, job, compared)
  return {
    result: compared,
    ...(head.isolation === undefined ? {} : { isolation: head.isolation }),
    ...(head.isolations === undefined ? {} : { isolations: head.isolations }),
  }
}

/**
 * Why the base revision had no profile to run a criterion under, or
 * undefined when it had one (#419). Only this cause makes an inferred audit
 * advisory: a base that has a profile and would not boot is a fault, and its
 * audits stay unverified.
 */
function baseHasNoProfile(base: BaseSideOutcome, criterionId: string): string | undefined {
  const atBase = base.status === 'executed' ? base.result.criteria.find((entry) => entry.id === criterionId) : undefined
  const reason = base.status === 'not-executed' ? base.reason : atBase?.outcome === 'unverified' ? atBase.reason : undefined
  return reason?.startsWith(BASE_HAS_NO_PROFILE) === true ? BASE_HAS_NO_PROFILE : undefined
}

/** Why the base side saved no screenshots for a criterion's visual check (#143). */
function noBaseScreenshots(base: BaseSideOutcome, criterionId: string): string {
  if (base.status === 'not-executed') return `the base side did not run: ${base.reason}`
  const criterion = base.result.criteria.find((entry) => entry.id === criterionId)
  if (criterion?.outcome !== 'unverified') return 'the base side saved nothing for this check'
  return criterion.reason.startsWith(NOT_RUN_AT_BASE) ? criterion.reason : `unverified at the base: ${criterion.reason}`
}

/**
 * The comparison of the two sides, decided in code (rule 3). Each head
 * criterion carries what the base showed for it, and the judge computes the
 * regressions from the executed outcomes of both: proven at the base, failed
 * at the head. A base outcome that is not an executed pass or failure is
 * `not-compared`, with its reason, and takes no part in that.
 */
function compareSides(job: Job, head: RunResult, base: BaseSideOutcome, startedAt: string): RunResult {
  const under = (side: 'base' | 'head', paths: string[]): string[] => paths.map((path) => `${side}/${path}`)
  const atBase = new Map((base.status === 'executed' ? base.result.criteria : []).map((criterion) => [criterion.id, criterion]))
  const baseOf = (id: string): CriterionBase => {
    if (base.status === 'not-executed')
      return {
        outcome: 'not-compared',
        reason: `the base side did not run: ${base.reason}`,
        ...(base.evidence === undefined || base.evidence.length === 0 ? {} : { evidence: under('base', base.evidence) }),
      }
    const criterion = atBase.get(id)
    if (criterion === undefined) return { outcome: 'not-compared', reason: 'the base side reported nothing for this criterion' }
    const evidence = under('base', evidenceOf(criterion))
    const saved = evidence.length === 0 ? {} : { evidence }
    if (criterion.outcome !== 'unverified') return { outcome: criterion.outcome, ...saved }
    return {
      outcome: 'not-compared',
      reason: criterion.reason.startsWith(NOT_RUN_AT_BASE) ? criterion.reason : `unverified at the base: ${criterion.reason}`,
      ...saved,
    }
  }
  const criteria: CriterionResult[] = head.criteria.map((criterion) => ({
    ...criterion,
    ...('evidence' in criterion && criterion.evidence !== undefined ? { evidence: under('head', criterion.evidence) } : {}),
    base: baseOf(criterion.id),
  }))
  // The judge is handed both sides, and it alone says what regressed.
  const regressed = new Set(
    judgeRun({ base: toBaseSideResults({ criteria }), head: toSideResults({ criteria }) }).regressions.map((regression) => regression.criterionId),
  )
  // What the base side's stack reached for (#382): a base that looked up a
  // name no stub declares refuses the run as the head would, because stubs
  // merge first, so the base boots against them too.
  const baseEgress = base.status === 'executed' ? base.result.egress : undefined
  // A base that did not come up keeps what its stack looked up and each of its services (#407); it decides no verdict.
  const recordedEgress = base.status === 'executed' ? baseEgress : base.egress
  const offered = {
    ...(base.images === undefined ? {} : { images: base.images }),
    ...(recordedEgress === undefined ? {} : { egress: recordedEgress }),
    ...(base.status === 'not-executed' && base.boot !== undefined ? { boot: base.boot } : {}),
  }
  const status: RunBase =
    base.status === 'executed' ? { ref: job.baseRef, status: 'executed', ...offered } : { ref: job.baseRef, status: 'not-executed', reason: base.reason, ...offered }
  // A client's two sides are two builds (#75): the result names the one the
  // base was provisioned from, and claims a comparison only when it ran.
  const baseArtefact = base.status === 'executed' ? base.result.client?.artefact : undefined
  const client =
    head.client === undefined
      ? {}
      : {
          client: {
            ...head.client,
            comparison: base.status === 'executed' ? ('base' as const) : ('none' as const),
            ...(baseArtefact === undefined ? {} : { base: baseArtefact }),
          },
        }
  return {
    ...head,
    ...client,
    ...(base.status === 'executed' && base.result.companions ? { companions: [...base.result.companions, ...(head.companions ?? [])] } : {}),
    verdict: stackEgressVerdict(baseEgress) === 'refused' ? mergeVerdicts([head.verdict, 'refused']) : head.verdict,
    criteria: criteria.map((criterion) => {
      if (criterion.outcome !== 'failed') return criterion
      if (regressed.has(criterion.id)) return { ...criterion, regression: true }
      return criterion.base?.outcome === 'failed' ? { ...criterion, regression: false } : criterion
    }),
    base: status,
    startedAt,
    finishedAt: new Date().toISOString(),
  }
}

/**
 * Write the result of a run that never started inside its boundary (#314):
 * the VM was asked for and the runner could not have it (refused), or the VM
 * did not boot, finish or hand back its evidence (blocked). Every criterion is
 * unverified, naming why, so judge and the report treat it like any other
 * refused or blocked run, and the runner's record of the boundary rides the
 * environment. Nothing is provisioned and nothing of the pull request runs.
 */
export async function refuseWholeRun(job: Job, verdict: 'refused' | 'blocked', reason: string, boundary?: RunBoundary): Promise<RunResult> {
  const startedAt = new Date().toISOString()
  const execution = detectExecution()
  const readable = (ref: JobProfileRef): Promise<QaProfile | undefined> => resolveProfileRef(job.repoPath, ref, job.targetName).catch(() => undefined)
  let finished: { result: RunResult }
  if ('profiles' in job) {
    const criteria = job.profiles.flatMap((group) => group.criteria.map((criterion) => ({ id: criterion.id, outcome: 'unverified' as const, reason })))
    const profiles = job.profiles.map((group) => ({ name: group.name, verdict, criteria: group.criteria.map((criterion) => criterion.id), profile: group.profile }))
    const rules = [...BUILTIN_REDACTION_RULES, ...(await headProfilesOf(job)).flatMap(({ profile }) => profileRules(profile))]
    finished = await finishRun(job, { schemaVersion: RESULT_SCHEMA_VERSION, verdict, criteria, startedAt, profiles }, rules, undefined, execution)
  } else {
    const profile = await readable(job.profile)
    const criteria = job.criteria.map((criterion) => ({ id: criterion.id, outcome: 'unverified' as const, reason }))
    finished = await finishRun(
      job,
      { schemaVersion: RESULT_SCHEMA_VERSION, verdict, criteria, startedAt, ...(profile === undefined ? {} : profileNote(profile)) },
      profile === undefined ? BUILTIN_REDACTION_RULES : profileRules(profile),
      undefined,
      execution,
    )
  }
  if (boundary !== undefined && finished.result.environment !== undefined) {
    finished.result.environment.boundary = boundary
    await writeFile(join(job.evidenceDir, 'result.json'), `${JSON.stringify(finished.result, null, 2)}\n`)
  }
  return finished.result
}

/** Refuse the whole run without booting: every criterion is reported unverified, naming the gap. */
async function refuseRun(
  job: SingleProfileJob,
  opts: BootOpts & { ledgerFeed?: { dir: string }; host?: HostProbes },
  rules: readonly RedactionRule[],
  reason: string,
  targetNote: ProfileNote = {},
  isolation?: RunIsolation,
  execution: ExecutionKind = detectExecution(),
  startedAt: string = new Date().toISOString(),
): Promise<{ result: RunResult; isolation?: RunIsolation }> {
  const criteria: CriterionResult[] = job.criteria.map((criterion) => ({
    id: criterion.id,
    outcome: 'unverified',
    reason,
  }))
  // The wall clock starts when the run did, not when the refusal did: work
  // done before the refusal (profile resolution, isolation) is time the run
  // spent (#51).
  const finished = await finishRun(job, { schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'refused', criteria, startedAt, ...targetNote }, rules, undefined, execution, opts.host)
  await feedIfOptedIn(opts, job, finished.result)
  return { result: finished.result, ...(isolation === undefined ? {} : { isolation }) }
}

/**
 * On cancel (SIGINT/SIGTERM) the run stops its own compose project before the
 * process exits (#53): a canceled run must not leave its stack holding the
 * port and network the next run could otherwise queue behind. The handlers are
 * removed when the run finishes normally, so an exit qare chose carries no
 * stale cleanup. The down is bounded, so a compose call that never settles
 * cannot hold the exit open, and the exit waits for every canceled run's down,
 * so two runs sharing a process never leave the later run's stack behind the
 * earlier run's exit (#53).
 */
const pendingStops = new Set<Promise<void>>()

export function installCancelCleanup(profile: QaProfile, opts: BootOpts): () => void {
  const stop = (): void => {
    // The compose children this run still has in flight are killed first, so
    // no orphaned up can keep provisioning the project after the down has
    // run (#53). Only this run's project is killed: a concurrent run in the
    // same process must not lose its own children to this cancellation. A
    // caller-carried isolation naming a project outside the harness namespace
    // is never addressed: neither the kill nor the down touches it (#53).
    const isolation = opts.isolation
    if (isolation !== undefined && hasMintedProject(isolation)) killActiveCompose(isolation.project)
    // A caller override at or below 0 would opt the cancellation out of its
    // own guarantee, so it is normalized to the default bound.
    const downTimeoutMs = opts.downTimeoutMs !== undefined && opts.downTimeoutMs > 0 ? opts.downTimeoutMs : CANCEL_DOWN_TIMEOUT_MS
    const stopped = stopApp(profile, { ...opts, downTimeoutMs }).catch(() => {})
    // The deadline is the exit guarantee: when the down hangs past it, the
    // timeout is reported, the wait resolves anyway, and the exit runs,
    // leaving the stack to reap (#53).
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const entry = Promise.race([
      stopped,
      new Promise<void>((resolve) => {
        timeoutTimer = setTimeout(() => {
          console.error(
            `canceled run ${isolation?.runId ?? ''}: the compose down did not settle within ${downTimeoutMs}ms; the leftover stack is left for reap`,
          )
          resolve()
        }, downTimeoutMs)
      }),
    ])
    pendingStops.add(entry)
    void entry.finally(() => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      pendingStops.delete(entry)
      if (pendingStops.size === 0) process.exit(4)
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  return () => {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

/**
 * Walk every user-authored string that can carry a `{{run.<name>}}` reference and
 * reject unknown names before anything boots. The seed command is validated here
 * although it runs only once the app is up (#240), so a bad name in the seed is
 * refused before its app boots and never costs a boot. In a several-app run
 * each app's strings are walked as that app's turn comes, so the refusal is
 * before that app boots, not before the first one does. The driver's own declaration is walked the
 * same way: a flow naming an action the driver lacks refuses the run before
 * anything boots, naming the action and the driver (#70).
 */
function validatePlanValues(criteria: JobCriterion[], profile: QaProfile, values: RunValues, flowDriver: FlowDriverCapabilities): void {
  if (profile.app !== undefined) {
    validateValueReferences(profile.app.seed.command, values, 'app.seed.command')
    // The seed is spawned without a shell, as a command check is (#240): one
    // that needs a shell is refused here, before anything boots.
    const unrunnable = unrunnableSeedReason(substituteValues(profile.app.seed.command, values))
    if (unrunnable !== undefined) throw new JobValidationError('app.seed.command', unrunnable)
    // The health URL may name the port the run publishes the app on (#53).
    validateValueReferences(profile.app.health.http, values, 'app.health.http')
  }
  // A mail source may be published behind a port the run mints (#65).
  if (profile.mail?.source !== undefined) validateValueReferences(profile.mail.source.url, values, 'mail.source.url')
  // Validate references before boot. Only a successful reservation supplies a runtime value.
  if (profile.sms !== undefined) {
    validateValueReferences(profile.sms.source.url, values, 'sms.source.url')
    values = { ...values, sms_number: profile.sms.range.first }
  }
  // Message artefact names are validated in walk order: a check may only read an
  // artefact from a message check that has already run (#69),
  // and only for the fields that check actually exposes (#64).
  const messageChecks = new Map<string, { count: number; code: boolean }>()
  const unserved = undeclaredCheckKinds(flowDriver)
  for (const [criterionIndex, criterion] of criteria.entries()) {
    for (const [checkIndex, check] of (criterion.checks ?? []).entries()) {
      const base = `criteria[${criterionIndex}].checks[${checkIndex}]`
      // A check kind the driver serves with a seam it does not have is
      // refused like an action it lacks (#72), before anything boots.
      if (unserved.includes(check.kind))
        throw new JobValidationError(`${base}.kind`, `a ${check.kind} check is not one the ${flowDriver.name} driver declares, so the plan cannot run against it`)
      if (check.kind === 'mail' || check.kind === 'sms') {
        if (check.kind === 'mail') {
          validateValueReferences(check.address, values, `${base}.address`)
          if (check.from !== undefined) validateValueReferences(check.from, values, `${base}.from`)
          if (check.subject !== undefined) validateValueReferences(check.subject, values, `${base}.subject`)
        }
        if (check.body !== undefined) validateValueReferences(check.body, values, `${base}.body`)
        if (check.name !== undefined) {
          const key = `${check.kind}.${check.name}`
          const seen = messageChecks.get(key) ?? { count: 0, code: false }
          messageChecks.set(key, { count: seen.count + 1, code: seen.code || check.code !== undefined })
        }
        continue
      }
      if (check.kind === 'a11y' && check.url !== undefined) {
        // The page an a11y check audits is named as a visual check names
        // its page (#149): it may carry run values, and stays on the target.
        validateValueReferences(check.url, values, `${base}.url`)
        if (profile.target !== undefined && check.url.startsWith('/') && pathOnTarget(profile.target.url, check.url) === undefined)
          throw new JobValidationError(`${base}.url`, `the path ${JSON.stringify(check.url)} climbs out of the target ${profile.target.url}; a path on the target stays below its URL`)
      }
      if (check.kind === 'flow' || check.kind === 'a11y') {
        // Flow strings and the command of the suite a flow names carry run
        // values too, such as {{run.target_url}} (#122), and may read a mail
        // check's one-time code or link (#64). Braces that are neither are
        // the page's or the suite's own, and pass through untouched.
        const allow = (field: string) => (name: string): boolean => {
          if (name.startsWith('run.')) return false
          if (!name.startsWith('mail.') && !name.startsWith('sms.')) return true
          validateMessageArtefactName(name, messageChecks, field)
          return true
        }
        for (const [actionIndex, action] of (check.actions ?? []).entries()) {
          if (!flowDriver.actions.includes(action.action))
            throw new JobValidationError(
              `${base}.actions[${actionIndex}].action`,
              `flow action ${JSON.stringify(action.action)} is not one of the actions the ${flowDriver.name} driver declares, so the plan cannot run against it`,
            )
          mapFlowStrings(action, (value, field) => {
            validateValueReferences(value, values, `${base}.actions[${actionIndex}].${field}`, allow(`${base}.actions[${actionIndex}].${field}`))
            return value
          })
          if (profile.target !== undefined && action.action === 'open' && action.url.startsWith('/') && pathOnTarget(profile.target.url, action.url) === undefined)
            throw new JobValidationError(`${base}.actions[${actionIndex}].url`, `the path ${JSON.stringify(action.url)} climbs out of the target ${profile.target.url}; a path on the target stays below its URL`)
          if (profile.target !== undefined && action.action === 'assertUrl' && pathOnTarget(profile.target.url, action.path) === undefined)
            throw new JobValidationError(`${base}.actions[${actionIndex}].path`, `the asserted path ${JSON.stringify(action.path)} climbs out of the target ${profile.target.url}; a path on the target stays below its URL`)
          // A desktop build is opened by a path inside it (#72): a full URL
          // is something its driver cannot open, so the plan is refused here
          // rather than the action failing once the build is up. A value the
          // run fills in is held to the same rule when the action runs.
          if (profile.client !== undefined && action.action === 'open' && !action.url.includes('{{')) {
            const problem = applicationPathProblem(action.url)
            if (problem !== undefined) throw new JobValidationError(`${base}.actions[${actionIndex}].url`, problem)
          }
        }
        if (check.kind === 'a11y') continue
        const suiteIndex = check.suite === undefined ? -1 : profile.suites.findIndex((suite) => suite.name === check.suite)
        const suite = profile.suites[suiteIndex]
        if (suite !== undefined) validateRunReferences(suite.command, values, `suites[${suiteIndex}].command`)
        continue
      }
      if (check.kind === 'visual') {
        // The page a visual check captures may name run values, and on a
        // target it is a path below the target URL, like a flow's (#143).
        if (check.url !== undefined) {
          validateValueReferences(check.url, values, `${base}.url`)
          if (profile.target !== undefined && check.url.startsWith('/') && pathOnTarget(profile.target.url, check.url) === undefined)
            throw new JobValidationError(`${base}.url`, `the path ${JSON.stringify(check.url)} climbs out of the target ${profile.target.url}; a path on the target stays below its URL`)
        }
        continue
      }
      if (check.kind === 'tool') {
        // A tool check calls a tool the profile named, either in the driver
        // mapping or in the allowlist (#94): anything else would reach a host
        // tool the profile never declared, so the plan refuses here.
        // A tool check runs in the execute step, so only the tools of
        // servers allowed there are reachable (#94): the steps gate holds
        // against the run, not just the planner.
        const registered = new Set(
          (profile.mcp ?? [])
            .filter((entry) => entry.steps.includes('execute'))
            .flatMap((entry) => [...entry.tools, ...Object.values(entry.driver ?? {}).map((map) => map.tool)]),
        )
        if (!registered.has(check.tool))
          throw new JobValidationError(
            `${base}.tool`,
            `refused: ${JSON.stringify(check.tool)} is not a tool the profile's MCP servers register for the execute step; a tool check calls only a tool the profile named`,
          )
        const allow = (field: string) => (name: string): boolean => {
          if (!name.startsWith('mail.')) return false
          validateMessageArtefactName(name, messageChecks, field)
          return true
        }
        for (const [key, value] of Object.entries(check.args ?? {})) {
          if (key.includes('{{'))
            throw new JobValidationError(`${base}.args.${key}`, 'an argument name names a variable and is not a substitution site; put the reference in the value')
          validateValueReferences(value, values, `${base}.args.${key}`, allow(`${base}.args.${key}`))
        }
        for (const [index, assertion] of check.assert.entries()) {
          const assertionBase = `${base}.assert[${index}]`
          for (const field of ['contains', 'matches'] as const) {
            const value = assertion[field]
            if (value !== undefined) validateValueReferences(value, values, `${assertionBase}.${field}`, allow(`${assertionBase}.${field}`))
          }
          if (typeof assertion.equals === 'string')
            validateValueReferences(assertion.equals, values, `${assertionBase}.equals`, allow(`${assertionBase}.equals`))
        }
        continue
      }
      if (check.kind === 'http') {
        validateHttpCheck(check, profile, values, base)
        continue
      }
      if (check.kind === 'pr-template') continue
      const allow = (field: string) => (name: string): boolean => {
        if (!name.startsWith('mail.') && !name.startsWith('sms.')) return false
        validateMessageArtefactName(name, messageChecks, field)
        return true
      }
      validateValueReferences(check.run, values, `${base}.run`, allow(`${base}.run`))
      if (check.cwd !== undefined) validateValueReferences(check.cwd, values, `${base}.cwd`, allow(`${base}.cwd`))
      for (const [key, value] of Object.entries(check.env ?? {})) {
        if (key.includes('{{'))
          throw new JobValidationError(`${base}.env.${key}`, 'an env key names a variable and is not a substitution site; put the reference in the value')
        validateValueReferences(value, values, `${base}.env.${key}`, allow(`${base}.env.${key}`))
      }
    }
  }
}

/**
 * Fail closed on a `{{mail.<name>.<field>}}` reference the runner cannot honor:
 * an unknown field, a mail check that has not run yet, or a name that two earlier
 * mail checks share. The seed command and a mail check's own matchers never carry
 * artefact references at all: a mail artefact does not exist before a run starts.
 */
function validateMessageArtefactName(name: string, messageChecks: Map<string, { count: number; code: boolean }>, field: string): void {
  const parts = name.split('.')
  const [kind, checkName, artefact] = parts
  if ((kind !== 'mail' && kind !== 'sms') || checkName === undefined || (artefact !== 'link' && artefact !== 'code') || parts.length !== 3) {
    throw new JobValidationError(field, `unknown artefact ${JSON.stringify(`{{${name}}}`)}; a ${kind} check exposes {{${kind}.<name>.link}}, the first link in the message it read, and {{${kind}.<name>.code}}, the one-time code read from its body, and a ${kind} check name carries no dot`)
  }
  const entry = messageChecks.get(`${kind}.${checkName}`)
  if (entry === undefined) {
    throw new JobValidationError(field, `no ${kind} check named ${checkName} runs before this check; an artefact is read from a ${kind} check that has already waited for its message`)
  }
  if (entry.count > 1) {
    throw new JobValidationError(field, `${entry.count} earlier ${kind} checks are named ${checkName}; the artefact reference is ambiguous, so rename one of them`)
  }
  if (artefact === 'code' && !entry.code) {
    throw new JobValidationError(field, `the ${kind} check named ${checkName} declares no code section, so it exposes no {{${kind}.${checkName}.code}}; give it a code section with a pattern, or read {{${kind}.${checkName}.link}}`)
  }
}

async function feedIfOptedIn(
  opts: { ledgerFeed?: { dir: string } },
  job: Job,
  result: RunResult,
): Promise<void> {
  if (!opts.ledgerFeed) return
  await feedRunLedger(
    opts.ledgerFeed.dir,
    { id: job.id, headRef: job.headRef },
    result.verdict,
    result.criteria.map((criterion) => ({ criterionId: criterion.id, outcome: criterion.outcome })),
  )
}

async function resolveProfileRef(repoPath: string, ref: JobProfileRef, targetName?: string): Promise<QaProfile> {
  if ('inline' in ref) return selectTarget(validateProfileConfig(ref.inline), targetName)
  const dir = resolve(repoPath, ref.path)
  // A profile that lives directly in .qa/ shares the root's fixtures and
  // stubs when it keeps none of its own, exactly as discovery loads it (#55).
  const qaDir = resolve(repoPath, '.qa')
  const shared = dirname(dir) === qaDir ? { resources: qaDir } : undefined
  // The two layouts are mutually exclusive wherever they are read, not only
  // at discovery (#55): a named profile loaded from a repository whose .qa
  // root also carries a config.yml is a layout nobody can select from, so the
  // run refuses instead of reading whichever one it happens to find.
  if (dirname(dir) === qaDir && (await exists(join(qaDir, 'config.yml'))) && (await exists(join(dir, 'config.yml'))))
    throw new Error(
      `either one profile at ${qaDir}, or named profiles in its subdirectories, not both; the job names ${ref.path}, and the root form at ${join(qaDir, 'config.yml')} cannot be read alongside it`,
    )
  return selectTarget(await loadProfile(dir, shared), targetName)
}

function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false)
}

/** A later check can repeat an earlier sign-in code, even across workers. */
async function sweepLoginValues(job: Job, rules: RedactionRule[], values: string[]): Promise<void> {
  if (!values.length) return
  const sweep = valueRules([...new Set(values)])
  rules.push(...sweep)
  if (await exists(job.evidenceDir)) await redactEvidenceDir(job.evidenceDir, sweep)
}

async function finishRun(
  job: Job,
  result: RunResult,
  rules: readonly RedactionRule[],
  values?: RunValues,
  execution: ExecutionKind = detectExecution(),
  host?: HostProbes,
): Promise<{ result: RunResult }> {
  // The run records where and with which versions it executed (issue #91):
  // the same fact the evidence comment states, written before redaction so
  // the version set is part of the published result itself. The kind of host
  // is part of where (#76): every result names the one that produced it.
  // The wall clock (#51) rides the result: the caller names when the run
  // started, and the result names when it was written.
  const full: RunResult = redactResult(
    { ...result, job: { id: job.id }, environment: runEnvironment(execution, undefined, undefined, detectHost(host)), finishedAt: new Date().toISOString() },
    rules,
  )
  await mkdir(job.evidenceDir, { recursive: true })
  await writeFile(join(job.evidenceDir, 'result.json'), `${JSON.stringify(full, null, 2)}\n`)
  if (full.target?.name !== undefined || full.target?.revision !== undefined || full.target?.expectedRevision !== undefined ||
      full.target?.dataset !== undefined || full.target?.expectedDataset !== undefined)
    await writeFile(join(job.evidenceDir, 'target.json'), `${JSON.stringify(full.target, null, 2)}\n`)
  if (values !== undefined) {
    // Evidence is published, so the minted values go through the same redaction
    // sweep as everything else the run writes (#68).
    const text = redactText(JSON.stringify(values, null, 2), rules)
    await writeFile(join(job.evidenceDir, 'values.json'), `${text}\n`)
  }
  return { result: full }
}

/**
 * The run's check cache (#47). A criterion whose inputs have not moved — the
 * same checks as authored, the same plan, the same profile, the same base and
 * head revisions — replays the result the earlier run published instead of
 * re-running the checks, so a second run spends its time on what moved.
 */
interface RunCacheContext {
  cache: FileCheckCache
  baseSha: string
  headSha: string
  planHash: string
  profileHash: string
  /** The flake bound this run judged under (#50): a result proven under one bound is not the result of another. */
  flakeAttempts: number
  hits: Array<{ criterion: string; key: string }>
}

/**
 * Open the run's cache, or leave the run uncached. The key speaks in
 * revisions, not in refs, so the job's refs are resolved once here; a run
 * that cannot name what it checked out executes uncached rather than risking
 * a false hit, and says so on stderr where the driver can read it.
 */
async function openRunCache(job: Job, criteria: JobCriterion[], profile: QaProfile, cacheDir: string | undefined, flakeAttempts = 1): Promise<RunCacheContext | undefined> {
  // Login inputs can change without changing a reference in the profile.
  if (profile.target?.login) return undefined
  // A deployment can be reseeded at any time. The checkout cache knows
  // neither its observed dataset nor when it was last reset.
  if (cacheDir === undefined || profile.sms !== undefined || profile.target?.revision || profile.target?.dataset) return undefined
  const [baseSha, headSha] = await Promise.all([resolveRefSha(job.repoPath, job.baseRef), resolveRefSha(job.repoPath, job.headRef)])
  if (baseSha === undefined || headSha === undefined) {
    console.error(`caching skipped: ${job.repoPath} at ${JSON.stringify(baseSha === undefined ? job.baseRef : job.headRef)} could not be resolved to a revision, so the run executes uncached`)
    return undefined
  }
  return {
    cache: new FileCheckCache(cacheDir),
    baseSha,
    headSha,
    planHash: planFingerprint(criteria),
    profileHash: profileFingerprint(profile),
    flakeAttempts,
    hits: [],
  }
}

/**
 * The cache key of one criterion over the run's parts (#47).
 */
function cacheKeyFor(criterion: JobCriterion, checks: JobCheck[], cache: RunCacheContext): string {
  return criterionCacheKey({
    criterionId: criterion.id,
    checks,
    baseSha: cache.baseSha,
    headSha: cache.headSha,
    planHash: cache.planHash,
    profileHash: cache.profileHash,
  })
}

/**
 * Write the run's cache summary: every criterion that was served from the
 * cache, named by criterion and by key, so a reader can tell a replayed
 * criterion from a re-run one without diffing result.json. The hits of every
 * group of a several-app run are merged into this one summary.
 */
async function writeCacheHits(evidenceDir: string, hits: RunCacheContext['hits']): Promise<void> {
  if (hits.length === 0) return
  await mkdir(evidenceDir, { recursive: true })
  await writeFile(
    join(evidenceDir, 'cache.json'),
    `${JSON.stringify({ version: 1, hits }, null, 2)}\n`,
  )
}

async function runCriterion(
  criterion: JobCriterion,
  job: Job,
  rules: readonly RedactionRule[],
  values: RunValues,
  mail: MessageContext,
  artefacts: Artefacts,
  flow: FlowContext,
  execution: ExecutionKind,
  cache: RunCacheContext | undefined,
  policy: FlakePolicy,
  commands: Record<string, ProfileCommand> | undefined,
): Promise<CriterionResult> {
  const checks = criterion.checks ?? []
  if (checks.length === 0)
    return {
      id: criterion.id,
      outcome: 'unverified',
      reason: criterion.unrunnable ?? NO_CHECKS_REASON,
    }

  const missing = flow.problems && fixtureProblem(checks, flow.problems)
  if (missing) return { id: criterion.id, outcome: 'unverified', reason: missing }

  // A criterion one of whose checks is quarantined never runs (#50): a
  // quarantined check cannot decide, so the criterion reports unverified
  // with the record the store carries, and no check of it runs at all. The
  // cache from an earlier run is not replayed either: whatever it once
  // published, the quarantined check decides this run, and quarantine
  // never turns a criterion green.
  const held = checks
    .map((check, index) => ({ index, record: quarantinedRecord(policy.quarantine, checkFingerprint(criterion.id, check)) }))
    .filter((hit): hit is { index: number; record: QuarantineRecord } => hit.record !== undefined)
  if (held.length > 0) {
    const evidence: string[] = []
    let reason: string | undefined
    for (const { index, record } of held) {
      const checkDir = join('checks', criterion.id, String(index))
      await mkdir(join(job.evidenceDir, checkDir), { recursive: true })
      await writeFile(join(job.evidenceDir, checkDir, 'quarantined.json'), `${JSON.stringify(record, null, 2)}\n`)
      evidence.push(`${checkDir}/quarantined.json`)
      if (reason === undefined) reason = `quarantined (${record.quarantinedAt}): ${record.reason}`
    }
    return { id: criterion.id, outcome: 'unverified', reason: reason ?? 'quarantined', evidence }
  }

  // A criterion whose inputs have not moved replays the result the earlier
  // run published, whatever that result was (#47): the cache never re-judges
  // a stored outcome, it serves it back with the marker attached.
  if (cache !== undefined) {
    const replayed = await replayCriterion(criterion, checks, job, cache)
    if (replayed !== undefined) return replayed
  }

  const evidence: string[] = []
  // The repairs the flow checks proposed (#83), carried onto the criterion
  // result so the run's comment can name them.
  const criterionRepairs: RunRepairRecord[] = []
  let failed = false
  let unverifiedReason: string | undefined
  // An unstable fold is this run's transient judgment (#50): the quarantine
  // store decides what the next run does, so the cache must not pin the
  // unverified outcome past the record that caused it.
  let quarantinedHere = false
  // A visual check the base side saved no screenshots for is unverified this
  // run only (#143): the next run's base may boot, so the cache must not
  // serve this run's missing comparison back to it.
  let notCacheable = false
  // What the accessibility audits found, per check (#149): the counts the
  // result carries, and why an audit failed a check, which names the rule
  // and the element so the failure reads without opening the record.
  const a11yCounts = new Map<number, A11yCounts>()
  // Why each check's audit only advised (#419), by check.
  const a11yAdvisories = new Map<number, string>()
  // The messages the criterion's mail checks read (#65), carried onto its
  // result so the comment can show the message that proved it.
  const criterionMail: MailProof[] = []
  // Only link a delivery record that this mail check actually wrote before
  // returning unverified. A different check may already have left evidence.
  const unverifiedMessages: string[] = []
  const failedReasons = new Map<number, string>()
  // The values a run publishes or consumes — a mail message's link, its
  // one-time code — are secrets like any other: they join the profile's
  // redaction rules for every piece of evidence written after them (#64).
  const sweepRules = [...rules, ...valueRules([...(mail.sms?.sweep ?? [])])]
  // Per-attempt evidence directories (#50): the first attempt writes the
  // plain directory, and each repeat writes its own, so the evidence shows
  // every attempt a check was given and never overwrites one with another.
  const dirFor = (index: number, attempt: number): string =>
    attempt === 0 ? join('checks', criterion.id, String(index)) : join('checks', criterion.id, `${index}-attempt${attempt + 1}`)
  // When this criterion's checks began: the moment its mail checks' window
  // opens, so the message an earlier check of the criterion caused counts,
  // and one from before the criterion, an earlier run's included, never does.
  const criterionStartedAt = Date.now()
  for (const [index, check] of checks.entries()) {
    if (mail.sms === undefined && checkNeedsSms(check, flow.suites)) {
      unverifiedReason ??= mail.smsDeclared ? 'could not reserve an SMS number for this run' : 'no SMS catcher is available'
      continue
    }
    const substituted = substituteCheck(check, values)
    // A check whose attempts failed and then passed is unstable (#50): the run
    // records it in the quarantine store with a reason and a date, and this
    // criterion reports unverified. Quarantining never turns a criterion green.
    const quarantinedReason = (fold: { kind: 'unstable'; attempts: number }): string => {
      const record: QuarantineRecord = {
        check: redactText(quarantineCheckName(check, criterion.id, index), sweepRules),
        fingerprint: checkFingerprint(criterion.id, check),
        criterion: criterion.id,
        reason: `unstable: the check failed and passed across ${fold.attempts} attempts of this run`,
        quarantinedAt: new Date().toISOString(),
      }
      if (policy.quarantine !== undefined) addQuarantineRecord(policy.quarantine, record)
      return `quarantined (${record.quarantinedAt}): ${record.reason}`
    }
    const foldCriterion = (fold: AttemptFold): void => {
      if (fold.kind === 'failed') {
        failed = true
        // What failed is named with the criterion (#236): the reason column
        // is read before any evidence file is opened. An a11y failure has
        // already recorded its own, swept, and keeps it.
        if (fold.reason !== undefined && !failedReasons.has(index)) failedReasons.set(index, redactText(fold.reason, sweepRules))
      }
      else if (fold.kind === 'unstable') {
        quarantinedHere = true
        if (unverifiedReason === undefined) unverifiedReason = quarantinedReason(fold)
      } else if (fold.kind === 'unverified' && unverifiedReason === undefined) unverifiedReason = fold.reason
    }
    if (substituted.kind === 'pr-template') {
      foldCriterion(await settleCheck(async (attempt) => {
        const dir = dirFor(index, attempt)
        const record = await checkPrTemplate(job.repoPath)
        await mkdir(join(job.evidenceDir, dir), { recursive: true })
        const path = join(dir, 'pr-template.json')
        await writeFile(join(job.evidenceDir, path), JSON.stringify(redactValue(record, sweepRules), null, 2) + '\n')
        evidence.push(path)
        return record
      }, policy.attempts))
      continue
    }
    if (substituted.kind === 'sms') {
      const session = mail.sms
      if (session === undefined) throw new Error('SMS reservation missing after validation')
      // Reading a text is either proof or a gap. Neither is a failed product assertion to retry.
      const outcome = await readSms(session, substituted, substituted.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS)
      sweepRules.push(...valueRules([...session.sweep]))
      if (outcome.receipt) {
        const dir = dirFor(index, 0)
        await mkdir(join(job.evidenceDir, dir), { recursive: true })
        const path = join(dir, 'sms.json')
        await writeFile(join(job.evidenceDir, path), JSON.stringify(redactValue(outcome.receipt, sweepRules), null, 2) + '\n')
        evidence.push(path)
        if (outcome.status === 'unverified') unverifiedMessages.push(path)
      }
      if (outcome.status === 'unverified') unverifiedReason ??= redactText(outcome.reason, sweepRules)
      else artefacts.forSource('sms').publish(substituted.name, { link: outcome.link, code: outcome.code }, substituted.singleUse === true)
      continue
    }
    if (substituted.kind === 'mail') {
      mail.waited.add(substituted.address)
      const fold = await settleCheck(async (attempt) => {
        const checkDir = dirFor(index, attempt)
        const outcome = await runMailCheck(
          substituted,
          mail.label,
          mail.readMail,
          substituted.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
          undefined,
          criterionStartedAt,
        )
        if (outcome.status === 'unverified') return { status: 'unverified', reason: outcome.reason }
        await mkdir(join(job.evidenceDir, checkDir), { recursive: true })
        // Redacted value by value, before the JSON is built: a text pass over the
        // serialized form can eat a closing quote and publish half the record.
        const messageEvidence = mailEvidence(outcome.message, outcome.waitMs, outcome.polls)
        // A mail check that reads a one-time code publishes it for later checks
        // as {{mail.<name>.code}} (#64). A message with no code in it is
        // unverified, named: the check cannot vouch for a code it never saw.
        let code: string | undefined
        let missingCodeReason: string | undefined
        if (substituted.code !== undefined) {
          code = extractCode(outcome.message.body, substituted.code.pattern)
          if (code === undefined) {
            missingCodeReason = `the message read by mail check ${substituted.name ?? substituted.address} carries no one-time code${
              substituted.code.pattern === undefined ? '' : ` matching ${JSON.stringify(substituted.code.pattern)}`
            }`
          }
        }
        // The values this check publishes — the message's link, the extracted
        // code — are swept from the message evidence and from every check that
        // follows in this criterion, not just here (#64).
        const published = [...(messageEvidence.links[0] === undefined ? [] : [messageEvidence.links[0]]), ...(code === undefined ? [] : [code])]
        if (published.length > 0) sweepRules.push(...valueRules(published))
        // What is published is the message swept (#65): the body loses its
        // addresses and codes before the excerpt is cut and the links are
        // read from it, so nothing straddles the cut. The sender is the
        // app's own sending identity, which the evidence shows. The artefact
        // a later check reads stays the link and the code as they were sent.
        const mailRules = [...sweepRules, ...mailEvidenceRules()]
        // Where the message went (#515): the address the check waited at, the
        // minted one or a QA user's (#494), is the run's own and is shown as
        // the run's rules leave it, as is a recipient the message names that
        // is that address. Any other recipient is swept like an address in
        // the body: it may be a person's.
        const waitedAt = substituted.address.trim().toLowerCase()
        const recipient = (address: string): string => redactText(address, address.trim().toLowerCase() === waitedAt ? sweepRules : mailRules)
        const recipients = recipientsOf(outcome.message)
        const swept = redactValue(
          {
            address: redactText(substituted.address, sweepRules),
            ...mailEvidence(
              {
                ...outcome.message,
                to: recipients.to.map(recipient),
                cc: recipients.cc.map(recipient),
                from: redactText(outcome.message.from, sweepRules),
                subject: redactText(outcome.message.subject, mailRules),
                body: redactText(outcome.message.body, mailRules),
              },
              outcome.waitMs,
              outcome.polls,
            ),
          },
          sweepRules,
        )
        // How the message was delivered, when the check asserts it (#218): the
        // receiving provider's results and the placement, read by the harness
        // from the message's headers and from what the mailbox says. They are
        // evidence whichever way the assertion goes, so they are written
        // before the outcome is returned.
        const delivery = assessDelivery(outcome.message, substituted, {
          describe: mail.label ?? `the mail source for ${substituted.address}`,
          ...(mail.authserv === undefined ? {} : { authserv: mail.authserv }),
        })
        const deliveryLine = delivery.summary === undefined ? undefined : redactText(delivery.summary, sweepRules)
        criterionMail.push({
          check: substituted.name ?? String(index),
          address: swept.address,
          ...(swept.to === undefined ? {} : { to: swept.to }),
          ...(swept.cc === undefined ? {} : { cc: swept.cc }),
          from: swept.from,
          subject: swept.subject,
          excerpt: swept.excerpt,
          links: swept.links,
          ...(deliveryLine === undefined ? {} : { delivery: deliveryLine }),
        })
        const text = JSON.stringify({ ...swept, ...redactValue(delivery.evidence ?? {}, sweepRules) }, null, 2)
        const messagePath = `${checkDir}/message.json`
        await writeFile(join(job.evidenceDir, messagePath), `${text}\n`)
        evidence.push(messagePath)
        // A missing code or a delivery shortfall leaves the redacted record
        // available for diagnosis. Neither publishes a link or code to later checks.
        if (missingCodeReason !== undefined || delivery.status === 'unverified') {
          unverifiedMessages.push(messagePath)
          const reason = missingCodeReason ?? redactText(delivery.reason ?? 'the delivery of the message could not be shown', sweepRules)
          return { status: 'unverified' as const, reason }
        }
        // The artefact a later `{{mail.<name>.link}}` reference reads is the first
        // link of the message this check waited for (#69).
        if (substituted.name !== undefined)
          artefacts.publish(substituted.name, { link: messageEvidence.links[0], ...(code === undefined ? {} : { code }) }, substituted.singleUse === true)
        return { status: 'passed' as const }
      }, policy.attempts)
      foldCriterion(fold)
      continue
    }
    if (substituted.kind === 'flow' || substituted.kind === 'a11y') {
      // A flow can read a mail check's one-time code or link the way a command
      // does, at run time and per run (#64). Resolution happens per attempt:
      // a single-use artefact is spent by the attempt that reads it, and the
      // artefact contract says a retry requires a fresh message, so the next
      // attempt reports the spent artefact unverified instead of reusing what
      // the first one consumed. An artefact that is gone skips the flow
      // unverified, and the flow never runs.
      const fold = await settleCheck(async (attempt) => {
        // An a11y check is a flow whose pages are audited (#149): the page it
        // names is the page it opens, resolved as a visual check's is, so
        // each side of a run audits its own app. A flow is audited when the
        // profile makes the audit standing; a suite runs a browser of its
        // own, which nothing here can audit.
        let authored = substituted.actions
        if (substituted.kind === 'a11y' && authored === undefined) {
          const page = visualPageUrl(substituted.url, flow.visual, values)
          if (!page.ok) return { status: 'unverified' as const, reason: page.reason.replace("the visual check's url", "the a11y check's url").replace('a visual check has no page to capture', 'an a11y check has no page to audit') }
          authored = [{ action: 'open', url: page.url }]
        }
        const audited = substituted.kind === 'a11y' || (flow.a11y.standing && substituted.actions !== undefined)
        const named = substituted.kind === 'a11y' ? { widths: substituted.widths, themes: substituted.themes } : {}
        const themes = named.themes ?? flow.a11y.defaults.themes
        const a11y: A11yRun | undefined = audited
          ? {
              context: flow.a11y,
              widths: named.widths ?? flow.a11y.defaults.widths,
              themes: themes.length === 0 ? [DEFAULT_A11Y_THEME] : themes,
              standing: substituted.kind === 'flow',
              // A plan's word that the audit was inferred holds only where the
              // criterion's own words do not ask for accessibility (#419).
              inferred: substituted.kind === 'a11y' && substituted.inferred === true && !asksForAccessibility(criterion.text),
              criterionAsks: asksForAccessibility(criterion.text),
              criterionId: criterion.id,
              index,
            }
          : undefined
        const resolvedActions = resolveFlowArtefacts(authored ?? [], artefacts, criterion.id)
        if (!resolvedActions.ok) return { status: 'unverified' as const, reason: resolvedActions.reason }
        // The flow types what it read from mail: those values join the sweep.
        if (resolvedActions.values.length > 0) sweepRules.push(...valueRules(resolvedActions.values))
        // A path a flow opens is a page of the app this side booted (#264):
        // it resolves on the origin the run proved healthy, per attempt and
        // per side, so each side of a two-sided run opens its own app. A
        // path with no app to be a page of is unverified, by name, and the
        // browser is never asked to open something that is not a URL.
        const addressed: FlowActionStep[] = []
        for (const action of resolvedActions.actions) {
          if (action.action !== 'open') {
            addressed.push(action)
            continue
          }
          const page = flowOpenUrl(action.url, { ...flow.visual, client: flow.client !== undefined }, values)
          if (!page.ok) return { status: 'unverified' as const, reason: `${page.reason}; the flow is unverified, not failed` }
          addressed.push({ ...action, url: page.url })
        }
        const outcome = await runFlowCheckJob(
          substituted.kind === 'flow'
            ? { ...substituted, actions: addressed }
            : {
                kind: 'flow',
                ...(substituted.name === undefined ? {} : { name: substituted.name }),
                actions: addressed,
                ...(substituted.timeoutMs === undefined ? {} : { timeoutMs: substituted.timeoutMs }),
              },
          flow.suites,
          flow.session,
          flow.target,
          { ...(flow.totp === undefined ? {} : { totp: flow.totp }), ...(flow.password === undefined ? {} : { password: flow.password }) },
          resolvedActions.values,
          resolvedActions.codes,
          values,
          job.repoPath,
          job.evidenceDir,
          dirFor(index, attempt),
          sweepRules,
          flow.masks,
          execution,
          flow.mcp,
          flow.tracesRoot,
          a11y,
          flow.client,
          flow.browserHosts,
        )
        evidence.push(...outcome.evidence)
        if (outcome.transient === true) notCacheable = true
        // Each attempt audits afresh: the counts are the last attempt's.
        if (outcome.a11y !== undefined) a11yCounts.set(index, outcome.a11y)
        if (outcome.a11yAdvisory !== undefined) a11yAdvisories.set(index, redactText(outcome.a11yAdvisory, sweepRules))
        else a11yAdvisories.delete(index)
        if (outcome.status === 'failed' && outcome.reason !== undefined && outcome.a11yFailed === true)
          failedReasons.set(index, redactText(outcome.reason, sweepRules))
        else failedReasons.delete(index)
        // A repair is recorded with the criterion and check it happened in (#83),
        // so the comment can name it. Its free text is swept by the run's own
        // dynamic rules first — mail values and generated codes included —
        // because the result redaction later on only knows the profile's rules.
        if (outcome.repairs !== undefined)
          criterionRepairs.push(
            ...outcome.repairs.map((repair) => ({
              ...repair,
              check: redactText(substituted.name ?? `${criterion.id} check ${index}`, sweepRules),
              reference: redactText(repair.reference, sweepRules),
              ...(repair.repaired === undefined ? {} : { repaired: redactText(repair.repaired, sweepRules) }),
              ...(repair.refusedReason === undefined ? {} : { refusedReason: redactText(repair.refusedReason, sweepRules) }),
            })),
          )
        // The flow's reason quotes what the action saw, and the flow types
        // what it read from mail: the dynamic sweep covers model- and
        // evidence-facing text alike, result.json included (#64).
        return {
          status: outcome.status,
          reason: outcome.reason === undefined ? undefined : redactText(outcome.reason, sweepRules),
        }
      }, policy.attempts)
      foldCriterion(fold)
      continue
    }
    if (substituted.kind === 'tool') {
      // A tool check talks to the host's MCP server, never to a model (#94):
      // the call, the result and the matcher verdicts are redacted evidence.
      const fold = await settleCheck(async (attempt) => {
        const outcome = await runToolCheckJob(substituted, flow.mcp, job.evidenceDir, dirFor(index, attempt), sweepRules)
        evidence.push(...outcome.evidence)
        return {
          status: outcome.status,
          reason: outcome.reason === undefined ? undefined : redactText(outcome.reason, sweepRules),
        }
      }, policy.attempts)
      foldCriterion(fold)
      continue
    }
    if (substituted.kind === 'http') {
      // An http check sends one request to the app under test (#378): the
      // matchers decide in code, and the request and the response are
      // redacted evidence.
      const fold = await settleCheck(async (attempt) => {
        const outcome = await runHttpCheckJob({
          check: substituted,
          address: { ...flow.visual, client: flow.client !== undefined },
          values,
          evidenceDir: job.evidenceDir,
          checkDir: dirFor(index, attempt),
          rules: sweepRules,
          defaultTimeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
          ...(flow.httpCredential === undefined ? {} : { credential: flow.httpCredential }),
        })
        evidence.push(...outcome.evidence)
        return { status: outcome.status, reason: outcome.reason === undefined ? undefined : redactText(outcome.reason, sweepRules) }
      }, policy.attempts)
      foldCriterion(fold)
      continue
    }
    if (substituted.kind === 'visual') {
      // A visual check captures through the screenshot seam and compares
      // with what the base side saved (#143). The outcome is decided in
      // code from the captures and the diffs, never by a model.
      const fold = await settleCheck(async (attempt) => {
        const page = visualPageUrl(substituted.url, flow.visual, values)
        if (!page.ok) return { status: 'unverified' as const, reason: page.reason }
        const checkDir = dirFor(index, attempt)
        const target = flow.target
        const outcome = await runVisualCheckJob({
          check: substituted,
          pageUrl: page.url,
          criterionId: criterion.id,
          index,
          evidenceDir: job.evidenceDir,
          checkDir,
          rules: sweepRules,
          context: flow.visual,
          defaultTimeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
          ...(target === undefined
            ? {}
            : {
                recordOutbound: async (attempts: readonly EgressAttempt[]) => {
                  const undeclared = await recordOutbound(attempts, target, join(job.evidenceDir, checkDir), sweepRules)
                  target.undeclared.push(...undeclared)
                  return undeclared
                },
              }),
        })
        evidence.push(...outcome.evidence)
        if (outcome.transient === true) notCacheable = true
        return { status: outcome.status, reason: outcome.reason === undefined ? undefined : redactText(outcome.reason, sweepRules) }
      }, policy.attempts)
      foldCriterion(fold)
      continue
    }
    // The shell-syntax rule judges the AUTHORED command, before artefact
    // values are substituted: a mail link like a URL with an ampersand is
    // data for the no-shell spawn, while an authored `&&` is a plan written
    // for a shell this runner does not provide (#64).
    const shellSyntax = unrunnableCommandReason(substituted.run)
    if (shellSyntax !== undefined) {
      if (unverifiedReason === undefined) unverifiedReason = shellSyntax
      continue
    }
    const fold = await settleCheck(async (attempt) => {
      // Artefact resolution happens per attempt (#64): the artefact is
      // observed during this run, not minted at plan time, and a single-use
      // artefact is spent by the attempt that reads it. The artefact contract
      // says a retry requires a fresh message, so the next attempt reports
      // the spent artefact unverified instead of reusing what the first one
      // consumed, and an artefact that is gone is never run.
      const resolved = resolveArtefactFields(substituted, artefacts, criterion.id)
      if (!resolved.ok) return { status: 'unverified' as const, reason: resolved.reason }
      const cwd = resolveCheckCwd(resolved.check.cwd, job.repoPath)
      if (cwd === undefined)
        return {
          status: 'unverified' as const,
          reason: `check cwd ${JSON.stringify(resolved.check.cwd ?? '')} escapes the repository path; refusing to run it`,
        }
      const timeoutMs = resolved.check.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
      // A command that echoes what it consumed writes it to stdout: the value
      // is a secret like any other, so the check's evidence is swept with it (#64).
      if (resolved.consumed.length > 0) sweepRules.push(...valueRules(resolved.consumed.map((consumed) => consumed.artefact)))
      const checkDir = dirFor(index, attempt)
      const selection = resolveSelection(resolved.check, commands)
      const declared = commandOf(resolved.check, commands)
      // Two commands whose templates fill the same run leave the check with
      // no one declaration to hold it to, and the answer must not depend on
      // the order the YAML happened to name them in: refused, wherever the
      // check would have been contained or not.
      if (declared.length > 1) {
        // A refusal is never cached (#224): the common refused handling below
        // is not reached from here, so the mark is made before the return.
        notCacheable = true
        return {
          status: 'unverified' as const,
          stdout: '',
          stderr: '',
          refused: true,
          reason: `refused: the profile declares overlapping commands (${declared.map((command) => command.run).join(' and ')}); a check is contained by the one command its run names`,
        }
      }
      // A command is contained by what it runs, not by how it is written
      // (#224, #286): the declared form, another form of the same program
      // and a program the profile declares nothing for all run in the run's
      // cell. The opt-out is explicit, and a check that runs outside a cell
      // for any reason says which in its evidence.
      const containment = containmentOf(resolved.check, declared[0], commands, flow.commands !== undefined)
      const contained = containment.where === 'cell'
      // The cell holds a copy of the repository root, whatever subdirectory
      // the check runs from: a cell made of the subtree alone would leave the
      // command without the repository's own files, and mount its
      // repository-relative scratch below the subdirectory (#224).
      const cwdRel = cwd === job.repoPath ? undefined : relative(job.repoPath, cwd)
      const ran = contained
        ? await runContainedCommandCheck(resolved.check, cwd, job.repoPath, cwdRel, timeoutMs, execution, selection, flow.commands!, containment.scratch, join(job.evidenceDir, checkDir), sweepRules)
        : await runCommandCheck(resolved.check, cwd, timeoutMs, execution, selection)
      // A command that says, by the exit its declaration names, that it ran
      // nothing has disproven nothing (#529). What it said is its own words,
      // so the reason is swept like its streams. Never cached: what was
      // missing (a build, a program) is the run's, not the change's.
      const outcome = ranNothing(ran, declared[0])
      if (outcome !== ran) notCacheable = true
      await mkdir(join(job.evidenceDir, checkDir), { recursive: true })
      // Output that is not text is saved as a note in its place (#470): the
      // sweep before the upload refuses a file it cannot read, and one noisy
      // check must not cost the run every other criterion's evidence.
      const who = `the command check at ${checkDir} (${resolved.check.run})`
      await writeFile(join(job.evidenceDir, checkDir, 'stdout.txt'), redactText(truncationNote(outcome, 'stdout', who), sweepRules))
      await writeFile(join(job.evidenceDir, checkDir, 'stderr.txt'), redactText(truncationNote(outcome, 'stderr', who), sweepRules))
      if (outcome.selected !== undefined) {
        await writeFile(
          join(job.evidenceDir, checkDir, 'selected.txt'),
          outcome.selected.length === 0 ? '' : `${redactText(outcome.selected.join('\n'), sweepRules)}\n`,
        )
        evidence.push(`${checkDir}/selected.txt`)
      }
      evidence.push(`${checkDir}/stdout.txt`, `${checkDir}/stderr.txt`)
      evidence.push(`${checkDir}/outbound.json`)
      if (containment.where === 'step')
        await writeOutbound(join(job.evidenceDir, checkDir), { command: resolved.check.run, containment: 'none', reason: containment.reason }, sweepRules)
      // The command, its outcome and the exit code it closed with are evidence
      // like the streams are (#152): a check that passes silently (test -f,
      // grep -q) writes no output, and a verifier reading only empty streams
      // cannot tell that the harness ran and captured anything at all.
      const record = { command: resolved.check.run, outcome: outcome.status, ...(outcome.code === undefined ? {} : { exit_code: outcome.code }) }
      await writeFile(join(job.evidenceDir, checkDir, 'command.json'), `${JSON.stringify(redactValue(record, sweepRules), null, 2)}\n`)
      evidence.push(`${checkDir}/command.json`)
      if (resolved.consumed.length > 0) {
        const consumption = {
          artefacts: resolved.consumed.map((consumedArtefact) => ({ source: consumedArtefact.source, artefact: consumedArtefact.artefact })),
          consumed_by: { criterion: criterion.id, check: index },
          response: { status: outcome.status, evidence: [`${checkDir}/stdout.txt`, `${checkDir}/stderr.txt`] },
        }
        await writeFile(
          join(job.evidenceDir, checkDir, 'consumed.json'),
          `${JSON.stringify(redactValue(consumption, sweepRules), null, 2)}\n`,
        )
        evidence.push(`${checkDir}/consumed.json`)
      }
      // A refusal is the run's judgment about the network, not the
      // command's own failure, and the next run re-judges it from scratch:
      // what the gate refused depends on where the run happens to land.
      if (outcome.refused === true) notCacheable = true
      return { status: outcome.status, reason: outcome.reason === undefined ? undefined : redactText(outcome.reason, sweepRules) }
    }, policy.attempts)
    foldCriterion(fold)
  }

  // The audits' counts, summed over the criterion's checks (#149). A
  // criterion nothing audited carries none.
  const audited: { a11y?: A11yCounts; a11yAdvisory?: string; mail?: MailProof[] } = criterionMail.length === 0 ? {} : { mail: criterionMail }
  if (a11yCounts.size > 0) {
    const sum = { new: 0, existing: 0, accepted: 0, reported: 0, uncompared: 0, advisory: 0 }
    for (const counts of a11yCounts.values()) for (const key of Object.keys(sum) as Array<keyof typeof sum>) sum[key] += counts[key] ?? 0
    const { advisory, ...rest } = sum
    audited.a11y = advisory === 0 ? rest : { ...rest, advisory }
  }
  if (a11yAdvisories.size > 0) audited.a11yAdvisory = [...a11yAdvisories.values()].join('; ')
  let composed: CriterionResult
  if (failed) {
    composed = {
      id: criterion.id,
      outcome: 'failed',
      evidence,
      ...(failedReasons.size === 0 ? {} : { reason: [...failedReasons.values()].join('; ') }),
      ...(criterionRepairs.length === 0 ? {} : { repairs: criterionRepairs }),
      ...audited,
    }
  } else if (unverifiedReason !== undefined) {
    composed = {
      id: criterion.id,
      outcome: 'unverified',
      reason: unverifiedReason,
      ...(unverifiedMessages.length === 0 ? {} : { evidence: unverifiedMessages }),
      ...(criterionRepairs.length === 0 ? {} : { repairs: criterionRepairs }),
      ...audited,
    }
  } else if (criterion.skipped !== undefined) {
    // Everything that ran passed, but the plan asked for more than ran.
    composed = {
      id: criterion.id,
      outcome: 'unverified',
      reason: criterion.skipped,
      evidence,
      ...(criterionRepairs.length === 0 ? {} : { repairs: criterionRepairs }),
      ...audited,
    }
  } else {
    composed = { id: criterion.id, outcome: 'proven', evidence, ...(criterionRepairs.length === 0 ? {} : { repairs: criterionRepairs }), ...audited }
  }
  // What ran this time is what the cache stores (#47): the criterion's
  // published result and every evidence file it wrote, under a key over the
  // checks as authored and the revisions they ran against, with the flake
  // bound the result was proven under (#50). A partial run — a check that
  // never decided — still composes one of these outcomes, and the cache
  // stores that too: the composition already folded it in. An unstable
  // outcome is never stored: it is this run's transient judgment, the
  // quarantine store already decides what the next run does, and a replay
  // of it would outlive the record that caused it.
  if (cache !== undefined && !quarantinedHere && !notCacheable) {
    await cache.cache.put(cacheKeyFor(criterion, checks, cache), {
      version: 1,
      criterion: criterion.id,
      result: composed as unknown as Record<string, unknown>,
      files: await collectCriterionFiles(job.evidenceDir, criterion.id),
      flakeAttempts: cache.flakeAttempts,
    })
  }
  return composed
}

/**
 * Serve one criterion from the run's cache (#47). The key is over the checks
 * as the plan authored them — not as the run substituted them, so a minted
 * run value can never collide two runs — plus the plan and profile hashes and
 * both revisions the run resolved to. A hit writes the stored evidence files
 * back into this run's evidence directory, so the published evidence is what
 * the original run published, and the result is the stored one with the cache
 * marker attached. A miss returns undefined and the checks run for real.
 */
async function replayCriterion(
  criterion: JobCriterion,
  checks: JobCheck[],
  job: Job,
  cache: RunCacheContext,
): Promise<CriterionResult | undefined> {
  const key = cacheKeyFor(criterion, checks, cache)
  const entry = await cache.cache.get(key)
  if (entry === undefined || entry.criterion !== criterion.id) return undefined
  // A result is only served to a run that judged under the same flake bound
  // (#50): a failure or a pass proven with one attempts left is not the
  // result of a run that gave the checks another, so it re-runs for real.
  if ((entry.flakeAttempts ?? 1) !== cache.flakeAttempts) return undefined
  for (const file of entry.files) {
    const target = join(job.evidenceDir, file.path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.content, file.encoding)
  }
  cache.hits.push({ criterion: criterion.id, key })
  const stored = entry.result as unknown as CriterionResult
  return { ...stored, id: criterion.id, cached: true }
}

/**
 * An http check is held to the app it may address before anything boots
 * (#378): a profile with no app and no target, or a desktop build, has
 * nothing to send a request to, and a path that climbs out of the app is
 * refused whatever port the run lands on. Its strings may name run values
 * and nothing else: a mail artefact is not something a request carries.
 */
function validateHttpCheck(check: JobHttpCheck, profile: QaProfile, values: RunValues, base: string): void {
  if (profile.client !== undefined)
    throw new JobValidationError(`${base}.kind`, 'the app is a desktop build with no address, so an http check has nothing to send its request to')
  if (profile.app === undefined && profile.target === undefined)
    throw new JobValidationError(`${base}.kind`, 'the profile boots no app and names no target, so an http check has nothing to send its request to')
  validateValueReferences(check.path, values, `${base}.path`)
  const written = substituteValues(check.path, values)
  const root = profile.target?.url ?? 'http://app.invalid/'
  if (pathOnTarget(root, written) === undefined)
    throw new JobValidationError(`${base}.path`, `the path ${JSON.stringify(check.path)} climbs out of the app; an http check stays on the app under test`)
  for (const [name, value] of Object.entries(check.headers ?? {})) validateRunReferences(value, values, `${base}.headers.${name}`)
  if (check.body !== undefined) validateRunReferences(check.body, values, `${base}.body`)
  for (const [index, assertion] of (check.expect.headers ?? []).entries())
    for (const field of ['equals', 'contains', 'matches'] as const) {
      const value = assertion[field]
      if (value !== undefined) validateRunReferences(value, values, `${base}.expect.headers[${index}].${field}`)
    }
  for (const [index, assertion] of (check.expect.json ?? []).entries())
    for (const field of ['equals', 'contains', 'matches'] as const) {
      const value = assertion[field]
      if (typeof value === 'string') validateRunReferences(value, values, `${base}.expect.json[${index}].${field}`)
    }
}

/**
 * Substitute `{{run.<name>}}` references in a check's user-authored strings with
 * the run's minted values. Unknown names never reach this point: the plan-time
 * walk already refused the run.
 */
function substituteCheck(check: JobCheck, values: RunValues): JobCheck {
  if (check.kind === 'pr-template') return check
  // A flow's vocabulary is fixed and closed, but the strings it carries (a
  // URL, a typed value, a text to assert) may name run values (#122).
  if (check.kind === 'flow') {
    if (check.actions === undefined) return check
    return { ...check, actions: check.actions.map((action) => mapFlowStrings(action, (value) => substituteValues(value, values))) }
  }
  if (check.kind === 'sms') return { ...check, body: substituteValues(check.body, values) }
  if (check.kind === 'mail') {
    return {
      ...check,
      address: substituteValues(check.address, values),
      ...(check.from === undefined ? {} : { from: substituteValues(check.from, values) }),
      ...(check.subject === undefined ? {} : { subject: substituteValues(check.subject, values) }),
      ...(check.body === undefined ? {} : { body: substituteValues(check.body, values) }),
    }
  }
  if (check.kind === 'visual') return check.url === undefined ? check : { ...check, url: substituteValues(check.url, values) }
  if (check.kind === 'a11y')
    return {
      ...check,
      ...(check.url === undefined ? {} : { url: substituteValues(check.url, values) }),
      ...(check.actions === undefined ? {} : { actions: check.actions.map((action) => mapFlowStrings(action, (value) => substituteValues(value, values))) }),
    }
  if (check.kind === 'http') {
    // The path, the header values, the body and the matcher text may name
    // run values (#378); nothing else is substituted into a request.
    const text = (value: string): string => substituteValues(value, values)
    return {
      ...check,
      path: text(check.path),
      ...(check.headers === undefined ? {} : { headers: Object.fromEntries(Object.entries(check.headers).map(([name, value]) => [name, text(value)])) }),
      ...(check.body === undefined ? {} : { body: text(check.body) }),
      expect: {
        status: check.expect.status,
        ...(check.expect.headers === undefined
          ? {}
          : {
              headers: check.expect.headers.map((assertion) => ({
                ...assertion,
                ...(assertion.equals === undefined ? {} : { equals: text(assertion.equals) }),
                ...(assertion.contains === undefined ? {} : { contains: text(assertion.contains) }),
                ...(assertion.matches === undefined ? {} : { matches: text(assertion.matches) }),
              })),
            }),
        ...(check.expect.json === undefined
          ? {}
          : {
              json: check.expect.json.map((assertion) => ({
                ...assertion,
                ...(typeof assertion.equals === 'string' ? { equals: text(assertion.equals) } : {}),
                ...(assertion.contains === undefined ? {} : { contains: text(assertion.contains) }),
                ...(assertion.matches === undefined ? {} : { matches: text(assertion.matches) }),
              })),
            }),
      },
    }
  }
  if (check.kind === 'tool') {
    // A tool check's strings — argument values and matcher text alike — may
    // name run values, exactly as a command's do (#94).
    return {
      ...check,
      ...(check.args === undefined
        ? {}
        : { args: Object.fromEntries(Object.entries(check.args).map(([key, value]) => [key, substituteValues(value, values)])) }),
      assert: check.assert.map((assertion) => ({
        ...assertion,
        ...(assertion.contains === undefined ? {} : { contains: substituteValues(assertion.contains, values) }),
        ...(assertion.matches === undefined ? {} : { matches: substituteValues(assertion.matches, values) }),
        ...(typeof assertion.equals === 'string' ? { equals: substituteValues(assertion.equals, values) } : {}),
      })),
    }
  }
  return {
    ...check,
    run: substituteValues(check.run, values),
    ...(check.cwd === undefined ? {} : { cwd: substituteValues(check.cwd, values) }),
    ...(check.env === undefined
      ? {}
      : {
          env: Object.fromEntries(
            Object.entries(check.env).map(([key, value]) => [key, substituteValues(value, values)]),
          ),
        }),
  }
}

interface ResolvedArtefacts {
  ok: true
  check: JobCommandCheck
  consumed: { source: string; artefact: string }[]
}

/** What auditing one flow takes (#149): the side's context, the widths and themes, and where the check sits. */
interface A11yRun {
  context: A11yContext
  widths: readonly number[]
  themes: readonly string[]
  /** The profile made the audit standing; no plan asked for it. */
  standing: boolean
  /** The planner added the audit and the criterion's words do not ask for accessibility (#419). */
  inferred: boolean
  /** The criterion's own words ask for accessibility (#426): a standing audit with no base profile still decides then. */
  criterionAsks: boolean
  criterionId: string
  index: number
}

interface FlowJobOutcome {
  status: 'passed' | 'failed' | 'unverified'
  reason?: string
  evidence: string[]
  repairs?: FlowRepairRecord[]
  /** What the flow's audits counted, when it was audited (#149). */
  a11y?: A11yCounts
  /** The flow itself passed, and the audit is what failed the check. */
  a11yFailed?: true
  /** Why the audit's violations only advised (#419): an inferred audit with no base profile to compare with. */
  a11yAdvisory?: string
  /** The outcome is this run's only: the base had no audit to compare with. */
  transient?: true
}

/**
 * Execute one flow check (#121). A suite flow runs the suite's command from the
 * profile and records the outcome in `suite.txt`; an actions flow drives the
 * page seam and records the action log and screenshots. The trace is kept out
 * of the published evidence: redaction cannot read a zip (#52). Anything that
 * is not the page's fault — no suite by that name, a backend that will not
 * start, a flow outliving its timeout — is unverified, never failed.
 */
async function runFlowCheckJob(
  check: JobFlowCheck,
  suites: ProfileSuite[],
  session: FlowSessionFactory | undefined,
  target: FlowTargetContext | undefined,
  seeded: { totp?: FlowTotpConfig; password?: string },
  mailArtefacts: string[],
  mailCodes: string[],
  values: RunValues,
  repoPath: string,
  evidenceDir: string,
  checkDir: string,
  rules: readonly RedactionRule[],
  masks: string[],
  execution: ExecutionKind,
  mcp?: ProfileMcpServer[],
  tracesRoot?: string,
  a11y?: A11yRun,
  client?: FlowClientContext,
  browserHosts?: BrowserHost[],
): Promise<FlowJobOutcome> {
  const inEvidence = (names: readonly string[]): string[] => names.map((name) => `${checkDir}/${name}`)
  if (check.suite !== undefined) {
    const suite = suites.find((entry) => entry.name === check.suite)
    if (suite === undefined) {
      return {
        status: 'unverified',
        reason: `no suite named ${JSON.stringify(check.suite)} in the profile's suites; the flow is unverified, not failed`,
        evidence: [],
      }
    }
    // The suite's command names run values like any command check, so a suite
    // on a target run learns where the target is from {{run.target_url}}.
    // A suite runs its own browser, which qare cannot see: like a command
    // check, its traffic is not recorded, and the SPEC says so.
    // A suite that takes a filter runs the one test the plan names (#376):
    // the value is held to one safe token again here, since a job built in
    // process never passed the loader, and a filter the suite cannot take, or
    // a filtered suite named without one, runs nothing.
    const refused = suiteFilterRefusal(suite, check.filter)
    if (refused !== undefined) return { status: 'unverified', reason: refused, evidence: [] }
    const filled = suite.filter === undefined || check.filter === undefined ? suite.command : suite.command.split(`{{${suite.filter}}}`).join(check.filter)
    const command = substituteValues(filled, values)
    const ran = await runSuiteCheck({ name: suite.name, command }, { cwd: repoPath, timeoutMs: check.timeoutMs, execution })
    // The runner does the selecting, so its report holds only the tests the
    // filter ran (#376): code counts them, and a run that ran none, or whose
    // report cannot be read, proves nothing about the test the criterion
    // names, however it exited. Some runners exit 0 when a filter matches
    // nothing, which is why a filtered suite must declare its report.
    // A filtered suite that failed having run no test (#504) could not look:
    // node's test runner, handed a filter that names no file, exits 1 with
    // nothing on stdout. It disproved nothing, so it is unverified, not failed.
    const counted =
      suite.report === undefined || check.filter === undefined
        ? undefined
        : ran.outcome === 'passed'
          ? filteredSuiteRun(suite.report, check.filter, ran.stdout)
          : ran.outcome === 'failed'
            ? failedFilteredSuiteRun(suite.report, check.filter, ran.stdout, ran.code)
            : undefined
    // A failed JUnit testcase can describe a hook, even when the runner
    // skipped every step of the scenario (#463).
    const stepGap = suiteStepGap(suite, ran)
    const attachment = suite.stdoutJson === undefined ? undefined : suiteJson(ran, rules)
    const missing = suite.stdoutJson !== undefined && attachment === undefined && ran.outcome === 'passed'
      ? ran.stdoutTruncated
        ? `stdout was truncated at the capture limit, so ${suite.stdoutJson} could not be saved`
        : `expected a complete nonempty JSON object on stdout for ${suite.stdoutJson} (at most 16 KiB)`
      : undefined
    const gap = stepGap ?? missing ?? (counted?.status === 'unverified' ? counted.reason : undefined)
    const outcome = gap === undefined ? ran : { ...ran, outcome: 'unverified' as const, reason: `suite ${suite.name}: ${gap}` }
    const selection = check.filter === undefined ? {} : { filter: check.filter, ...(counted?.selected === undefined ? {} : { selected: counted.selected }) }
    const dir = join(evidenceDir, checkDir)
    await mkdir(dir, { recursive: true })
    // What the suite wrote is evidence like a command check's streams are
    // (#272): without it a failed suite says only that it exited, and a
    // flaky suite cannot be told from a real failure. Swept like every
    // other evidence file, and bounded with the end kept.
    const truncatedOut = outcome.stdoutTruncated === true
    const truncatedErr = outcome.stderrTruncated === true
    // Output that is not text keeps its text and has its binary spans saved
    // as notes (#470, #524), like a command check's.
    const who = `suite ${suite.name} at ${checkDir}`
    // A partial JSON stream may expose a secret without its key. Keep only
    // the structured, redacted record, including on failure and in excerpts.
    const attachments: string[] = []
    let stdout: string
    if (suite.stdoutJson === undefined) {
      stdout = redactText(suiteSaved(outcome, 'stdout', who), rules)
    } else if (attachment === undefined) {
      stdout = 'No complete JSON record saved.\n'
    } else {
      await writeFile(join(dir, suite.stdoutJson), attachment)
      attachments.push(suite.stdoutJson)
      stdout = `Saved as ${suite.stdoutJson}\n`
    }
    const swept = { stdout, stderr: redactText(suiteSaved(outcome, 'stderr', who), rules) }
    await writeFile(join(dir, 'stdout.txt'), swept.stdout)
    await writeFile(join(dir, 'stderr.txt'), swept.stderr)
    // Cut only after the sweep. The paired excerpts also travel with a
    // base claim, so that both sides expose the same kind of evidence.
    const excerpts: string[] = []
    for (const stream of ['stdout', 'stderr'] as const) {
      const parts = suiteExcerpts(swept[stream], `${stream}.txt`)
      if (parts === undefined) continue
      for (const part of ['head', 'middle', 'tail'] as const) {
        const content = parts[part]
        if (content === undefined) continue
        const name = `${stream}.${part}.txt`
        await writeFile(join(dir, name), content)
        excerpts.push(name)
      }
    }
    // A failed suite's reason carries how its output ended, so the reason
    // column says what failed before any file is opened (#236, #272). The
    // lines are taken from the swept text, never the raw: a line is cut
    // short for the reason, and a secret cut short is one no rule matches.
    const reason =
      (ran.outcome === 'failed' || stepGap !== undefined) && outcome.reason !== undefined
        ? redactText(`${outcome.reason}${suiteOutputTail(suiteBody(swept.stdout, truncatedOut), suiteBody(swept.stderr, truncatedErr), stepGap !== undefined && !truncatedErr)}`, rules)
        : outcome.reason
    // A suite may need the docker daemon, which a cell withholds, so suites
    // are never contained (#224): the evidence says so in as many words, so
    // a reader knows the suite's traffic is not recorded.
    const text = redactText(
      JSON.stringify(
        {
          suite: suite.name,
          command,
          ...selection,
          containment: 'none',
          note: 'a suite runs uncontained, so it may reach for whatever its step can reach and its traffic is not recorded',
          outcome: outcome.outcome,
          ...(outcome.code === undefined ? {} : { exit_code: outcome.code }),
          ...(reason === undefined ? {} : { reason }),
        },
        null,
        2,
      ),
      rules,
    )
    await writeFile(join(dir, 'suite.txt'), `${text}\n`)
    return {
      status: outcome.outcome,
      ...(reason === undefined ? {} : { reason }),
      evidence: inEvidence(['suite.txt', 'stdout.txt', 'stderr.txt', ...attachments, ...excerpts]),
    }
  }
  // The masks are the profile's own (#119): they black out their page regions
  // in every screenshot the backend takes, and the action log names them.
  // When the profile maps an MCP driver, the run drives the host's own tools
  // by default; an injected session still wins, so tests and callers keep
  // their seam (#94).
  const factory: FlowSessionFactory =
    session ?? (mcpDriverServer(mcp) !== undefined ? makeMcpFlowSession(mcpDriverServer(mcp)!, join(evidenceDir, checkDir), rules) : makePlaywrightFlowSession)
  const timeoutMs = check.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
  let started
  try {
    started = await factory({ masks, ...(browserHosts === undefined ? {} : { browserHosts }) })
  } catch (error) {
    // A backend that will not start says nothing about the change: without a
    // browser the flow is unverifiable, which is an outcome and not a failure.
    return { status: 'unverified', reason: `the flow backend did not start: ${(error as Error).message}`, evidence: [] }
  }
  if (target !== undefined && started.outbound === undefined) {
    // Fail closed: a run against a target holds what its browser reached
    // against the declared hosts, and a backend that cannot say is not trusted.
    await started.dispose()
    return {
      status: 'unverified',
      reason: 'the flow backend does not report the hosts its browser reached, so a run against a target cannot vouch for them',
      evidence: [],
    }
  }
  if (client?.contained === true && started.reached === undefined) {
    // Fail closed (#223): a contained run vouches for what its build reached
    // from the gate's record, and a backend with no record to give is not
    // read as a build that reached nothing.
    await started.dispose()
    return {
      status: 'unverified',
      reason: 'the flow backend does not report what the build reached, so a contained client run cannot vouch for it',
      evidence: [],
    }
  }
  // Every artefact the flow lays on the page, generated or read from mail,
  // is swept from the action log at write time (#64). Screenshots are
  // withheld while a CODE is on the page: a mail link is not a secret, a
  // one-time value is (#64).
  const generatedCodes: string[] = [...mailArtefacts]
  // When the check stopped, if it did not pass (#78): the moment its
  // platform log is cut around.
  let stoppedAt: number | undefined
  // A flow the run gives up on is told so (#78): it takes no more frames and
  // writes nothing after the run has moved on to vouching for the evidence.
  const giveUp = new AbortController()
  const drive = async (): Promise<FlowJobOutcome> => {
    const work = runFlowCheck({
      signal: giveUp.signal,
      actions: target === undefined ? check.actions ?? [] : (check.actions ?? []).map((action) => onTarget(action, target.url)),
      page: started.page,
      // Raw traces can include filled values. A target sign-in keeps the swept log instead.
      trace: target && check.actions?.some(a => ['password', 'totp', 'backupCode'].includes(a.action)) ? undefined : started.trace,
      loginTarget: target?.url,
      outDir: join(evidenceDir, checkDir),
      tracesDir: join(tracesRoot ?? resolve(evidenceDir, '..', 'traces'), checkDir),
      redactLog: (text) => {
        let out = redactText(text, rules)
        for (const code of generatedCodes) out = out.split(code).join(REDACTED)
        return out
      },
      masks,
      ...seeded,
      generatedCodes,
      codesOnPage: mailCodes.length > 0,
      ...(a11y === undefined ? {} : { a11y: { tags: a11y.context.config.tags, widths: a11y.widths, themes: a11y.themes } }),
    })
    // The losing branch of the race is drained, so a flow that finishes late
    // after a timeout does not crash the run with an unhandled rejection.
    void work.catch(() => {})
    let outcome: FlowCheckResult | undefined
    let stopped: string | undefined
    try {
      outcome = await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error(`flow exceeded its ${timeoutMs} ms timeout`)), timeoutMs)
          timer.unref()
        }),
      ])
    } catch (error) {
      stopped = (error as Error).message
      stoppedAt = Date.now()
      giveUp.abort()
    }
    if (outcome?.failedAt !== undefined) stoppedAt = outcome.failedAt
    const evidence = outcome === undefined ? [] : inEvidence(outcome.evidence)
    // The audits the flow made are settled into an outcome and a record
    // (#149), in code. A flow that timed out hands back no audits, and the
    // timeout is then what the check reports.
    let settled: Awaited<ReturnType<typeof settleA11y>> | undefined
    if (a11y !== undefined && outcome?.a11y !== undefined) {
      settled = await settleA11y({
        check: { ...(check.name === undefined ? {} : { name: check.name }), standing: a11y.standing, inferred: a11y.inferred, criterionAsks: a11y.criterionAsks },
        audited: outcome.a11y,
        context: a11y.context,
        criterionId: a11y.criterionId,
        index: a11y.index,
        evidenceDir,
        checkDir,
        // The codes the flow put on the page are swept from the record too.
        rules: [...rules, ...valueRules(generatedCodes)],
      })
      evidence.push(...settled.evidence)
    }
    const audited = settled === undefined ? {} : { a11y: settled.counts }
    // Recorded however the flow ended: a flow that timed out has still
    // reached whatever it reached.
    if (target !== undefined) {
      const undeclared = await recordOutbound(started.outbound?.() ?? [], target, join(evidenceDir, checkDir), rules)
      evidence.push(...inEvidence(['outbound.json']))
      if (undeclared.length > 0) {
        target.undeclared.push(...undeclared)
        return {
          status: 'unverified',
          reason: `refused: undeclared host: ${undeclared.join(', ')}; the target profile does not list it in target.hosts`,
          evidence,
          ...(outcome?.repairs === undefined ? {} : { repairs: outcome.repairs }),
          ...audited,
        }
      }
    }
    if (outcome === undefined) return { status: 'unverified', reason: stopped ?? 'the flow stopped without an outcome', evidence }
    if (outcome.outcome === 'unverified')
      return {
        status: 'unverified',
        reason: outcome.reason,
        evidence,
        ...(outcome.repairs === undefined ? {} : { repairs: outcome.repairs }),
        ...audited,
      }
    // The flow decides first: a failed assert is the check's failure whatever
    // the audits found. A flow that passed takes the audit's outcome (#149).
    if (outcome.outcome === 'passed' && settled !== undefined && settled.status !== 'passed')
      return {
        status: settled.status,
        ...(settled.reason === undefined ? {} : { reason: settled.reason }),
        ...(outcome.repairs === undefined ? {} : { repairs: outcome.repairs }),
        evidence,
        ...audited,
        ...(settled.status === 'failed' ? { a11yFailed: true as const } : {}),
        ...(settled.transient === true ? { transient: true as const } : {}),
      }
    // An advisory audit (#419) leaves the flow's outcome as it was, and says
    // why it decided nothing; the next run may have a base to compare with.
    const advised =
      outcome.outcome === 'passed' && settled?.advisory !== undefined ? { a11yAdvisory: settled.advisory, ...(settled.transient === true ? { transient: true as const } : {}) } : {}
    return {
      status: outcome.outcome,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      ...(outcome.repairs === undefined ? {} : { repairs: outcome.repairs }),
      evidence,
      ...audited,
      ...advised,
    }
  }
  let driven: FlowJobOutcome
  try {
    driven = await drive()
  } finally {
    target?.loginValues?.push(...generatedCodes.slice(mailArtefacts.length))
    await started.dispose()
  }
  // The application's own console output (#72), read once the session is
  // disposed so what it wrote on its way out is in it, and published like
  // the action log: swept by the profile's rules and of every value the
  // flow put on the page. However the flow ended, what the application
  // said while it ran is what makes the ending readable.
  if (started.console !== undefined) {
    let text = redactText(started.console().join('\n'), rules)
    for (const code of generatedCodes) text = text.split(code).join(REDACTED)
    await mkdir(join(evidenceDir, checkDir), { recursive: true })
    await writeFile(join(evidenceDir, checkDir, CONSOLE_LOG), `${text}\n`)
    driven = { ...driven, evidence: [...driven.evidence, ...inEvidence([CONSOLE_LOG])] }
  }
  // The log for the window around the failure (#78), for a check that did
  // not pass: the part of the output a reader wants first, cut from the
  // same lines once the session is disposed, and swept the same way.
  if (started.platformLog !== undefined && stoppedAt !== undefined) {
    let text = redactText(excerptAround(started.platformLog(), stoppedAt).join('\n'), rules)
    for (const code of generatedCodes) text = text.split(code).join(REDACTED)
    await mkdir(join(evidenceDir, checkDir), { recursive: true })
    await writeFile(join(evidenceDir, checkDir, FAILURE_LOG), `${text}\n`)
    driven = { ...driven, evidence: [...driven.evidence, ...inEvidence([FAILURE_LOG])] }
  }
  if (client === undefined) return driven
  // What the build reached (#223), read once it has exited and its cell is
  // gone, so the record holds what it reached for on its way out too, and
  // written however the flow ended.
  const outbound = await recordClientOutbound(client, started.reached, join(evidenceDir, checkDir), rules)
  const evidence = outbound.written ? [...driven.evidence, ...inEvidence(['outbound.json'])] : driven.evidence
  if (outbound.undeclared.length > 0) {
    client.undeclared.push(...outbound.undeclared)
    return {
      ...driven,
      status: 'unverified',
      reason: `refused: undeclared host: ${outbound.undeclared.join(', ')}; the client profile does not list it in client.hosts`,
      evidence,
      // The refusal is this run's own decision, made from this launch's
      // record: a cached copy would be replayed without the gate behind it,
      // and without refusing the run.
      transient: true,
    }
  }
  // A record that is missing or cut vouches for nothing: the flow is
  // unverified, whatever it showed, and the next run asks again.
  if (outbound.incomplete !== undefined) return { ...driven, status: 'unverified', reason: outbound.incomplete, evidence, transient: true }
  return { ...driven, evidence }
}

/**
 * Write what a client build reached into the check's `outbound.json` (#223),
 * and return what the gate refused, one entry per destination. A build whose
 * profile opted out has no record, and the file says so instead of saying
 * nothing. A record that never came back is not written as an empty one.
 */
async function recordClientOutbound(
  client: FlowClientContext,
  reached: (() => CellRecord) | undefined,
  dir: string,
  rules: readonly RedactionRule[],
): Promise<{ written: boolean; undeclared: string[]; incomplete?: string }> {
  const write = async (record: Record<string, unknown>): Promise<void> => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'outbound.json'), `${JSON.stringify(redactValue(record, rules), null, 2)}\n`)
  }
  if (!client.contained) {
    await write({
      client: client.executable,
      containment: 'none',
      reason: 'the profile opts out with client.egress: uncontained, so the build ran with the network its step has and what it reached was not recorded',
    })
    return { written: true, undeclared: [] }
  }
  let record: CellRecord
  try {
    if (reached === undefined) throw new Error('the flow backend does not report what the build reached')
    record = reached()
  } catch (error) {
    return { written: false, undeclared: [], incomplete: sanitizeLine((error as Error).message) }
  }
  await write({
    client: client.executable,
    containment: 'cell',
    declared: client.hosts,
    reached: record.reached,
    ...(record.incomplete === undefined ? {} : { incomplete: record.incomplete }),
  })
  return {
    written: true,
    // The gate decided: what it refused is undeclared, whatever the name.
    undeclared: record.reached.filter((entry) => !entry.declared).map((entry) => sanitizeLine(`${entry.host}:${entry.port} (${entry.protocol})`)),
    ...(record.incomplete === undefined ? {} : { incomplete: record.incomplete }),
  }
}

/** One line of a reason: what a record carries is never allowed to break out of it. */
function sanitizeLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ')
}

/** The application's console output in a flow check's evidence (#72). */
const CONSOLE_LOG = 'console.log'
/** The part of it around a failure (#78). */
const FAILURE_LOG = 'failure.log'

/**
 * A flow session over the host's own tools (#94): every action becomes the
 * mapped tool call, and every call and its result land in the check's
 * `tool-calls.json`, redacted before anything is written. There is no trace
 * to zip: the call log is the trace.
 */
function makeMcpFlowSession(mcp: ProfileMcpServer, dir: string, rules: readonly RedactionRule[]): FlowSessionFactory {
  return async () => {
    const session = await connectMcpDriver(mcp, {
      redact: (value) => redactValue(value, rules),
      record: async (calls) => {
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'tool-calls.json'), `${JSON.stringify(calls, null, 2)}\n`)
      },
    })
    return {
      capabilities: session.capabilities,
      page: session.page,
      // No trace: the call log is the trace, so the session names no file the
      // run would otherwise record and never write.
      dispose: session.dispose,
    }
  }
}

/**
 * Execute one tool check (#94): call a host tool through the profile's MCP
 * server and judge its result only on the matchers the plan named, never a
 * model. The call and its result are recorded redacted in `tool.json`;
 * anything that is not the criterion's fault — no server at all, a tool that
 * will not answer, a call outliving its timeout — is unverified, not failed.
 */
async function runToolCheckJob(
  check: JobToolCheck,
  mcp: ProfileMcpServer[] | undefined,
  evidenceDir: string,
  checkDir: string,
  rules: readonly RedactionRule[],
): Promise<{ status: 'passed' | 'failed' | 'unverified'; reason?: string; evidence: string[] }> {
  if (mcp === undefined)
    return { status: 'unverified', reason: 'the profile registers no MCP server, so a tool check has nothing to call', evidence: [] }
  // The check calls a tool on one server's allowlist: the first entry that
  // names it and may run in the execute step. A tool two entries allowlist is
  // reached on the first.
  const entry = mcp.find((one) => one.steps.includes('execute') && one.tools.includes(check.tool))
  if (entry === undefined)
    return {
      status: 'unverified',
      reason: `no MCP server that may run in the execute step allowlists ${JSON.stringify(check.tool)}`,
      evidence: [],
    }
  const timeoutMs = check.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
  let result: McpToolResult | undefined
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      (async () => {
        const source = await connectMcpServer(entry, { callTimeoutMs: timeoutMs })
        try {
          result = await source.callResult(check.tool, check.args ?? {})
        } finally {
          await source.close()
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the tool call exceeded its ${timeoutMs} ms timeout`)), timeoutMs)
        timer.unref()
      }),
    ])
  } catch (error) {
    const cause = (error as Error & { cause?: Error }).cause
    return {
      status: 'unverified',
      reason: `the tool ${JSON.stringify(check.tool)} did not answer: ${cause ?? (error as Error).message}`,
      evidence: [],
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  if (result === undefined) return { status: 'unverified', reason: 'the tool call never finished', evidence: [] }
  const failures = evaluateToolAssertions(check.assert, result)
  const passed = !result.isError && failures.length === 0
  const reason = result.isError
    ? `the tool ${JSON.stringify(check.tool)} reported an error: ${result.text}`
    : failures.length > 0
      ? `the tool result failed ${failures.length} assertion(s): ${failures.join('; ')}`
      : undefined
  const dir = join(evidenceDir, checkDir)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'tool.json'),
    `${JSON.stringify(
      redactValue(
        {
          tool: check.tool,
          ...(check.args === undefined ? {} : { args: check.args }),
          result: {
            text: result.text,
            isError: result.isError,
            ...(result.structured === undefined ? {} : { structured: result.structured }),
          },
          assertions: failures,
          outcome: passed ? 'passed' : 'failed',
        },
        rules,
      ),
      null,
      2,
    )}\n`,
  )
  return { status: passed ? 'passed' : 'failed', ...(reason === undefined ? {} : { reason }), evidence: [`${checkDir}/tool.json`] }
}

function targetContext(target: ProfileTarget, loginValues?: string[]): FlowTargetContext {
  // The target's own host is always reachable; target.hosts names the rest.
  return { url: target.url, hosts: [new URL(target.url).hostname, ...target.hosts], undeclared: [], ...(target.login ? { loginValues } : {}) }
}

/**
 * A path in an `open` action is a page on the target: it resolves below the
 * target URL. The path an `assertUrl` holds the page to resolves the same
 * way (#430), so `/dashboard` on a target at `/app/` is `/app/dashboard`.
 */
function onTarget(action: FlowActionStep, url: string): FlowActionStep {
  if (action.action === 'assertUrl') {
    const resolved = pathOnTarget(url, action.path)
    return resolved === undefined ? action : { ...action, path: new URL(resolved).pathname }
  }
  if (action.action !== 'open' || !action.url.startsWith('/')) return action
  // Plan time refused a path that climbs out of the target.
  return { ...action, url: pathOnTarget(url, action.url) ?? action.url }
}

/**
 * Map the strings in a flow action that may carry run values, by field name.
 * The one list of them: plan-time validation and substitution both walk it.
 */
function mapFlowStrings(action: FlowActionStep, map: (value: string, field: string) => string): FlowActionStep {
  switch (action.action) {
    case 'open':
      return { ...action, url: map(action.url, 'url') }
    case 'type':
      return { ...action, value: map(action.value, 'value') }
    case 'choose':
      return { ...action, value: map(action.value, 'value') }
    case 'assertText':
      return { ...action, text: map(action.text, 'text') }
    case 'assertAbsent':
      return { ...action, text: map(action.text, 'text') }
    case 'assertOrder':
      // An item the run itself created carries a run value in its name (#498).
      return { ...action, names: action.names.map((name, index) => map(name, `names[${index}]`)) }
    case 'assertUrl': {
      // The path and each query value may name a run value (#430): the page
      // a step lands on is often one the run itself created.
      const query = action.query === undefined ? undefined : Object.fromEntries(Object.entries(action.query).map(([name, value]) => [name, map(value, `query.${name}`)]))
      return { ...action, path: map(action.path, 'path'), ...(query === undefined ? {} : { query }) }
    }
    default:
      return action
  }
}

/**
 * Write every host a target run's flow reached into `outbound.json`, and return
 * the connections to hosts the profile does not declare, one per host and port.
 * Only web traffic counts: a `data:` or `blob:` URL never leaves the browser.
 */
async function recordOutbound(
  attempts: readonly EgressAttempt[],
  target: FlowTargetContext,
  dir: string,
  rules: readonly RedactionRule[],
): Promise<string[]> {
  const reached = new Map<string, { host: string; port: number; protocol: string; declared: boolean; count: number }>()
  for (const attempt of attempts) {
    const key = `${attempt.host}:${attempt.port} (${attempt.protocol})`
    const entry = reached.get(key)
    if (entry !== undefined) entry.count += 1
    else reached.set(key, { ...attempt, declared: matchesStub(attempt.host, [{ hosts: target.hosts }]), count: 1 })
  }
  const entries = [...reached.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  await mkdir(dir, { recursive: true })
  const record = {
    target: target.url,
    declared: target.hosts,
    reached: entries.map(([, entry]) => ({ host: entry.host, port: entry.port, protocol: entry.protocol, declared: entry.declared, count: entry.count })),
  }
  await writeFile(join(dir, 'outbound.json'), `${JSON.stringify(redactValue(record, rules), null, 2)}\n`)
  return entries.filter(([, entry]) => !entry.declared).map(([key]) => key)
}

/**
 * Substitute mail and SMS references in a command check's strings at
 * run time, from the artefacts the run has observed so far (#69). A reference
 * the registry cannot resolve — no message, no links, or a single-use artefact
 * that is already spent — returns the reason the check is skipped unverified,
 * and the check never runs.
 */
function resolveArtefactFields(
  check: JobCommandCheck,
  artefacts: Artefacts,
  consumer: string,
): ResolvedArtefacts | { ok: false; reason: string } {
  const names = new Set<string>()
  for (const text of [check.run, ...(check.cwd === undefined ? [] : [check.cwd]), ...Object.values(check.env ?? {})]) {
    for (const match of text.matchAll(REFERENCE)) {
      const name = match[1] ?? ''
      if (name.startsWith('mail.') || name.startsWith('sms.')) names.add(name)
    }
  }
  const read = resolveMessages(names, artefacts, consumer)
  if (!read.ok) return read
  const { substitute, consumed } = read
  return {
    ok: true,
    check: {
      ...check,
      run: substitute(check.run),
      ...(check.cwd === undefined ? {} : { cwd: substitute(check.cwd) }),
      ...(check.env === undefined
        ? {}
        : {
            env: Object.fromEntries(
              Object.entries(check.env).map(([key, value]) => [key, substitute(value)]),
            ),
          }),
    },
    consumed,
  }
}

/**
 * Substitute mail and SMS references in a flow's open URLs and
 * typed values at run time (#64). Returns the resolved actions with the values
 * substituted, plus every artefact value that landed on the page, so the
 * caller sweeps them from the action log like the flow's own codes.
 */
function resolveFlowArtefacts(
  actions: FlowActionStep[],
  artefacts: Artefacts,
  consumer: string,
): { ok: true; actions: FlowActionStep[]; values: string[]; codes: string[] } | { ok: false; reason: string } {
  const names = new Set<string>()
  for (const action of actions) {
    mapFlowStrings(action, (value) => {
      for (const match of value.matchAll(REFERENCE)) {
        const name = match[1] ?? ''
        if (name.startsWith('mail.') || name.startsWith('sms.')) names.add(name)
      }
      return value
    })
  }
  const read = resolveMessages(names, artefacts, consumer)
  if (!read.ok) return read
  return {
    ok: true, actions: actions.map(action => mapFlowStrings(action, read.substitute)),
    values: read.consumed.map(entry => entry.artefact), codes: read.withheld,
  }
}

/** Peek at every value before consuming any. A missing link must not spend a code from another message. */
function resolveMessages(names: Set<string>, artefacts: Artefacts, consumer: string) {
  const resolved = new Map<string, string>()
  const consumed: ResolvedArtefacts['consumed'] = []
  const withheld: string[] = []
  const spend: Array<() => void> = []
  for (const name of names) {
    const [kind, checkName, field] = name.split('.')
    if ((kind !== 'mail' && kind !== 'sms') || !checkName || (field !== 'link' && field !== 'code') || name.split('.').length !== 3)
      return { ok: false as const, reason: `malformed artefact reference {{${name}}}` }
    const ledger = artefacts.forSource(kind)
    const outcome = ledger.peek(checkName, field)
    if (!outcome.ok) return outcome
    resolved.set(name, outcome.artefact)
    consumed.push({ source: `${kind}.${checkName}`, artefact: outcome.artefact })
    if (field === 'code' || kind === 'sms') withheld.push(outcome.artefact)
    if (outcome.singleUse) spend.push(() => ledger.spend(checkName, field, consumer))
  }
  for (const commit of spend) commit()
  const substitute = (text: string): string => text.replace(REFERENCE, (token, name) => resolved.get(name) ?? token)
  return { ok: true as const, consumed, withheld, substitute }
}

interface CheckOutcome {
  status: 'passed' | 'failed' | 'unverified'
  reason?: string
  stdout: string
  stderr: string
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
  /**
   * The bytes the streams were read from, as the command wrote them (#524):
   * a stream that is partly binary is saved from these, so each binary
   * span's note counts the bytes the command wrote, not their decoding.
   */
  stdoutBytes?: Buffer
  stderrBytes?: Buffer
  code?: number
  selected?: string[]
  /** The gate refused a destination the profile does not declare (#224). */
  refused?: boolean
}

/** The selection a declared test command carries (#157): which placeholder is
 * the filter, and the machine-readable format the command's report is read
 * from. Present only when the profile declares both. */
interface Selection {
  filter: string
  report: ReportFormat
}

const MAX_CAPTURE_BYTES = 1024 * 1024
const KILL_GRACE_MS = 500
const HARD_SETTLE_GRACE_MS = 250

/**
 * Resolve a check's cwd against the job's repoPath, refusing absolute paths and
 * anything that escapes the repository. Returns undefined when refused.
 */
function resolveCheckCwd(cwd: string | undefined, repoPath: string): string | undefined {
  if (cwd === undefined) return repoPath
  if (isAbsolute(cwd)) return undefined
  const full = resolve(repoPath, cwd)
  const rel = relative(repoPath, full)
  if (rel === '..' || rel.startsWith(`..${sep}`)) return undefined
  return full
}

/**
 * Command checks are split on whitespace and spawned without a shell, so a
 * character with shell meaning cannot reach the intent it was written with
 * (#64): the command would run with it as a literal token and fail for a
 * reason that has nothing to do with the criterion. Named here, unverified,
 * rather than failed: a check that cannot run disproves nothing.
 */
/**
 * The runner's shell-syntax judgment, shared with plan-time validation (#136).
 * It lives in duration.ts, a module with no imports, so the profile's command
 * validation (#93) reads the same class without a cycle through this module.
 */
export { shellCharacter } from './duration.js'
function unrunnableCommandReason(run: string): string | undefined {
  const character = shellCharacter(run)
  if (character === undefined) return undefined
  return `the planned command cannot run: command checks are split on whitespace and spawned without a shell, so ${JSON.stringify(character)} is not interpreted`
}

/**
 * Kill the check's process group, not just the direct child: checks routinely
 * fork children that inherit the stdio pipes, and killing only the parent would
 * leave those grandchildren holding the pipes open, which stalls `close`.
 */
function killCheck(child: { pid?: number; kill(signal?: NodeJS.Signals): boolean }, signal: NodeJS.Signals): void {
  if (child.pid === undefined) {
    // The process is the cell's docker run (#224): it has no process group
    // of its own, and the signal is what stops the container it started.
    child.kill(signal)
    return
  }
  if (process.platform === 'win32') {
    child.kill(signal)
    return
  }
  try {
    process.kill(-child.pid, signal)
  } catch {
    child.kill(signal)
  }
}

/**
 * The environment a command step runs under. A check that carries `env` always
 * opts into the minimal deterministic environment (PATH, HOME and its own
 * entries). On a containerised run a check without `env` inherits the harness
 * environment unchanged, which the image controls. On a host nothing controls
 * it, so the minimal deterministic environment is the rule for every command
 * step there (#91): pull request code never inherits a host's tokens.
 */
function checkEnvironment(env: JobCommandCheck['env'], execution: ExecutionKind | undefined): Record<string, string> | undefined {
  if (execution !== 'native' && env === undefined) {
    const filtered = withoutFixtures(process.env)
    if (Object.keys(filtered).length === Object.keys(process.env).length) return undefined
    return Object.fromEntries(Object.entries(filtered).filter((entry): entry is [string, string] => entry[1] !== undefined))
  }
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '',
    ...(env ?? {}),
  }
}

/**
 * The selection a check verifies with: the filter value the plan filled into
 * the declared command's filter placeholder, and the report format the
 * profile declared for reading it (#157). The check's run is matched against
 * every declared command's run shape - same tokens, placeholders taking the
 * filled values - and one match resolves it. None or several leave the check
 * a plain command, and the verifier's exercise rule still applies to it.
 */
function resolveSelection(
  check: JobCommandCheck,
  commands: Record<string, ProfileCommand> | undefined,
): Selection | undefined {
  if (commands === undefined) return undefined
  const tokens = check.run.split(/\s+/).filter((token) => token !== '')
  const matches = Object.values(commands).filter((command) => {
    if (command.filter === undefined || command.report === undefined) return false
    const template = command.run.split(/\s+/).filter((token) => token !== '')
    if (template.length !== tokens.length) return false
    return template.every((token, index) => tokenFillsTemplate(token, tokens[index]))
  })
  if (matches.length !== 1) return undefined
  const declared = matches[0]
  if (declared === undefined || declared.filter === undefined || declared.report === undefined) return undefined
  const template = declared.run.split(/\s+/).filter((token) => token !== '')
  const position = template.findIndex((token) => token.includes(`{{${declared.filter}}}`))
  if (position < 0) return undefined
  const templateToken = template[position]
  if (templateToken === undefined) return undefined
  const filter = placeholderValue(templateToken, tokens[position])
  if (filter === undefined) return undefined
  return { filter, report: declared.report }
}

/**
 * Whether a template token matches the token the plan filled in. `{{name}}`
 * takes the whole token; a placeholder embedded in a token, such as
 * `--testNamePattern={{name}}`, matches the token whose constants agree; a
 * constant must be equal.
 */
export function tokenFillsTemplate(template: string, filled: string | undefined): boolean {
  if (filled === undefined) return false
  if (template.startsWith('{{') && template.endsWith('}}')) return true
  const embedded = /\{\{[^{}]+\}\}/.exec(template)
  if (embedded === null) return template === filled
  const prefix = template.slice(0, embedded.index)
  const suffix = template.slice(embedded.index + embedded[0].length)
  return filled.startsWith(prefix) && filled.endsWith(suffix) && filled.length >= prefix.length + suffix.length
}

/**
 * The value a placeholder of a template token takes: the whole filled token
 * for a whole-token placeholder, the text around the constants for one
 * embedded in a token.
 */
export function placeholderValue(template: string, filled: string | undefined): string | undefined {
  if (filled === undefined) return undefined
  if (template.startsWith('{{') && template.endsWith('}}')) return filled
  const embedded = /\{\{[^{}]+\}\}/.exec(template)
  if (embedded === null) return undefined
  const prefix = template.slice(0, embedded.index)
  const suffix = template.slice(embedded.index + embedded[0].length)
  if (!filled.startsWith(prefix) || !filled.endsWith(suffix)) return undefined
  return filled.slice(prefix.length, filled.length - suffix.length)
}

function testNames(report: ReportFormat, stdout: string): string[] | undefined {
  if (report === 'vitest-json') {
    try {
      const parsed: unknown = JSON.parse(stdout)
      if (typeof parsed !== 'object' || parsed === null) return undefined
      const testResults = (parsed as { testResults?: unknown }).testResults
      if (!Array.isArray(testResults)) return undefined
      const names: string[] = []
      for (const entry of testResults) {
        const assertionResults = (entry as { assertionResults?: unknown }).assertionResults
        if (!Array.isArray(assertionResults)) return undefined
        for (const assertion of assertionResults) {
          const status = (assertion as { status?: unknown }).status
          if (status === 'skipped' || status === 'todo') continue
          const name = (assertion as { fullName?: unknown }).fullName
          if (typeof name !== 'string') return undefined
          names.push(name)
        }
      }
      return names
    } catch {
      return undefined
    }
  }
  if (report === 'junit-xml') {
    const names: string[] = []
    // A wrapper may print a bare testcase as the first byte of the report.
    // The name check below already skips any XML preamble.
    for (const part of stdout.split(/(?=<testcase\b)/)) {
      const name = /<testcase\b[^>]*\bname="([^"]*)"/.exec(part)?.[1]
      if (name === undefined) continue
      if (part.includes('<skipped')) continue
      names.push(name)
    }
    return names
  }
  const names: string[] = []
  for (const line of stdout.split('\n')) {
    const tap = /^(?:ok|not ok) \d+ (?:- )?(.+)$/.exec(line.trim())
    if (tap === null || tap[1] === undefined) continue
    if (/\#\s*skip/i.test(tap[1])) continue
    names.push(tap[1].split(' #')[0]?.trim() ?? '')
  }
  return names
}

function selectionVerdict(
  selection: Selection,
  stdout: string,
): { status: 'passed'; selected: string[] } | { status: 'unverified'; reason: string; selected?: string[] } {
  const names = testNames(selection.report, stdout)
  if (names === undefined)
    return {
      status: 'unverified',
      reason: `the check's report could not be read as ${selection.report}, so the filter's selection is unknown`,
    }
  let matchesName: (name: string) => boolean
  try {
    const pattern = new RegExp(selection.filter)
    matchesName = (name) => pattern.test(name)
  } catch {
    matchesName = (name) => name.includes(selection.filter)
  }
  const selected = names.filter((name) => matchesName(name))
  if (selected.length === 0)
    return {
      status: 'unverified',
      reason: `the filter ${selection.filter} selected none of the ${names.length} tests the command ran, so nothing it names was exercised`,
      selected: [],
    }
  if (selected.length === names.length)
    return {
      status: 'unverified',
      reason: `the filter ${selection.filter} selected all ${names.length} tests: a whole-suite run does not prove a filtered criterion`,
      selected,
    }
  return { status: 'passed', selected }
}

/**
 * A suite may fail before its first step (#463). Check both streams and
 * all summaries so a skipped scenario cannot hide a real failure. Inspect
 * the declaration, never the filter a plan supplied.
 */
function suiteStepGap(suite: ProfileSuite, ran: SuiteCheckOutcome): string | undefined {
  if (ran.outcome === 'unverified') return undefined
  let cucumber = /(?:^|[\s/])(?:qa-)?cucumber(?:-js|-junit|\.js)?(?:\s|$)/.test(suite.command)
  let empty = false
  let printedStep = false
  let testResult = false
  for (const stream of [ran.stdout, ran.stderr]) {
    for (const line of stream.replace(ANSI_CODES, '').split(/[\r\n]/)) {
      const text = line.trim()
      if (!text) continue
      // A verbose formatter may print the failing step and its assertion
      // without a step count. Explicit skipped counts still take precedence.
      if (/^(?:Given|When|Then|And|But)\s+\S/.test(text)) printedStep = true
      const summary = /^(\d+) (scenario|step)s?(?: \(([^)]+)\))?$/.exec(text)
      if (summary === null) {
        // A wrapper can report an assertion or a test summary without a
        // Gherkin step count. Do not count a failed *scenario* as a step.
        if (/\bAssertionError\b|\b[1-9]\d* (?:passed|failed|failures?)\b/i.test(text)) testResult = true
        continue
      }
      const counts = summary[3] ?? ''
      if (summary[2] === 'scenario') {
        if (summary[1] === '0' || /\b[1-9]\d* failed\b/.test(counts)) cucumber = true
        continue
      }
      if (/\b[1-9]\d* (?:passed|failed)\b/.test(counts)) return undefined
      if (/\b\d+ (?:skipped|pending|undefined|ambiguous)\b/.test(counts)) cucumber = true
      if (summary[1] === '0' || counts !== '') empty = true
    }
  }
  if (!empty && (printedStep || ran.outcome !== 'failed')) return undefined
  if (!cucumber) {
    if (!empty) {
      // Declared reports are counted by the filter. Missing text from a
      // truncated stream cannot establish that no step ran. A command or
      // visual suite can report a failure without using steps at all.
      if (suite.report !== undefined || ran.stdoutTruncated || ran.stderrTruncated) return undefined
      if (suite.kind !== 'flow') return undefined
    }
    if (testResult || testNames('node-tap', ran.stdout)?.length || testNames('node-tap', ran.stderr)?.length) return undefined
    if (!empty && (testNames('junit-xml', ran.stdout)?.length || testNames('vitest-json', ran.stdout)?.length)) return undefined
  }
  return `${cucumber ? 'Cucumber' : 'the runner'} exited ${ran.code ?? 'unknown'} and no step passed or failed`
}

/** What a filtered suite's report says ran (#376): at least one test, or the reason none can be counted. */
function filteredSuiteRun(
  report: ReportFormat,
  filter: string,
  stdout: string,
): { status: 'passed'; selected: string[] } | { status: 'unverified'; reason: string; selected?: string[] } {
  const names = testNames(report, stdout)
  if (names === undefined)
    return { status: 'unverified', reason: `its report could not be read as ${report}, so what the filter ${filter} ran is unknown` }
  if (names.length === 0)
    return { status: 'unverified', reason: `the filter ${filter} ran no test, so nothing it names was exercised`, selected: [] }
  return { status: 'passed', selected: names }
}

/**
 * A filtered suite that exited non-zero (#504): a failure when its report
 * shows a test ran, and otherwise a run that never reached the test its
 * filter names, whose exit says nothing about the criterion.
 */
function failedFilteredSuiteRun(
  report: ReportFormat,
  filter: string,
  stdout: string,
  code: number | undefined,
): { status: 'unverified'; reason: string; selected: string[] } | undefined {
  const names = testNames(report, stdout)
  if (names !== undefined && names.length > 0) return undefined
  return {
    status: 'unverified',
    reason: `the filter ${filter} ran no test and the suite exited ${code ?? 'unknown'}, so nothing it names was exercised`,
    selected: [],
  }
}

// Only the runner's captured stdout can supply the record. Never follow
// a path supplied in the output or interpret a truncated tail as a report.
function suiteJson(ran: SuiteCheckOutcome, rules: readonly RedactionRule[]): string | undefined {
  if (ran.stdoutTruncated || !ran.stdoutBytes || ran.stdoutBytes.length > SUITE_TAIL_BYTES) return undefined
  const text = decodeText(ran.stdoutBytes)
  if (text === undefined) return undefined
  let record: unknown
  try {
    record = JSON.parse(text)
  } catch {
    // A parser diagnostic may include the unredacted input.
    return undefined
  }
  if (!record || typeof record !== 'object' || Array.isArray(record) || Object.keys(record).length === 0) return undefined
  // Redaction covers values. Refuse keys that would expose secrets and
  // bound the depth before walking and serializing the object recursively.
  const pending = [{ node: record, depth: 1 }]
  while (pending.length) {
    const { node, depth } = pending.pop()!
    if (depth > 32) return undefined
    for (const [key, value] of Object.entries(node)) {
      if (redactText(key, rules) !== key) return undefined
      if (typeof value === 'number' && !Number.isFinite(value)) return undefined
      if (value && typeof value === 'object') pending.push({ node: value, depth: depth + 1 })
    }
  }
  const swept = redactValue(record, rules)
  const pretty = `${JSON.stringify(swept, null, 2)}\n`
  if (Buffer.byteLength(pretty) <= SUITE_TAIL_BYTES) return pretty
  const saved = JSON.stringify(swept)
  return Buffer.byteLength(saved) <= SUITE_TAIL_BYTES ? saved : undefined
}

/**
 * Why a suite check cannot run as planned (#376), or undefined when it can: a
 * filter must meet a suite that takes one, a suite that takes one must be
 * given one, and the value must be one safe token.
 */
function suiteFilterRefusal(suite: ProfileSuite, filter: string | undefined): string | undefined {
  if (suite.filter === undefined && filter !== undefined)
    return `suite ${suite.name} takes no filter, so it cannot run only ${filter}; the flow is unverified, not failed`
  if (suite.filter !== undefined && filter === undefined)
    return `suite ${suite.name} takes a filter ({{${suite.filter}}}) naming the test to run, and the check names none; the flow is unverified, not failed`
  if (filter === undefined) return undefined
  const violation = suiteFilterViolation(filter)
  return violation === undefined ? undefined : `suite ${suite.name} filter refused: ${violation}`
}

/**
 * The end of a stream, bounded in bytes (#272). Chunks are kept as they
 * arrive and whole leading ones are let go once the rest still fills the
 * bound, so a suite that prints for an hour costs the bound and no more. The
 * text is decoded once, at the end, from the last `limit` bytes: a character
 * cut in half by the bound is dropped rather than shown as a replacement.
 */
class TailCapture {
  private chunks: Buffer[] = []
  private bytes = 0
  private dropped = false

  constructor(private readonly limit: number) {}

  push(chunk: Buffer | string): void {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    this.chunks.push(buffer)
    this.bytes += buffer.length
    while (this.chunks.length > 1 && this.bytes - (this.chunks[0] as Buffer).length >= this.limit) {
      this.bytes -= (this.chunks.shift() as Buffer).length
      this.dropped = true
    }
  }

  read(): { text: string; bytes: Buffer; truncated: boolean } {
    const all = Buffer.concat(this.chunks)
    if (all.length <= this.limit) return { text: all.toString('utf8'), bytes: all, truncated: this.dropped }
    let start = all.length - this.limit
    // A UTF-8 continuation byte is 10xxxxxx: step past the rest of a character the bound cut.
    while (start < all.length && ((all[start] as number) & 0xc0) === 0x80) start += 1
    const bytes = all.subarray(start)
    return { text: bytes.toString('utf8'), bytes, truncated: true }
  }
}

/** How a check that ran nothing is named (#529): the pipeline reads this start, so it is the contract. */
const RAN_NOTHING_REASON = 'the check ran nothing'

/**
 * A check whose command exited with the code its declaration names for
 * running nothing (#529), read as unverified with the first line the command
 * printed (stdout, else stderr). Only a failure is read this way, and only
 * for the declared form: a check that fills no declaration, or one that
 * declares no such code, keeps the outcome it had.
 */
function ranNothing(outcome: CheckOutcome, declared: ProfileCommand | undefined): CheckOutcome {
  const code = declared?.notRunExit
  if (code === undefined || outcome.status !== 'failed' || outcome.code !== code) return outcome
  const firstLine = (text: string) => text.split('\n').map((line) => line.trim()).find((line) => line !== '')
  const said = firstLine(outcome.stdout) ?? firstLine(outcome.stderr)
  return {
    ...outcome,
    status: 'unverified',
    reason:
      `${RAN_NOTHING_REASON}: it exited ${code}, which its declared command names as running nothing, and ` +
      (said === undefined ? 'printed nothing' : `said: ${said.slice(0, 300)}`),
  }
}

/**
 * Whether a command's exit says the program could not do its job, as
 * distinct from doing it and answering no (#262). Only where the program's
 * own contract draws that line: grep exits 0 for a match, 1 for none, and 2
 * or more when it could not read its pattern or its files. A check that
 * could not look has disproven nothing.
 *
 * Deliberately no wider. An interpreter that fails to load a script (node's
 * ERR_MODULE_NOT_FOUND, exit 1) cannot be told from a check that failed for
 * the reason it exists: a script that imports what the change was meant to
 * add fails the same way when the change did not add it.
 */
function couldNotLook(tokens: string[], code: number | null): boolean {
  return tokens[0] === 'grep' && code !== null && code >= 2
}

export function runCommandCheck(
  check: JobCommandCheck,
  cwd: string,
  timeoutMs: number,
  execution?: ExecutionKind,
  selection?: Selection,
  /** How a contained check's process is had (#224): the cell's docker run. Absent, the command is spawned here. */
  inCell?: (tokens: string[], cwd: string, env: Record<string, string> | undefined) => CellProcess,
  /**
   * Which end of an output past the capture limit is kept (#272). A command
   * check keeps the start, as it always did. A suite keeps the end: a test
   * run says what failed last.
   */
  keep: 'head' | 'tail' = 'head',
): Promise<CheckOutcome> {
  const env = checkEnvironment(check.env, execution)
  return new Promise((resolve) => {
    const tokens = check.run.split(/\s+/).filter((token) => token !== '')
    let stdout = ''
    let stderr = ''
    // The bytes behind the text, chunk for chunk (#524).
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutTruncated = false
    let stderrTruncated = false
    let timedOut = false
    let settled = false
    let killTimer: NodeJS.Timeout | undefined
    // A stream whose end is kept is held as bytes until the check settles
    // (#272): the bound is a size on disk, and a character is not a byte.
    const tail = keep === 'tail' ? { stdout: new TailCapture(MAX_CAPTURE_BYTES), stderr: new TailCapture(MAX_CAPTURE_BYTES) } : undefined
    const settle = (outcome: CheckOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(hardTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (tail === undefined) resolve({ ...outcome, stdoutBytes: Buffer.concat(stdoutChunks), stderrBytes: Buffer.concat(stderrChunks) })
      else {
        const out = tail.stdout.read()
        const err = tail.stderr.read()
        resolve({
          ...outcome,
          stdout: out.text,
          stderr: err.text,
          stdoutBytes: out.bytes,
          stderrBytes: err.bytes,
          stdoutTruncated: out.truncated,
          stderrTruncated: err.truncated,
        })
      }
    }
    // detached puts the check in its own process group so a group-wide kill also
    // reaches grandchildren that inherited the stdio pipes. A contained check's
    // process is the docker run itself: killing it is what stops the container.
    const child: CellProcess = inCell?.(tokens, cwd, env) ?? spawn(tokens[0] ?? '', tokens.slice(1), {
      cwd,
      ...(env === undefined ? {} : { env }),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    const timer = setTimeout(() => {
      timedOut = true
      killCheck(child, 'SIGTERM')
      killTimer = setTimeout(() => killCheck(child, 'SIGKILL'), KILL_GRACE_MS)
    }, timeoutMs)
    // Last resort: a grandchild that inherited the stdio pipes can keep `close`
    // from firing forever, so resolve hard at the deadline regardless.
    const hardTimer = setTimeout(
      () =>
        settle({
          status: 'unverified',
          reason: `check timed out after ${timeoutMs}ms`,
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
        }),
      timeoutMs + KILL_GRACE_MS + HARD_SETTLE_GRACE_MS,
    )
    child.stdout?.on('data', (chunk) => {
      if (tail !== undefined) tail.stdout.push(chunk)
      else if (stdout.length < MAX_CAPTURE_BYTES) {
        stdout += chunk
        stdoutChunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
      } else stdoutTruncated = true
    })
    child.stderr?.on('data', (chunk) => {
      if (tail !== undefined) tail.stderr.push(chunk)
      else if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr += chunk
        stderrChunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
      } else stderrTruncated = true
    })
    child.on('error', (error) => {
      // A spawn failure is a binary the plan named that this host does not
      // have: nothing ran, so nothing about the change was tested, and the
      // reason names the same planning gap the shell guard does (#64).
      settle({ status: 'unverified', reason: `the planned command cannot run: ${String(error)}`, stdout, stderr })
    })
    child.on('close', (code) => {
      if (timedOut)
        settle({
          status: 'unverified',
          reason: `check timed out after ${timeoutMs}ms`,
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
        })
      else if (code === 0) {
        if (selection === undefined)
          settle({ status: 'passed', code, stdout, stderr, stdoutTruncated, stderrTruncated })
        else {
          const verdict = selectionVerdict(selection, stdout)
          settle({
            code,
            stdout,
            stderr,
            stdoutTruncated,
            stderrTruncated,
            ...verdict,
          })
        }
      } else if (couldNotLook(tokens, code)) {
        // The program did not do its job at all, which is not the same as
        // running and answering no (#262): nothing was disproven, so the
        // criterion is unverified, with the program's own words.
        const said = stderr.split('\n').map((line) => line.trim()).find((line) => line !== '')
        settle({
          status: 'unverified',
          code: code === null ? undefined : code,
          reason:
            `grep exited ${String(code)}, which is grep failing to read what it was given and not "no match" (that is exit 1), so the check did not look` +
            (said === undefined ? '' : `: ${said.slice(0, 300)}`),
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
        })
      } else
        settle({
          status: 'failed',
          code: code === null ? undefined : code,
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
        })
    })
  })
}

/**
 * Run a named command contained (#224): the command runs in a cell of its
 * own, with no network but the declared hosts through the gate, and the
 * checkout copied in and mounted read-only where the command runs from. The
 * gate's record is the evidence of what the command reached, written beside
 * its streams; a destination the profile does not declare refuses the check.
 */
async function runContainedCommandCheck(
  check: JobCommandCheck,
  cwd: string,
  repoRoot: string,
  cwdRel: string | undefined,
  timeoutMs: number,
  execution: ExecutionKind | undefined,
  selection: Selection | undefined,
  cell: CommandCellContext,
  scratch: string[] | undefined,
  dir: string,
  rules: readonly RedactionRule[],
): Promise<CheckOutcome> {
  let made: CommandCell
  try {
    made = await cell.start({ ...cell.request, checkout: repoRoot, ...(cwdRel === undefined ? {} : { cwd: cwdRel }), ...(scratch === undefined ? {} : { scratch }) })
  } catch (error) {
    // Cell startup is check infrastructure (#224): like a flow whose backend
    // does not start, the answer is an unverified outcome the run keeps, not
    // a result it loses. Refused, so a flaky daemon is never baked into the
    // cache as the criterion's verdict, and the record says the cell never
    // got to prove anything.
    await writeOutbound(
      dir,
      {
        command: check.run,
        containment: 'cell',
        declared: [...cell.request.hosts],
        reached: [],
        incomplete: sanitizeLine((error as Error).message),
      },
      rules,
    )
    return {
      status: 'unverified',
      stdout: '',
      stderr: '',
      reason: `the command's cell did not start: ${sanitizeLine((error as Error).message)}`,
      refused: true,
    }
  }
  let outcome: CheckOutcome
  try {
    outcome = await runCommandCheck(check, cwd, timeoutMs, execution, selection, (tokens, _cwd, env) => made.run(tokens, env))
  } finally {
    // The record is written by the gate as it stops, whatever the command
    // did with the time it had.
    await made.dispose()
  }
  let record: CellRecord
  try {
    record = made.record()
  } catch (error) {
    record = { reached: [], incomplete: sanitizeLine((error as Error).message) }
  }
  await writeOutbound(
    dir,
    {
      command: check.run,
      containment: 'cell',
      declared: [...cell.request.hosts],
      reached: record.reached,
      ...(record.incomplete === undefined ? {} : { incomplete: record.incomplete }),
    },
    rules,
  )
  const undeclared = record.reached
    .filter((host) => !host.declared)
    .map((host) => `${host.host}:${host.port} (${host.protocol})`)
  // An incomplete record is not the whole of what the command reached, so it
  // proves nothing: the check is unverified, and refused so the gap is never
  // baked into the cache as the criterion's verdict.
  if (record.incomplete !== undefined)
    return {
      ...outcome,
      status: 'unverified',
      refused: true,
      reason: `refused: the record of what the command reached is incomplete: ${record.incomplete}`,
    }
  if (undeclared.length > 0)
    return {
      ...outcome,
      status: 'unverified',
      refused: true,
      reason: `refused: undeclared host: ${undeclared.join(', ')}; the profile does not list it in the command's declared hosts`,
    }
  return outcome
}

/** Write what a command reached into the check's `outbound.json` (#224). */
async function writeOutbound(dir: string, record: Record<string, unknown>, rules: readonly RedactionRule[]): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'outbound.json'), `${JSON.stringify(redactValue(record, rules), null, 2)}\n`)
}

/**
 * A suite's stream as it is saved (#272). Past the capture limit only the end
 * is kept, and the file says so first. The cut falls anywhere, so the partial
 * first line is dropped with it: half a line is no use to a reader, and half
 * a secret is one the sweep cannot recognise.
 */
function suiteStream(text: string, truncated: boolean | undefined): string {
  if (truncated !== true) return text
  // A line ends at a line feed or at a carriage return, which is how a
  // progress display ends its lines. With no line end after the cut there
  // is no whole line to keep, and a fragment is not kept.
  const lineEnd = /\r\n|\n|\r/.exec(text)
  const kept = lineEnd === null ? '[the kept part held no complete line, so nothing of it is shown]\n' : text.slice(lineEnd.index + lineEnd[0].length)
  return `[the start was dropped: only the last 1 MiB is kept]\n${kept}`
}

/** Bytes of swept text per excerpt of a long suite stream (#275, #587). */
export const SUITE_TAIL_BYTES = 16 * 1024

/**
 * Prefer a whole report in two or three bounded reads. For larger reports
 * keep the opening observations and the summary with a measured gap.
 * Cut at line boundaries when possible. A report with a single very long
 * line (such as compact XML) still has readable, labelled fragments.
 */
function suiteExcerpts(saved: string, name: string): { head: string; middle?: string; tail: string } | undefined {
  const bytes = Buffer.from(saved, 'utf8')
  if (bytes.length <= SUITE_TAIL_BYTES) return undefined
  let start = bytes.length - SUITE_TAIL_BYTES
  while (((bytes[start] as number) & 0xc0) === 0x80) start += 1
  const suffix = bytes.subarray(start).toString('utf8')
  const boundary = bytes[start - 1] === 10 || (bytes[start - 1] === 13 && bytes[start] !== 10)
  const line = /\r\n|\n|\r/.exec(suffix)
  const skip = boundary || line === null ? 0 : line.index + line[0].length
  const beforeTail = Math.ceil(bytes.length / SUITE_TAIL_BYTES) - 1
  const splitLine = skip === suffix.length || (beforeTail <= 2 && start + Buffer.byteLength(suffix.slice(0, skip)) > beforeTail * SUITE_TAIL_BYTES)
  const tail = splitLine ? suffix : suffix.slice(skip)
  const tailPartial = !boundary && tail === suffix
  const tailStart = bytes.length - Buffer.byteLength(tail)

  let end = Math.min(tailStart, SUITE_TAIL_BYTES)
  while (((bytes[end] as number) & 0xc0) === 0x80) end -= 1
  const prefix = bytes.subarray(0, end).toString('utf8')
  const lastBreak = Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r'))
  const lines = lastBreak < 0 ? prefix : prefix.slice(0, lastBreak + 1)
  const head = end === tailStart || (beforeTail <= 2 && tailStart - Buffer.byteLength(lines) > SUITE_TAIL_BYTES) ? prefix : lines
  const headEnd = Buffer.byteLength(head)
  const between = tailStart - headEnd
  const middle = between > 0 && between <= SUITE_TAIL_BYTES ? bytes.subarray(headEnd, tailStart).toString('utf8') : undefined
  const gap = between === 0 ? 'continues' : middle === undefined ? `${between} bytes omitted` : 'continues in the middle excerpt'
  const headNote = /[\r\n]$/.test(head) ? '' : '\n[partial line]\n'
  const tailNote = tailPartial ? 'partial line at the start' : 'the end of a test run is where its result is'
  return {
    head: `${head}${headNote}[${name}: ${gap} before the tail]\n`,
    middle,
    tail: `[the last ${SUITE_TAIL_BYTES / 1024} KiB of ${name}, which is ${bytes.length} bytes: ${tailNote}]\n${tail}`,
  }
}

/** A saved stream without the notes `suiteStream` wrote into it, which are not the suite's words. */
function suiteBody(saved: string, truncated: boolean): string {
  if (!truncated) return saved
  return saved
    .split('\n')
    .filter((line) => line !== '[the start was dropped: only the last 1 MiB is kept]' && line !== '[the kept part held no complete line, so nothing of it is shown]')
    .join('\n')
}

const SUITE_REASON_STDOUT_LINES = 6
const SUITE_REASON_STDERR_LINES = 3
const SUITE_REASON_LINE_CHARS = 200
// Colour and cursor codes a test runner prints for a terminal; they stay in
// the saved file, which is what the suite wrote, and out of the reason.
// The escape character is spelled by its code, so no control character sits
// in a regular expression literal.
const ANSI_CODES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')

function lastLines(text: string, count: number): string[] {
  return text
    .replace(ANSI_CODES, '')
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(-count)
    .map((line) => (line.length > SUITE_REASON_LINE_CHARS ? `${line.slice(0, SUITE_REASON_LINE_CHARS)}...` : line))
}

/**
 * How a failed suite's output ended, for its reason (#272): the last lines
 * of each stream, each bounded, joined on one line so the reason stays one
 * cell of the comment's table. The whole output is in the files beside it.
 */
function suiteOutputTail(stdout: string, stderr: string, includeError = false): string {
  const out = lastLines(stdout, SUITE_REASON_STDOUT_LINES)
  const err = lastLines(stderr, SUITE_REASON_STDERR_LINES)
  // A driver load error can precede a long backtrace. Keep the diagnosis
  // as well as the tail, bounded only after redaction (#463).
  const first = includeError ? stderr.replace(ANSI_CODES, '').trim().split(/[\r\n]/, 1)[0]?.trim() : undefined
  const diagnosis = first && !err.includes(first) ? `; stderr began: ${first.slice(0, SUITE_REASON_LINE_CHARS)}` : ''
  return diagnosis + (out.length === 0 ? '' : `; its output ended: ${out.join(' / ')}`) + (err.length === 0 ? '' : `; stderr ended: ${err.join(' / ')}`)
}

function truncationNote(outcome: CapturedStreams, stream: 'stdout' | 'stderr', who: string): string {
  const text = stream === 'stdout' ? outcome.stdout : outcome.stderr
  const truncated = (stream === 'stdout' ? outcome.stdoutTruncated : outcome.stderrTruncated) === true
  const binary = binaryStream(text, stream === 'stdout' ? outcome.stdoutBytes : outcome.stderrBytes)
  const marker = truncated ? '\n[truncated at 1 MiB]\n' : ''
  if (binary === undefined) return `${text}${marker}`
  if (binary.whole) return binaryNote(binary.bytes, who, stream, truncated ? 'first' : undefined)
  return `${renderPieces(binary.pieces)}${marker}`
}

/** The streams a command check or a suite captured, as their saved files are made from them. */
type CapturedStreams = Pick<CheckOutcome, 'stdout' | 'stderr' | 'stdoutTruncated' | 'stderrTruncated' | 'stdoutBytes' | 'stderrBytes'>

/** A suite's stream as it is saved (#272, #470, #524): bounded with the end kept, and its binary spans as notes. */
function suiteSaved(outcome: CapturedStreams, stream: 'stdout' | 'stderr', who: string): string {
  const text = stream === 'stdout' ? outcome.stdout : outcome.stderr
  const truncated = (stream === 'stdout' ? outcome.stdoutTruncated : outcome.stderrTruncated) === true
  const binary = binaryStream(text, stream === 'stdout' ? outcome.stdoutBytes : outcome.stderrBytes)
  if (binary === undefined) return suiteStream(text, truncated)
  if (binary.whole) return binaryNote(binary.bytes, who, stream, truncated ? 'last' : undefined)
  if (!truncated) return renderPieces(binary.pieces)
  // The cut fell anywhere, so a partial first line of text goes, as in
  // suiteStream. A binary span at the start already holds whatever the cut
  // left of the bytes it stands for, so its note stays.
  const [first, ...rest] = binary.pieces
  if (first?.kind !== 'text') return `[the start was dropped: only the last 1 MiB is kept]\n${renderPieces(binary.pieces)}`
  const lineEnd = /\r\n|\n|\r/.exec(first.text)
  const kept: StreamPiece[] = lineEnd === null ? rest : [{ kind: 'text', text: first.text.slice(lineEnd.index + lineEnd[0].length) }, ...rest]
  return `[the start was dropped: only the last 1 MiB is kept]\n${renderPieces(kept)}`
}

/**
 * A captured stream that is not text (#470), cut into its text and binary
 * spans (#524), or nothing when it is text and is saved as it came. The test
 * is the evidence sweep's own, held to the bytes the command wrote, so a
 * stream this passes is one the sweep can read. `whole` is a stream that is
 * all or mostly binary, which is replaced whole by one note.
 */
function binaryStream(text: string, captured: Buffer | undefined): { bytes: number; whole: boolean; pieces: StreamPiece[] } | undefined {
  const bytes = captured ?? Buffer.from(text, 'utf8')
  if (decodeText(bytes) !== undefined) return undefined
  const pieces = splitBinary(bytes)
  return { bytes: bytes.length, whole: mostlyBinary(pieces, bytes.length), pieces }
}

/**
 * What is saved in place of a captured stream that is all or mostly binary
 * (#470): a one-line note naming the check, the byte count and that the
 * output was binary. Only the saved file changes: the check's outcome was
 * settled from what the command did, before this.
 */
function binaryNote(bytes: number, who: string, stream: 'stdout' | 'stderr', kept?: 'first' | 'last'): string {
  const part = kept === undefined ? '' : ` (the ${kept} 1 MiB of what it wrote)`
  return `[binary output: ${who} wrote ${bytes} bytes${part} to ${stream} that are not text (a NUL byte or invalid UTF-8), so this note stands in their place: evidence holds only text and images, and the check's outcome does not rest on this file]\n`
}
