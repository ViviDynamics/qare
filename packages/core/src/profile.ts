import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { requireExecute, validFixtureName } from './target-login.js'
import { imageRef } from './vm-images.js'
import { A11Y_IMPACTS, A11Y_STANDARDS, type A11yAccepted, type A11yImpact, type ProfileA11y } from './a11y.js'
import { parseDurationMs, shellCharacter } from './duration.js'
import { hostName } from './cell-wire.js'
import { CLIENT_HEADERS as CLIENT_WRITTEN_HEADERS, HEADER_NAME, isSecretHeader, parseHttpPath } from './http-check.js'
import { validRange, type SmsRange } from './sms-source.js'
import { MAIL_SOURCE_KINDS, type DeclaredMailSource, type MailSourceKind } from './mail-source.js'
import { channelToolName, nareNameProblem, nareToolName } from './mcp.js'
import { namesSecret, RedactionError, redactionRules, validateMaskSelectors, type ProfileRedaction } from './redact.js'

/**
 * The second factor a profile seeds (#64). The secret is a test-only value the
 * seed step plants in the QA database, so the app's real two-factor path is
 * exercised rather than disabled.
 */
export interface ProfileLoginTotp {
  secret: string
  digits: number
  period: number
  algorithm: 'SHA1' | 'SHA256' | 'SHA512'
}

export interface ProfileLogin {
  fixture: string
  role: string
  totp?: ProfileLoginTotp
  /** A seeded recovery code, for apps that accept one instead of the rotating code (#64). */
  backupCode?: { value: string }
  /**
   * The role's account as the fixture names it (#488): what it signs in with,
   * and its password. Read by `loadProfile` from the fixture file, never from
   * config.yml; absent when the fixture is not there, does not parse, or has
   * no entry for the role. The password is a QA-only value the seed plants:
   * qare types it (exploration's own sign-in, a flow's `password` action)
   * and sweeps it from everything a model reads or a run publishes.
   */
  account?: ProfileLoginAccount
}

export interface ProfileLoginAccount {
  /** What the sign-in form takes beside the password: the entry's email, else its username, else its login. */
  identifier?: string
  password?: string
  /**
   * The role's API credential (#492), the entry's `api_token`: what an http
   * check that asks for the login credential carries. A QA-only value the
   * seed plants, swept like the password.
   */
  apiToken?: string
  /** The header the token travels in, as itself (`api_header`); absent, it is a bearer token in `authorization`. */
  apiHeader?: string
  /** A token whose `api_header` no request can carry (#492): still swept, never sent. */
  unusableApiToken?: string
}

/**
 * Every value the profile seeds for its sign-in that must never be published
 * or reach a model (#64, #488): the second factor's secret, its backup code,
 * and the login role's password. Swept wherever evidence is written and
 * wherever text crosses to a model.
 */
export function loginSecrets(login: ProfileLogin | undefined): string[] {
  return [login?.totp?.secret, login?.backupCode?.value, login?.account?.password, login?.account?.apiToken ?? login?.account?.unusableApiToken].filter(
    (value): value is string => typeof value === 'string' && value !== '',
  )
}

/** A boot from the repository's own compose file: the service that is the app. */
export interface ComposeBoot {
  /** Runtime only. The resolver supplies immutable references, never profile input. */
  companions?: Record<string, string>
  compose: string
  service: string
  build?: { timeout: string }
  /**
   * The image the service runs in place of its build (#381): set by the run
   * on the base side, from `base.image` once the image is shown to be the
   * base commit's. The loader never reads it from a profile.
   */
  prebuilt?: string
}

/**
 * A boot from a start command (#379): the command runs, from a copy of the
 * checkout, in the named image, and the app listens on `port` inside it. The
 * run turns it into a one-service compose project of its own, so it is
 * isolated, published, seeded, reaped and torn down as a compose boot is.
 */
export interface CommandBoot {
  command: string
  image: string
  port: number
  build?: { timeout: string }
  /** As a compose boot's (#381): the image run in place of the build, set by the run on the base side. */
  prebuilt?: string
}

export type ProfileBoot = ComposeBoot | CommandBoot

/** Whether a boot is the command form (#379). */
export function isCommandBoot(boot: ProfileBoot): boot is CommandBoot {
  return 'command' in boot
}

export interface ProfileApp {
  /**
   * `build.timeout` bounds the image build that runs before the boot (#241),
   * a duration like the health timeout; fifteen minutes when the profile
   * names none.
   */
  boot: ProfileBoot
  health: { http: string; timeout: string }
  /**
   * What plants the QA data (#240): run once the app is healthy, before any
   * check. `timeout` bounds it, a duration like the health timeout; five
   * minutes when the profile names none.
   */
  seed: { command: string; timeout?: string }
  /**
   * The password sign-in the seed plants (#422). Absent for an app with no
   * password login, one that signs in only through OIDC, and then no
   * fixtures directory is required: flows run signed out.
   */
  login?: ProfileLogin
}

export type TargetMarkerSource = { path: string } & ({ field: string } | { header: string })

/**
 * A deployed app qare did not boot (#122): staging, a preview, a public site.
 * The health check proves it is up; `hosts` are the other hosts a check may
 * reach, besides the target's own.
 */
export interface FixtureReference {
  ref: string
}

/** Public descriptions and names only. Execute reads the disposable values (#607). */
export interface TargetLogin {
  role: string
  identifier?: string
  password?: FixtureReference
  totp?: FixtureReference & Omit<ProfileLoginTotp, 'secret'>
  backupCode?: FixtureReference
  apiToken?: FixtureReference
  apiHeader?: string
}

export interface ProfileTarget {
  login?: TargetLogin
  name?: string
  url: string
  health: { http: string; timeout: string }
  hosts: string[]
  revision?: TargetMarkerSource
  dataset?: TargetMarkerSource
}

/** Reviewed alternatives, retained until the caller supplies a name. */
export type ProfileTargets = Pick<ProfileTarget, 'health' | 'hosts' | 'revision' | 'dataset' | 'login'> & (
  | { pool: { name: string; url: string; hosts: string[] }[] }
  | { urlTemplate: string; namePattern: string }
)

/**
 * The client drivers a profile may name (#72). The browser is the default and
 * is not named; a driver a host maps onto its own tools is an MCP mapping.
 */
export const CLIENT_DRIVERS = ['electron'] as const

export type ClientDriver = (typeof CLIENT_DRIVERS)[number]

/**
 * The artefact kinds each client driver installs (#75). A desktop build is an
 * archive or an unpacked directory; a device driver (#73, #74) adds the
 * package its platform installs when it lands.
 */
export const CLIENT_ARTEFACT_KINDS: Record<ClientDriver, readonly string[]> = {
  electron: ['archive', 'directory'],
}

/**
 * The build of one side of a comparison (#75): where it is, in the
 * repository the run checks, and the command that produces it there when it
 * is not there yet. A side whose artefact already exists is never rebuilt.
 */
export interface ProfileArtefactSide {
  path: string
  build?: string
}

/**
 * The artefact a run installs and launches (#75): what kind it is, the
 * executable inside it once installed, and the build of each side. `base`
 * names a build of the base revision, which gives the run its second side.
 */
export interface ProfileClientArtefact {
  kind: string
  executable: string
  head: ProfileArtefactSide
  base?: ProfileArtefactSide
  /** The bound on each provisioning command (a build, an install), as a duration; ten minutes by default. */
  timeout?: string
}

/**
 * A build qare launches rather than a server it boots or a URL it reaches
 * (#72): a desktop application, driven through its own windows. The build is
 * named one way. `executable` is a binary already in the checkout, launched
 * in place, one side only. `artefact` is a build the run provisions (#75):
 * obtained, installed, proven up and removed again, for one side or both.
 */
export type ProfileClient = ProfileClientCommon & ProfileClientBuild

/** What every client profile says, however it names its build. */
export interface ProfileClientCommon {
  driver: ClientDriver
  /** The health check the harness runs on the build (#75): how long its first window may take. */
  health?: { timeout: string }
  args: string[]
  /**
   * The hosts the build may reach (#223), read the way `target.hosts` is: a
   * name, or `*.` and a name for one label below it. The build runs with no
   * network of its own, and these are all the gate connects it to. Absent
   * means none.
   */
  hosts?: string[]
  /**
   * `uncontained` runs the build with whatever network its step has, and
   * the evidence says so (#223). Absent means contained, which is the
   * default and never has to be written.
   */
  egress?: 'uncontained'
}

/** Exactly one way of naming the build: the type holds what the loader enforces. */
export type ProfileClientBuild = { executable: string; artefact?: undefined } | { artefact: ProfileClientArtefact; executable?: undefined }

/**
 * The executable as the profile names it: the binary in the checkout (#72),
 * or the one inside the artefact the run installs (#75).
 */
export function clientExecutableName(client: ProfileClient): string {
  return client.executable ?? client.artefact.executable
}

/**
 * A host a client build may reach, as a profile writes it (#223): a DNS name,
 * optionally `*.` before it. Never a URL, a port, or anything that could be
 * read as an option by the gate the list is handed to.
 */
const CLIENT_HOST = /^(\*\.)?[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*$/i

/** The operating systems a profile may require of the host a run lands on (#76). */
export const HOST_OPERATING_SYSTEMS = ['linux', 'macos', 'windows'] as const

export type HostOperatingSystem = (typeof HOST_OPERATING_SYSTEMS)[number]

/**
 * The kinds of attached device a profile may require (#76): the ones a run
 * can detect. A kind is added with the driver that can use it (#74 for iOS).
 */
export const DEVICE_KINDS = ['android'] as const

export type DeviceKind = (typeof DEVICE_KINDS)[number]

/**
 * What a profile requires of the host a run lands on (#76): some clients can
 * only run in certain places, and a run must know that before it starts. A
 * run on a host that does not meet it is refused before anything is
 * provisioned, naming what is missing.
 */
export interface ProfileRequires {
  os?: HostOperatingSystem
  /** Hardware virtualisation, which an emulator needs. */
  virtualisation?: true
  /** Attached devices, by kind: at least one of each. */
  devices?: DeviceKind[]
}

export interface ProfileStub {
  service: string
  hosts: string[]
  provided_by: { compose_service: string }
  /**
   * The ports the stub's service answers on, when a contained command dials
   * it on a port other than the gate's own two (#224). Absent for a stub a
   * command reaches as http or https alone, which the cell carries anyway.
   */
  ports?: number[]
  /**
   * True when the run's browser reaches the stub too (#454), by each of its
   * hosts, on each of its ports (80 when it names none), through the
   * contained stack's relay: an identity provider the app sends the browser
   * to, for one. Absent for a stub only the stack dials.
   */
  browser?: true
}

export interface ProfileVisual {
  widths: number[]
  themes: string[]
}

export type ProfileSuiteKind = 'command' | 'flow' | 'visual'

export interface ProfileSuite {
  name: string
  command: string
  kind: ProfileSuiteKind
  /** Save the whole stdout object under this basename, redacted as JSON (#599). */
  stdoutJson?: string
  /**
   * True when the suite's command mutates shared state of the app (#48), so
   * a criterion the ledger verifies by this suite runs against an app
   * instance of its own instead of the run's shared one.
   */
  isolated?: boolean
  /**
   * The placeholder of `command` that takes a test name or path (#376), so a
   * plan's suite check can run one test instead of the whole suite. The value
   * is the plan's, held to a fixed character set before it is substituted.
   */
  filter?: string
  /** The machine-readable report the suite prints on stdout (#376), read to count what the filter selected. */
  report?: ReportFormat
}

export interface ProfileCommand {
  run: string
  about: string
  /**
   * The placeholder of `run` whose filled token is the test filter (#157):
   * the runner reads the check's machine-readable report and counts the tests
   * the filter selected, so a filter that selects nothing or everything stays
   * unverified instead of proving the wrong thing.
   */
  filter?: string
  /** The machine-readable report the command prints on stdout (#157). */
  report?: ReportFormat
  /**
   * Whether the command runs contained (#224): in a cell with no network but
   * the declared hosts through the gate, and the repository as a read-only
   * copy. The default is contained; `uncontained` is the explicit opt-out,
   * and the check's evidence then says the command ran uncontained.
   */
  egress?: 'contained' | 'uncontained'
  /**
   * Paths inside the repository a contained command may write (#224), each a
   * writable directory over the read-only copy. A write anywhere else fails
   * against the copy. A command that runs uncontained is held to no list.
   */
  scratch?: string[]
  /**
   * The exit code by which the command says it ran nothing (#529): no test
   * to run, nothing collected, nothing to run it with. A check that fills
   * this command in its declared form and exits with it is unverified, with
   * a reason that starts "the check ran nothing", never failed or proven.
   * Every other non-zero exit still fails. 77 is the automake, meson and
   * CTest convention for a skipped test; pytest exits 5 when it collects none.
   */
  notRunExit?: number
}

/**
 * The exit codes a command may name as running nothing (#529): never 0 (a
 * pass), 1 or 2 (a generic failure and a usage error, which any program
 * exits with), and never 126 or above (cannot execute, not found, a signal).
 */
export const NOT_RUN_EXIT_MIN = 3
export const NOT_RUN_EXIT_MAX = 125

/** The report formats a command check's selection can be read from (#157). */
export const REPORT_FORMATS = ['vitest-json', 'junit-xml', 'node-tap'] as const

export type ReportFormat = (typeof REPORT_FORMATS)[number]

/**
 * The pipeline steps a registered host tool server may run in (#93). The plan
 * step looks through its tools at the running app; the execute step runs pull
 * request code, so a server that needs a credential is never placed there.
 */
export type McpStep = 'plan' | 'execute'

export interface ProfileMcpServer {
  /** The name the server's tools are reached under, and the evidence records. */
  name: string
  /** How to start the server: a command split on whitespace, spawned with no shell. */
  command?: string
  /** How to reach the server: an http or https URL speaking MCP. */
  url?: string
  /** Which of the server's tools the session may call. */
  tools: string[]
  /** The steps the server may run in. */
  steps: McpStep[]
  /** The credential the server needs, by name; never a value (#93). */
  credential?: string
  /**
   * The flow intents this server's tools drive (#94). The mapping is the
   * driver's capability declaration, so a plan is rejected at plan time for
   * an action the mapping does not bind; one server at most may carry it.
   */
  driver?: Record<string, ProfileMcpToolMap>
}

/**
 * The flow intents a driver mapping may name, and the action fields each
 * intent carries (#94): the mapping binds a tool argument to every slot, so
 * the harness knows what to hand the tool when the step runs.
 */
export const MCP_DRIVER_INTENTS: Record<string, { slots: readonly string[] }> = {
  open: { slots: ['url'] },
  type: { slots: ['element', 'value'] },
  click: { slots: ['element'] },
  choose: { slots: ['element', 'value'] },
  waitFor: { slots: ['element'] },
  assertText: { slots: ['text'] },
  assertElement: { slots: ['element'] },
  capture: { slots: [] },
  snapshot: { slots: [] },
}

export interface ProfileMcpToolMap {
  /** The tool the intent's action drives. */
  tool: string
  /** Tool argument names bound to the slots the intent carries. */
  args?: Record<string, string>
}

export interface ProfileCompanion {
  service: string
  repository: string
  revision: string
  image: string
}

export const COMPANION_SERVICE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/

export function parseCompanions(input: unknown, primary?: string): ProfileCompanion[] {
  if (!Array.isArray(input) || input.length === 0) fail('companions', 'expected a nonempty list of Compose services')
  const seen = new Set<string>()
  return input.map((item: unknown, i) => {
    const at = `companions[${i}]`
    if (!isRecord(item) || Object.keys(item).some((k) => !['service', 'repository', 'revision', 'image'].includes(k)))
      fail(at, 'declare service, repository, revision and image')
    const { service, repository, revision, image } = item
    if (typeof service !== 'string' || !COMPANION_SERVICE.test(service) || service === primary || seen.has(service))
      fail(at, 'name a unique Compose service other than the app')
    seen.add(service)
    if (typeof repository !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/.test(repository) || repository.endsWith('/.') || repository.endsWith('/..'))
      fail(at, 'repository must be a GitHub owner/name')
    if (typeof revision !== 'string' || !/^[\w][\w./-]{0,254}$/.test(revision) || revision.includes('..') || revision.includes('//') || revision.endsWith('/'))
      fail(at, 'revision must be a branch, tag or full commit')
    if (typeof image !== 'string' || !/:[\w.-]*\{revision\}[\w.-]*$/.test(image) || image.trim() !== image || !imageRef(image.replace('{revision}', 'a'.repeat(40))))
      fail(at, 'image must contain one {revision} in its tag')
    return { service, repository, revision, image }
  })
}

export interface QaProfile {
  companions?: ProfileCompanion[]
  /** The boot recipe; absent when the profile names a target instead. */
  app?: ProfileApp
  /** A running app to check in place of booting one (#122); exclusive with app. */
  target?: ProfileTarget
  targets?: ProfileTargets
  /** A build the run launches and drives through a client driver (#72); exclusive with app and target. */
  client?: ProfileClient
  stubs: ProfileStub[]
  visual: ProfileVisual
  suites: ProfileSuite[]
  /**
   * The image flavour the profile's checks need (#88): the published image
   * the pipeline's execute step runs them in. Absent means the base image is
   * enough, which a profile of command and mail checks is.
   */
  flavour?: ImageFlavour
  /** Where the harness reads the mail a check waits for (#67). */
  mail?: ProfileMail
  sms?: { range: SmsRange; source: { kind: 'catcher'; url: string } }
  /** The host's MCP servers the planner may look through (#93). */
  mcp?: ProfileMcpServer[]
  /**
   * Whether the planner explores the running app (#377): `base` boots the
   * base revision's app in the plan job and serves it to the planner over the
   * exploration channel (#87); `target`, on a target profile (#464), serves
   * the running target the same way, booting nothing. Absent, the plan reads
   * the diff and QA.md as before. `explore: off` in the file says the same as
   * leaving it out.
   */
  explore?: ProfileExplore
  /** Fixture data that must not be published in evidence (#52). */
  redact?: ProfileRedaction
  commands?: Record<string, ProfileCommand>
  instructions?: string
  /**
   * The areas of the repository this profile covers (#55): the touched paths
   * that select it when `.qa/` holds several profiles. A single root profile
   * covers the whole repository and is selected without them.
   */
  paths?: string[]
  /**
   * What the base side of a run costs (#147). A run of a booted profile
   * executes the plan at the base revision too, so regressions are found
   * against it; this section bounds that: which criteria run there, and for
   * how long. Whatever it leaves out is reported as not compared.
   */
  base?: ProfileBase
  /**
   * What an accessibility audit holds a page to (#149): the rule set, the
   * impacts that fail, the violations accepted with a reason, and whether
   * every flow is audited. Absent, a planned `a11y` check takes the defaults
   * and no flow is audited without one.
   */
  a11y?: ProfileA11y
  /**
   * The advisory UX review (#150): whether it runs, and the house rules it
   * holds screens to. Absent, the review runs with no house rules.
   */
  ux?: ProfileUx
  /**
   * Who a finding on `main` reaches (#154): the fallback an issue mentions
   * when no change can be blamed, and the logins treated as bots. Absent, an
   * issue with nobody to blame mentions nobody and says so.
   */
  findings?: ProfileFindings
  /** What the profile requires of the host a run lands on (#76). Absent means nothing beyond what its shape implies. */
  requires?: ProfileRequires
  /**
   * The hosts a build's `RUN` steps or a suite fetch from (#314, ADR-0014):
   * a package index, a font CDN. Read only by the VM boundary, whose allow
   * list they join beside the target's and the client's hosts. Absent when
   * the profile names none.
   */
  outbound?: ProfileOutbound
}

/**
 * The profile's `outbound` section (#314): host names, `*.` and a name for
 * one label under it, or IPv4 addresses, which a TLS connection reaches with
 * no server name (phase 5).
 */
export interface ProfileOutbound {
  hosts: string[]
}

/**
 * The profile's `findings` section (#154). Both values are published as
 * mentions or compared with logins, so each is a GitHub login, and the
 * fallback may be a team (`org/team`).
 */
export interface ProfileFindings {
  /**
   * The people (`octocat`) and teams (`acme/qa-leads`) mentioned when no
   * change can be blamed (#298), without the at sign, in the order written.
   * A profile may write one name or a list; one name loads as a list of one.
   */
  fallback?: string[]
  /** Logins whose pull requests are a bot's: an orchestrator that opens them with a person's token. */
  bots?: string[]
}

/**
 * The profile's `ux` section (#150). The review is advisory whatever this
 * says: nothing here can make a finding part of a verdict.
 */
export interface ProfileUx {
  /** `false` turns the review off for this profile's screens. */
  review?: boolean
  /** House rules, one sentence each: a design system, voice and tone, patterns to hold to. */
  rules?: string[]
}

export interface ProfileBase {
  /**
   * `ledger` (the default for a booted app since #381) runs only the
   * criteria the ledger at the base already carries, and under the default
   * also those whose check is decided against the base (visual, a11y, a
   * flow under a standing audit); `all` (a client's default) runs the whole
   * plan at the base; `none` runs nothing there, so the run has one side and
   * says so. Absent means the default.
   */
  criteria?: 'all' | 'ledger' | 'none'
  /** The base side's wall clock bound, as a duration like `10m`. */
  budget?: string
  /**
   * A prebuilt image the base side runs as the app's service in place of
   * building it (#381), as written: `{base}` stands for the full base
   * commit. The run uses it only when the image's
   * `org.opencontainers.image.revision` label is the base commit, and builds
   * the base as before otherwise.
   */
  image?: string
}

/** What `{base}` in `base.image` stands for: the full base commit (#381). */
export const BASE_IMAGE_COMMIT = '{base}'

function parseProfileBase(value: unknown): ProfileBase {
  if (!isRecord(value)) fail('base', 'base must be a YAML object with criteria, budget and image')
  for (const key of Object.keys(value))
    if (key !== 'criteria' && key !== 'budget' && key !== 'image') fail(`base.${key}`, `base takes criteria, budget and image, not ${JSON.stringify(key)}`)
  if (value.criteria !== undefined && value.criteria !== 'all' && value.criteria !== 'ledger' && value.criteria !== 'none')
    fail('base.criteria', `base.criteria must be "all", "ledger" or "none", not ${JSON.stringify(value.criteria)}`)
  let budget: string | undefined
  if (value.budget !== undefined) {
    budget = nonEmptyString(value.budget, 'base.budget', 'base budget')
    try {
      parseDurationMs(budget)
    } catch (error) {
      fail('base.budget', `base.budget ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  let image: string | undefined
  if (value.image !== undefined) {
    image = nonEmptyString(value.image, 'base.image', 'base image')
    if (/\s/.test(image)) fail('base.image', `base.image must be an image reference with no whitespace, got ${JSON.stringify(image)}`)
    const placeholders = (image.match(/\{[^}]*\}/g) ?? []).filter((found) => found !== BASE_IMAGE_COMMIT)
    if (placeholders.length > 0 || /[{}]/.test(image.replaceAll(BASE_IMAGE_COMMIT, '')))
      fail('base.image', `base.image takes ${BASE_IMAGE_COMMIT} for the base commit and no other placeholder, got ${JSON.stringify(image)}`)
  }
  return {
    ...(value.criteria === undefined ? {} : { criteria: value.criteria }),
    ...(budget === undefined ? {} : { budget }),
    ...(image === undefined ? {} : { image }),
  }
}

/**
 * The profile's criteria areas (#55): repo-relative paths, matched as
 * prefixes at a path-segment boundary, so `apps/admin` covers `apps/admin/src`
 * but never `apps/admin-ui`. `.` covers the whole repository. A path that
 * climbs out of the repository, or that no git diff path can carry, is a
 * profile mistake and fails the profile when it loads.
 */
function parseProfilePaths(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) fail(field, `${field} must be an array of repo-relative paths`)
  const paths = stringArray(value, field, 'area path')
  for (const [index, path] of paths.entries()) {
    const base = `${field}[${index}]`
    if (path.includes('\\'))
      fail(base, `area path ${JSON.stringify(path)} must use "/" as its separator; a git diff path never carries a backslash`)
    if (path.startsWith('/')) fail(base, `area path ${JSON.stringify(path)} must be repo-relative, not absolute`)
    if (path.endsWith('/')) fail(base, `area path ${JSON.stringify(path)} must not end in "/"`)
    if (path.split('/').includes('..'))
      fail(base, `area path ${JSON.stringify(path)} climbs out of the repository (".." is not allowed)`)
    if (path !== '.' && path.split('/').includes('.'))
      fail(base, `area path ${JSON.stringify(path)} carries a "." segment, which no git diff path can match (write the path without it)`)
    if (path !== '.' && path.split('/').some((segment) => segment === ''))
      fail(base, `area path ${JSON.stringify(path)} carries an empty path segment`)
    // Evidence is published: a control character in a path is one way to
    // write something a reader cannot name.
    if (/[\x00-\x1f\x7f]/.test(path)) fail(base, `area path ${JSON.stringify(path)} carries control characters`)
  }
  return paths
}

/**
 * Where a run reads the mail its checks wait for (#65). A profile names one
 * source: `inbox`, the listing contract of #67, or `source`, an adapter by
 * kind. `domain` is the domain the per-run address is minted on.
 */
export interface ProfileMail {
  inbox?: string
  source?: DeclaredMailSource
  domain?: string
}

/**
 * Whether the profile reads its mail from a catcher in the stack the run
 * boots (#494): a Mailpit source beside an app the run boots. Its mail reaches
 * no person and no other run, so a mail check may wait at a QA user's address.
 * A target's catcher, an inbox and `mail.inbox` are not the run's own.
 */
export function mailCatcherInStack(profile: QaProfile): boolean {
  return profile.app !== undefined && profile.mail?.source?.kind === 'mailpit'
}

const SUITE_KINDS: ProfileSuiteKind[] = ['command', 'flow', 'visual']

export class ProfileValidationError extends Error {
  readonly field: string

  constructor(field: string, message: string) {
    super(`${field}: ${message}`)
    this.name = 'ProfileValidationError'
    this.field = field
  }
}

/**
 * The profile, or a required part of it, is not there at all (#107).
 *
 * A subclass so every existing handler of ProfileValidationError still catches
 * it, and distinct so a caller can tell absence from a mistake: a repository
 * that has not onboarded is refused, while a malformed file somebody wrote is
 * still an error.
 */
export class ProfileMissingError extends ProfileValidationError {
  constructor(field: string, message: string) {
    super(field, message)
    this.name = 'ProfileMissingError'
  }
}

function fail(field: string, message: string): never {
  throw new ProfileValidationError(field, message)
}

/**
 * Whether a profile name is one a run cannot publish under (#55). Profile
 * names become evidence file names (`isolation-<name>.json`,
 * `values-<name>.json`) and profile directories, wherever the name came from:
 * a hand-written job, a plan that names its apps, or the directory discovery
 * prints for `qare profiles`. ":" is reserved for namespace prefixes, and
 * separators, ".." and control characters would carry the name out of the
 * evidence directory it is published into.
 */
export function isUnsafeProfileName(name: string): boolean {
  return name.includes(':') || /[/\\]|\.\./.test(name) || /[\x00-\x1f\x7f]/.test(name)
}

function missing(field: string, message: string): never {
  throw new ProfileMissingError(field, message)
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

async function requireFile(filePath: string, field: string, label: string): Promise<void> {
  const info = await stat(filePath).catch(() => undefined)
  if (!info) missing(field, `${label} is required but missing at ${filePath}`)
  if (!info.isFile()) fail(field, `${label} must be a file, but ${filePath} is not`)
}

/**
 * The directory a boot profile's fixtures and stubs live in: beside the
 * profile's own config.yml by default, or the ones the `.qa/` root keeps when
 * the profile is one of a repository's several and shares them (#55).
 */
async function requireBootResource(dir: string, sharedRoot: string | undefined, name: string, field: string, label: string): Promise<void> {
  if (await isDirectory(join(dir, name))) return
  if (sharedRoot !== undefined && (await isDirectory(join(sharedRoot, name)))) return
  missing(
    field,
    sharedRoot === undefined
      ? `${label} is required but missing at ${join(dir, name)}`
      : `${label} is required but missing: keep it at ${join(dir, name)}, or share the root's at ${join(sharedRoot, name)}`,
  )
}

async function isDirectory(dirPath: string): Promise<boolean> {
  return (await stat(dirPath).catch(() => undefined))?.isDirectory() ?? false
}

/**
 * Load the profile at `dir`. A named profile of a monorepo passes
 * `shared.resources` — its `.qa/` root — so fixtures and stubs the named
 * profile does not keep of its own can come from the repository's shared
 * directories (#55).
 */
export async function loadProfile(dir: string, shared?: { resources?: string }): Promise<QaProfile> {
  await requireFile(join(dir, 'QA.md'), 'QA.md', 'the .qa/ profile instructions')
  const instructions = await readFile(join(dir, 'QA.md'), 'utf8')

  const configPath = join(dir, 'config.yml')
  let text: string
  try {
    text = await readFile(configPath, 'utf8')
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // Absent is refusal; unreadable for any other reason is a real error.
    const absent = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
    const Kind = absent ? ProfileMissingError : ProfileValidationError
    throw new Kind('config.yml', `config.yml is required in the .qa/ profile at ${dir} (${reason})`)
  }

  let input: unknown
  try {
    input = parseYaml(text)
  } catch (error) {
    throw new ProfileValidationError(
      'config.yml',
      `config.yml is not valid YAML (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  const profile = validateProfileConfig(input)
  // Only app.login reads a fixture file. A deployed target carries names
  // until execute resolves its QA role (#607). Every stub is a compose
  // service (#416), so no stubs directory is needed.
  const login = profile.app?.login
  if (login !== undefined) {
    await requireBootResource(dir, shared?.resources, 'fixtures', 'fixtures', 'the .qa/ fixtures directory app.login names')
    const account = await readLoginAccount(login, [dir, ...(shared?.resources === undefined ? [] : [shared.resources])])
    if (account !== undefined && profile.app !== undefined) profile.app = { ...profile.app, login: { ...login, account } }
  }
  return { instructions, ...profile }
}

/**
 * The login role's account from its fixture (#488). The fixture is the
 * profile's own file, beside config.yml or in the shared `.qa/` root, and a
 * path that leaves both is never read. It is read leniently: a fixture that
 * is not there, does not parse, or has no entry for the role leaves the
 * profile as it loaded before, only with nothing to type or sweep.
 */
async function readLoginAccount(login: ProfileLogin, roots: string[]): Promise<ProfileLoginAccount | undefined> {
  for (const root of roots) {
    const path = resolve(root, login.fixture)
    const inside = relative(resolve(root), path)
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) continue
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch {
      continue
    }
    let parsed: unknown
    try {
      parsed = parseYaml(text)
    } catch {
      return undefined
    }
    return accountOf(parsed, login.role)
  }
  return undefined
}

function accountOf(fixture: unknown, role: string): ProfileLoginAccount | undefined {
  let entry: unknown
  if (isRecord(fixture) && Object.prototype.hasOwnProperty.call(fixture, role)) entry = fixture[role]
  else {
    const candidates = isRecord(fixture) ? Object.values(fixture).flatMap((value) => (Array.isArray(value) ? value : [value])) : Array.isArray(fixture) ? fixture : []
    entry = candidates.find((candidate) => isRecord(candidate) && candidate.role === role)
  }
  if (!isRecord(entry)) return undefined
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : typeof value === 'number' ? String(value) : undefined)
  const identifier = text(entry.email) ?? text(entry.username) ?? text(entry.login)
  const password = text(entry.password)
  // The role's API credential (#492), and the header it travels in: one a
  // request cannot carry (not a header name, or one the client writes)
  // makes the token unusable, though it is still swept.
  const apiToken = text(entry.api_token)
  const apiHeader = text(entry.api_header)
  const usable = apiHeader === undefined || (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(apiHeader) && !CLIENT_WRITTEN_HEADERS.has(apiHeader.toLowerCase()))
  if (identifier === undefined && password === undefined && apiToken === undefined) return undefined
  return {
    ...(identifier === undefined ? {} : { identifier }),
    ...(password === undefined ? {} : { password }),
    ...(apiToken === undefined ? {} : usable ? { apiToken, ...(apiHeader === undefined ? {} : { apiHeader }) } : { unusableApiToken: apiToken }),
  }
}

export function validateProfileConfig(config: unknown): QaProfile {
  if (!isRecord(config))
    fail('config.yml', 'config.yml must be a YAML object with app, stubs, visual and suites, or with target, or with client')
  if (config.sms !== undefined && (config.targets !== undefined || config.target !== undefined || config.client !== undefined))
    fail('sms', 'only a Compose app can provide an SMS catcher')
  if (config.companions !== undefined && (config.targets !== undefined || config.target !== undefined || config.client !== undefined))
    fail('companions', 'only a Compose profile can replace services')
  if (config.targets !== undefined) {
    if (config.target !== undefined || config.client !== undefined) fail('targets', 'choose just one of target, targets or client')
    return validateTargetConfig(config)
  }
  if (config.client !== undefined) return validateClientConfig(config)
  if (config.target !== undefined) return validateTargetConfig(config)
  const commands = config.commands === undefined ? undefined : parseCommands(config.commands)
  const app = parseApp(config.app)
  const companions = config.companions === undefined ? undefined
    : isCommandBoot(app.boot) ? fail('companions', 'a command boot has no companion services') : parseCompanions(config.companions, app.boot.service)
  const stubs = parseStubs(config.stubs)
  // A stub is provided by a compose service beside the app, and a command
  // boot runs the app alone (#379).
  if (isCommandBoot(app.boot) && stubs.length > 0)
    fail('stubs', 'a command boot runs the app as the one service of its project, so no compose service is there to provide a stub; boot from a compose file to stub what the app reaches')
  return {
    app,
    ...(companions === undefined ? {} : { companions }),
    ...(config.sms === undefined ? {} : { sms: parseSms(config.sms, isCommandBoot(app.boot)) }),
    stubs,
    visual: parseVisual(config.visual),
    suites: parseSuites(config.suites),
    ...(config.flavour === undefined ? {} : { flavour: parseFlavour(config.flavour) }),
    ...(config.mail === undefined ? {} : { mail: parseMail(config.mail) }),
    ...(config.mcp === undefined ? {} : { mcp: parseMcp(config.mcp) }),
    ...(config.redact === undefined ? {} : { redact: parseRedact(config.redact) }),
    ...(config.paths === undefined ? {} : { paths: parseProfilePaths(config.paths, 'paths') }),
    ...(commands === undefined ? {} : { commands }),
    ...(config.base === undefined ? {} : { base: parseProfileBase(config.base) }),
    ...(config.a11y === undefined ? {} : { a11y: parseA11y(config.a11y) }),
    ...(config.ux === undefined ? {} : { ux: parseUx(config.ux) }),
    ...(config.findings === undefined ? {} : { findings: parseFindings(config.findings) }),
    ...exploreOf(config.explore, config.flavour, 'base'),
    ...requiresOf(config.requires, undefined, commands),
    ...outboundOf(config.outbound, stubs),
  }
}

/**
 * A profile that points at a running app (#122). It boots nothing, so it has
 * no boot recipe and no stubs; hosts a check may reach are declared on the
 * target instead. visual and suites stay optional.
 */
function validateTargetConfig(config: Record<string, unknown>): QaProfile {
  if (config.app !== undefined)
    fail('target', 'a profile names either app (a stack qare boots) or target (an app already running), not both')
  // An empty list says the same as none, and is what a loaded target profile
  // carries, so a profile passed on inline validates again.
  if (config.stubs !== undefined && !(Array.isArray(config.stubs) && config.stubs.length === 0))
    fail('stubs', 'a target profile boots no stack, so it has no stubs; list the hosts its checks may reach in target.hosts')
  if (config.base !== undefined)
    fail('base', 'a target profile has one side only, so it has no base side to bound; remove the base section')
  const explore = exploreOf(config.explore, config.flavour, 'target')
  const commands = config.commands === undefined ? undefined : parseCommands(config.commands)
  return {
    ...(config.targets === undefined ? { target: parseTarget(config.target) } : { targets: parseTargets(config.targets) }),
    stubs: [],
    visual: config.visual === undefined ? { widths: [], themes: [] } : parseVisual(config.visual),
    suites: config.suites === undefined ? [] : parseSuites(config.suites),
    ...(config.flavour === undefined ? {} : { flavour: parseFlavour(config.flavour) }),
    ...(config.mail === undefined ? {} : { mail: parseMail(config.mail) }),
    ...(config.mcp === undefined ? {} : { mcp: parseMcp(config.mcp) }),
    ...(config.redact === undefined ? {} : { redact: parseRedact(config.redact) }),
    ...(config.paths === undefined ? {} : { paths: parseProfilePaths(config.paths, 'paths') }),
    ...(commands === undefined ? {} : { commands }),
    ...(config.a11y === undefined ? {} : { a11y: parseA11y(config.a11y) }),
    ...(config.ux === undefined ? {} : { ux: parseUx(config.ux) }),
    ...(config.findings === undefined ? {} : { findings: parseFindings(config.findings) }),
    ...explore,
    ...requiresOf(config.requires, undefined, commands),
    ...outboundOf(config.outbound, []),
  }
}

/**
 * The arguments a client driver sets for itself (#72): the endpoint it
 * attaches over and the user data directory each launch gets for its own. A
 * profile that passed either would be arguing with the driver.
 */
const DRIVER_OWNED_ARGS = ['--remote-debugging-port', '--remote-debugging-pipe', '--user-data-dir']

/**
 * A profile that names a build to launch (#72). Like a target profile it
 * boots nothing, so it has no boot recipe, no stubs and no base side. What
 * its driver cannot do is refused here, when the profile loads, rather than
 * found out by a check halfway through a run: the electron driver declares
 * no visual check and no a11y check, and a flow is driven by one driver.
 */
function validateClientConfig(config: Record<string, unknown>): QaProfile {
  if (config.app !== undefined || config.target !== undefined)
    fail('client', 'a profile names one of app (a stack qare boots), target (an app already running) or client (a build qare launches), not two')
  if (config.stubs !== undefined && !(Array.isArray(config.stubs) && config.stubs.length === 0))
    fail('stubs', 'a client profile boots no stack, so it has no stubs')
  const client = parseClient(config.client)
  if (isExploring(config.explore))
    fail('explore', 'a client profile launches a build with no browser page, so there is no app for the planner to explore; explore takes a profile with an app section (explore: base) or a target section (explore: target)')
  // A client profile has a second side exactly when it names a build of the
  // base (#75), and only then is there a base side to bound.
  if (config.base !== undefined && client.artefact?.base === undefined)
    fail('base', 'a client profile that names no base artefact has one side only, so it has no base side to bound; name a build of the base in client.artefact.base, or remove the base section')
  const base = config.base === undefined ? undefined : parseProfileBase(config.base)
  if (base?.criteria === 'ledger')
    fail('base.criteria', 'a client profile\'s base side is installed from an artefact, with no base checkout to read a ledger from; use "all" or "none"')
  if (base?.image !== undefined)
    fail('base.image', "a client profile's base side is installed from the artefact client.artefact.base names, so no image stands in for it")
  const visual = config.visual === undefined ? { widths: [], themes: [] } : parseVisual(config.visual)
  if (visual.widths.length > 0 || visual.themes.length > 0)
    fail('visual', `the ${client.driver} driver declares no visual check, so a client profile names no widths and no themes to capture at`)
  if (config.a11y !== undefined)
    fail('a11y', `the ${client.driver} driver declares no a11y check, so a client profile has no audit to configure; remove the a11y section`)
  const mcp = config.mcp === undefined ? undefined : parseMcp(config.mcp)
  if (mcp?.some((server) => server.driver !== undefined))
    fail('mcp', `a flow is driven by one driver: this profile names the ${client.driver} client, so no MCP server may carry a driver mapping`)
  const commands = config.commands === undefined ? undefined : parseCommands(config.commands)
  return {
    client,
    stubs: [],
    visual,
    suites: config.suites === undefined ? [] : parseSuites(config.suites),
    ...(config.flavour === undefined ? {} : { flavour: parseFlavour(config.flavour) }),
    ...(config.mail === undefined ? {} : { mail: parseMail(config.mail) }),
    ...(mcp === undefined ? {} : { mcp }),
    ...(config.redact === undefined ? {} : { redact: parseRedact(config.redact) }),
    ...(config.paths === undefined ? {} : { paths: parseProfilePaths(config.paths, 'paths') }),
    ...(commands === undefined ? {} : { commands }),
    ...(base === undefined ? {} : { base }),
    ...(config.ux === undefined ? {} : { ux: parseUx(config.ux) }),
    ...(config.findings === undefined ? {} : { findings: parseFindings(config.findings) }),
    ...requiresOf(config.requires, client, commands),
    ...outboundOf(config.outbound, []),
  }
}

/**
 * The profile's `outbound` section (#314): the hosts a build or a suite
 * fetches from, which the VM boundary's allow list holds the run to. Each
 * entry is matched exactly as written, so it is held to being a host name,
 * `*.` and a name for one label under it, or an IPv4 address: no scheme,
 * port, path or bare wildcard. A stub's own host is never one: the stack
 * answers it, and the real vendor is never reached.
 */
function outboundOf(value: unknown, stubs: ProfileStub[]): { outbound?: ProfileOutbound } {
  if (value === undefined) return {}
  if (!isRecord(value)) fail('outbound', 'outbound must be a YAML object with hosts')
  for (const key of Object.keys(value)) if (key !== 'hosts') fail(`outbound.${key}`, `outbound takes hosts, not ${JSON.stringify(key)}`)
  const written = value.hosts === undefined ? [] : stringArray(value.hosts, 'outbound.hosts', 'outbound hosts')
  const stubHosts = new Set(stubs.flatMap((stub) => stub.hosts))
  const hosts = written.map((entry, index) => {
    const wildcard = entry.startsWith('*.')
    const name = hostName(wildcard ? entry.slice(2) : entry)
    if (name === undefined)
      fail(`outbound.hosts[${index}]`, `${JSON.stringify(entry)} is not a host name: write the name alone, such as registry.npmjs.org or *.example.com`)
    const host = wildcard ? `*.${name}` : name
    if (stubHosts.has(host))
      fail(`outbound.hosts[${index}]`, `${host} is a stub's host: the stack answers it, so the real vendor is never on the allow list; remove it from outbound.hosts`)
    return host
  })
  return hosts.length === 0 ? {} : { outbound: { hosts: [...new Set(hosts)] } }
}

const REQUIRES_KEYS = ['os', 'virtualisation', 'devices']

/**
 * The profile's `requires` section (#76), as the key a loaded profile
 * carries: nothing when the section is absent or requires nothing. A profile
 * is a file a pull request can edit, so every value is held to the short
 * lists the run can check a host against. A contained client build is
 * launched in a cell, which is a Linux container (#223), so a section that
 * requires another operating system for one contradicts the profile itself.
 * So does a named command that runs contained (#224): its cell is a Linux
 * container too, whatever operating system the commands are written for.
 */
function requiresOf(value: unknown, client?: ProfileClient, commands?: Record<string, ProfileCommand>): { requires?: ProfileRequires } {
  if (value === undefined) return {}
  if (!isRecord(value)) fail('requires', 'requires must be a YAML object with os, virtualisation and devices')
  for (const key of Object.keys(value))
    if (!REQUIRES_KEYS.includes(key)) fail(`requires.${key}`, `requires takes os, virtualisation and devices, not ${JSON.stringify(key)}`)
  const containedCommands = commands !== undefined && Object.values(commands).some((command) => command.egress !== 'uncontained')
  const requires: ProfileRequires = {}
  if (value.os !== undefined) {
    if (typeof value.os !== 'string' || !(HOST_OPERATING_SYSTEMS as readonly string[]).includes(value.os))
      fail('requires.os', `requires.os must be one of ${HOST_OPERATING_SYSTEMS.join(', ')}, not ${JSON.stringify(value.os)}`)
    const os = value.os as HostOperatingSystem
    if (client !== undefined && client.egress !== 'uncontained' && os !== 'linux')
      fail(
        'requires.os',
        `a contained build is launched in a cell, which is a Linux container, so it cannot require ${os}: a build for ${os} says client.egress: uncontained`,
      )
    if (containedCommands && os !== 'linux')
      fail(
        'requires.os',
        `a contained command is launched in a cell, which is a Linux container, so it cannot require ${os}: a command for ${os} says egress: uncontained`,
      )
    requires.os = os
  }
  if (value.virtualisation !== undefined) {
    if (typeof value.virtualisation !== 'boolean') fail('requires.virtualisation', 'requires.virtualisation must be true or false')
    if (value.virtualisation) requires.virtualisation = true
  }
  if (value.devices !== undefined) {
    if (!Array.isArray(value.devices)) fail('requires.devices', `requires.devices must be an array of device kinds (${DEVICE_KINDS.join(', ')})`)
    const devices: DeviceKind[] = []
    for (const [index, kind] of value.devices.entries()) {
      const field = `requires.devices[${index}]`
      if (kind === 'ios') fail(field, 'an attached ios device is not something this qare can detect yet: the kind arrives with the iOS driver (#74)')
      if (typeof kind !== 'string' || !(DEVICE_KINDS as readonly string[]).includes(kind))
        fail(field, `${field} must be one of ${DEVICE_KINDS.join(', ')}, not ${JSON.stringify(kind)}`)
      if (devices.includes(kind as DeviceKind)) fail(field, `${field} names ${kind} twice: a kind is required once`)
      devices.push(kind as DeviceKind)
    }
    if (devices.length > 0) requires.devices = devices
  }
  return Object.keys(requires).length === 0 ? {} : { requires }
}

/**
 * A path the run can vouch for (#72, #75): relative, never climbing out of
 * what it is inside, and nameable in published evidence.
 */
function containedPath(value: unknown, field: string, label: string, inside: string, out: string): string {
  const path = nonEmptyString(value, field, label)
  if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\'))
    fail(field, `${label} ${JSON.stringify(path)} must be a path inside ${inside}, not an absolute one`)
  if (path.split(/[\\/]/).includes('..')) fail(field, `${label} ${JSON.stringify(path)} climbs out of ${out} (".." is not allowed)`)
  // Evidence is published, and the path is named in it.
  if (/[\x00-\x1f\x7f]/.test(path)) fail(field, `${label} carries control characters`)
  return path
}

const CLIENT_KEYS = ['driver', 'executable', 'artefact', 'health', 'args', 'hosts', 'egress']

/**
 * The build of one side (#75). The path is held to the rule the #72
 * executable has: the artefact is in the repository the run checks, so a
 * profile, which a pull request can edit, never points the run at a file
 * elsewhere on the host. The build command is spawned with no shell.
 */
function parseArtefactSide(value: unknown, field: string, side: string): ProfileArtefactSide {
  if (!isRecord(value)) fail(field, `${field} must be a YAML object with path, and build when the run may produce it`)
  for (const key of Object.keys(value)) if (key !== 'path' && key !== 'build') fail(`${field}.${key}`, `${field} takes path and build, not ${JSON.stringify(key)}`)
  const path = containedPath(value.path, `${field}.path`, `the ${side} artefact`, 'the repository the run checks', 'the repository')
  if (value.build === undefined) return { path }
  const build = nonEmptyString(value.build, `${field}.build`, `the ${side} build command`)
  const character = shellCharacter(build)
  if (character !== undefined)
    fail(
      `${field}.build`,
      `build ${JSON.stringify(build)} carries ${JSON.stringify(character)}, which a shell would interpret: the command is split on whitespace and spawned with no shell`,
    )
  return { path, build }
}

function durationField(value: unknown, field: string, label: string): string {
  const text = nonEmptyString(value, field, label)
  try {
    parseDurationMs(text)
  } catch (error) {
    fail(field, `${field} ${error instanceof Error ? error.message : String(error)}`)
  }
  return text
}

function parseClientArtefact(value: unknown, driver: ClientDriver): ProfileClientArtefact {
  if (!isRecord(value)) fail('client.artefact', 'client.artefact must be a YAML object with kind, executable, head, and base when there is a build of the base')
  for (const key of Object.keys(value))
    if (!['kind', 'executable', 'head', 'base', 'timeout'].includes(key))
      fail(`client.artefact.${key}`, `client.artefact takes kind, executable, head, base and timeout, not ${JSON.stringify(key)}`)
  const kinds = CLIENT_ARTEFACT_KINDS[driver]
  if (typeof value.kind !== 'string' || !kinds.includes(value.kind))
    fail(
      'client.artefact.kind',
      `the ${driver} driver installs ${kinds.map((kind) => (/^[aeiou]/.test(kind) ? `an ${kind}` : `a ${kind}`)).join(' or ')}, not ${JSON.stringify(value.kind)}`,
    )
  const executable = containedPath(value.executable, 'client.artefact.executable', 'the executable', 'the installed artefact', 'the installed artefact')
  if (value.head === undefined) fail('client.artefact.head', 'client.artefact.head names the build the run checks: a YAML object with path')
  const head = parseArtefactSide(value.head, 'client.artefact.head', 'head')
  const base = value.base === undefined ? undefined : parseArtefactSide(value.base, 'client.artefact.base', 'base')
  const timeout = value.timeout === undefined ? undefined : durationField(value.timeout, 'client.artefact.timeout', 'provisioning timeout')
  return { kind: value.kind, executable, head, ...(base === undefined ? {} : { base }), ...(timeout === undefined ? {} : { timeout }) }
}

function parseClientHealth(value: unknown): { timeout: string } {
  if (!isRecord(value)) fail('client.health', 'client.health must be a YAML object with timeout')
  for (const key of Object.keys(value)) if (key !== 'timeout') fail(`client.health.${key}`, `client.health takes timeout, not ${JSON.stringify(key)}`)
  return { timeout: durationField(value.timeout, 'client.health.timeout', 'health timeout') }
}

function parseClient(value: unknown): ProfileClient {
  if (!isRecord(value)) fail('client', 'client must be a YAML object with driver, and executable or artefact')
  for (const key of Object.keys(value))
    if (!CLIENT_KEYS.includes(key)) fail(`client.${key}`, `client takes ${CLIENT_KEYS.slice(0, -1).join(', ')} and ${CLIENT_KEYS.at(-1)}, not ${JSON.stringify(key)}`)
  if (typeof value.driver !== 'string' || !(CLIENT_DRIVERS as readonly string[]).includes(value.driver))
    fail('client.driver', `client.driver must be one of ${CLIENT_DRIVERS.join(', ')}, not ${JSON.stringify(value.driver)}`)
  const driver = value.driver as ClientDriver
  if (value.executable !== undefined && value.artefact !== undefined)
    fail('client', 'client names the build one way: executable (a build already in the checkout, launched in place) or artefact (a build the run installs), not both')
  // The build is the repository's own (#72): a path that leaves the
  // repository names some other binary on the host, and a profile is a file
  // a pull request can edit.
  const executable =
    value.artefact === undefined
      ? containedPath(value.executable, 'client.executable', 'client executable', 'the repository the run checks', 'the repository')
      : undefined
  const artefact = value.artefact === undefined ? undefined : parseClientArtefact(value.artefact, driver)
  const health = value.health === undefined ? undefined : parseClientHealth(value.health)
  if (value.args !== undefined && !Array.isArray(value.args)) fail('client.args', 'client.args must be an array of arguments, each a string')
  const args = value.args === undefined ? [] : stringArray(value.args, 'client.args', 'client argument')
  for (const [index, arg] of args.entries()) {
    const owned = DRIVER_OWNED_ARGS.find((name) => arg === name || arg.startsWith(`${name}=`))
    if (owned !== undefined)
      fail(`client.args[${index}]`, `${owned} is not the profile's to pass: the ${driver} driver sets it for every launch`)
  }
  // What the build may reach (#223). A profile is a file a pull request can
  // edit, and the list is handed to the gate, so an entry is held to being a
  // host name and nothing else.
  const hosts = value.hosts === undefined ? [] : stringArray(value.hosts, 'client.hosts', 'client hosts')
  for (const [index, host] of hosts.entries()) {
    if (!CLIENT_HOST.test(host) || host.length > 253)
      fail(`client.hosts[${index}]`, `${JSON.stringify(host)} is not a host name: write the name alone, such as api.example.com or *.example.com`)
  }
  if (value.egress !== undefined && value.egress !== 'contained' && value.egress !== 'uncontained')
    fail('client.egress', `client.egress must be contained or uncontained, not ${JSON.stringify(value.egress)}`)
  const uncontained = value.egress === 'uncontained'
  if (uncontained && hosts.length > 0)
    fail('client.hosts', 'an uncontained build is held to no list, so client.hosts beside client.egress: uncontained would promise what nothing keeps; remove one of them')
  const common = {
    ...(health === undefined ? {} : { health }),
    args,
    ...(hosts.length === 0 ? {} : { hosts }),
    ...(uncontained ? { egress: 'uncontained' as const } : {}),
  }
  if (artefact !== undefined) return { driver, artefact, ...common }
  // parseClient read an executable whenever it read no artefact.
  return { driver, executable: executable as string, ...common }
}

/**
 * What the planner explores: the base revision's booted app (#377), or the
 * running target a target profile names (#464).
 */
export type ProfileExplore = 'base' | 'target'

const EXPLORE_VALUES = ['base', 'target', 'off']

function isExploring(value: unknown): boolean {
  return value !== undefined && value !== 'off'
}

/**
 * The profile's `explore` key (#377). A booted profile says `base`: the head
 * is pull request code, which must not run beside the model key, so exploring
 * it would need the sandbox split #87 describes and is not offered. A target
 * profile says `target` (#464): the app is already running, nothing is booted,
 * and the browser stays on the target's own hosts. Each is refused on the
 * other kind, naming the one it takes. The browser is in the web image, so a
 * profile that explores names it.
 */
function exploreOf(value: unknown, flavour: unknown, kind: ProfileExplore): { explore?: ProfileExplore } {
  if (value === undefined) return {}
  if (typeof value !== 'string' || !EXPLORE_VALUES.includes(value))
    fail('explore', `explore must be one of ${EXPLORE_VALUES.join(', ')}, not ${JSON.stringify(value)}: the planner explores the base revision's app or a running target, never the head's`)
  if (value === 'off') return {}
  if (kind === 'target' && value !== 'target')
    fail('explore', 'a target profile boots no app, so there is no base app for the planner to explore: say explore: target to explore the running target')
  if (kind === 'base' && value !== 'base')
    fail('explore', "explore: target explores a running target, and this profile boots its own app: say explore: base to explore the base revision's app")
  if (flavour !== 'web')
    fail('explore', `explore: ${value} drives a browser through the ${kind === 'target' ? 'target' : 'base app'}, and only the web image carries one: add flavour: web to the profile`)
  return { explore: kind }
}

/**
 * The image flavours the published family ships (#88). A profile names the
 * flavour its checks need, and the run refuses an unknown one before anything
 * boots: the family is the pipeline's, and a name outside it can only be a
 * misspelling or a wish the family has not grown yet.
 */
export const IMAGE_FLAVOURS = ['core', 'web'] as const

export type ImageFlavour = (typeof IMAGE_FLAVOURS)[number]

function parseFlavour(value: unknown): ImageFlavour {
  if (typeof value !== 'string' || !(IMAGE_FLAVOURS as readonly string[]).includes(value))
    fail('flavour', `flavour must be one of ${IMAGE_FLAVOURS.join(', ')}, not ${JSON.stringify(value)}`)
  return value as ImageFlavour
}

function httpUrl(value: string, field: string, label: string): URL {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    fail(field, `${label} ${JSON.stringify(value)} is not a valid URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    fail(field, `${label} ${JSON.stringify(value)} must be an http or https URL`)
  return parsed
}

/**
 * A path on the target, below its URL: `/login` on a target served at
 * `https://org.example/app/` is `https://org.example/app/login`, not the
 * host's root. A path that climbs out of it (`/../admin`, encoded or not)
 * is undefined: it names no page on the target.
 */
export function pathOnTarget(targetUrl: string, path: string): string | undefined {
  const base = new URL(targetUrl)
  base.search = ''
  base.hash = ''
  if (!base.pathname.endsWith('/')) base.pathname = `${base.pathname}/`
  // "./" keeps a colon in the first segment (/Special:Search) from reading as a scheme.
  const resolved = new URL(`./${path.replace(/^\/+/, '')}`, base)
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname)) return undefined
  return resolved.href
}

const TARGET_SLOT = '{{target.name}}'
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

// A single class with an optional literal prefix, one quantifier and no
// grouping, alternation or backreferences. The name itself is also bounded.
function previewPattern(value: unknown): string {
  const pattern = nonEmptyString(value, 'targets.namePattern', 'preview name pattern')
  const match = /^\^[a-z0-9-]{0,62}\[(?:a-z|0-9|[a-z0-9]){1,36}-?\](?:\+|\{([1-9]\d?)(?:,([1-9]\d?))?\})\$$/.exec(pattern)
  if (!match || Number(match[1]) > 63 || Number(match[2]) > 63 || Number(match[1]) > Number(match[2]))
    fail('targets.namePattern', 'use an anchored DNS name pattern such as ^[a-z0-9-]{1,20}$ or ^pr-[0-9]+$')
  return pattern
}

function targetHosts(value: unknown, field: string): string[] {
  return stringArray(value, field, 'target hosts').map((host) => {
    const wildcard = host.startsWith('*.')
    const name = hostName(wildcard ? host.slice(2) : host)
    if (name === undefined) fail(field, `invalid target host ${JSON.stringify(host)}`)
    return wildcard ? `*.${name}` : name
  })
}

function markerSource(value: unknown, at: string): TargetMarkerSource {
  if (!isRecord(value) || Object.keys(value).some((key) => !['path', 'field', 'header'].includes(key)) ||
      (value.field === undefined) === (value.header === undefined))
    fail(at, 'provide a path and exactly one JSON field or response header')
  const path = parseHttpPath(value.path, `${at}.path`, fail)
  // URL parsing also recognizes encoded dot segments. A set can select
  // different base paths, so disallow traversal even at the origin root.
  if (path.split('?')[0]!.split('/').some((part) => part.replace(/%2e/gi, '.') === '..'))
    fail(`${at}.path`, 'the marker must stay below the target path')
  if (value.header !== undefined) {
    const header = nonEmptyString(value.header, `${at}.header`, 'header name')
    if (!HEADER_NAME.test(header) || isSecretHeader(header)) fail(`${at}.header`, 'use a public response header name')
    return { path, header }
  }
  const field = nonEmptyString(value.field, `${at}.field`, 'top-level JSON field name')
  if (namesSecret(field)) fail(`${at}.field`, 'use a public JSON field name')
  return { path, field }
}

function targetOptions(value: Record<string, unknown>, at: string) {
  return {
    ...(value.login === undefined ? {} : { login: parseTargetLogin(value.login, `${at}.login`) }),
    ...(value.revision === undefined ? {} : { revision: markerSource(value.revision, `${at}.revision`) }),
    ...(value.dataset === undefined ? {} : { dataset: markerSource(value.dataset, `${at}.dataset`) }),
  }
}

function parseTargets(value: unknown): ProfileTargets {
  if (!isRecord(value) || !isRecord(value.health)) fail('targets', 'provide a pool or a URL template and a shared health path')
  for (const key of Object.keys(value)) {
    if (!['health', 'hosts', 'pool', 'urlTemplate', 'namePattern', 'revision', 'dataset', 'login'].includes(key)) fail(`targets.${key}`, 'unknown target set field')
  }
  const common = targetOptions(value, 'targets')
  const http = nonEmptyString(value.health.http, 'targets.health.http', 'health path')
  if (!http.startsWith('/')) fail('targets.health.http', 'give a path on the selected target such as /up')
  const health = { http, timeout: nonEmptyString(value.health.timeout, 'targets.health.timeout', 'health timeout') }
  const hosts = value.hosts === undefined ? [] : targetHosts(value.hosts, 'targets.hosts')
  if (value.pool !== undefined) {
    if (!Array.isArray(value.pool) || !value.pool.length || value.urlTemplate !== undefined || value.namePattern !== undefined)
      fail('targets.pool', 'give a non-empty pool or a URL template with a name pattern')
    const seen = new Set<string>()
    const pool = value.pool.map((entry, i) => {
      const field = `targets.pool[${i}]`
      if (!isRecord(entry) || typeof entry.name !== 'string' || !DNS_LABEL.test(entry.name))
        fail(field, 'give each pool member a DNS label as its name')
      if (seen.has(entry.name)) fail(field, `duplicate target name ${entry.name}`)
      seen.add(entry.name)
      for (const key of Object.keys(entry)) {
        if (!['name', 'url', 'hosts'].includes(key)) fail(`${field}.${key}`, 'pool members take name, url and optional hosts')
      }
      const memberHosts = entry.hosts === undefined ? hosts : targetHosts(entry.hosts, `${field}.hosts`)
      const { url } = parseTarget({ url: entry.url, health })
      const parsed = new URL(url)
      if (parsed.username || parsed.password) fail(field, 'keep credentials out of target URLs')
      return { name: entry.name, url, hosts: memberHosts }
    })
    return { pool, health, hosts, ...common }
  }

  const urlTemplate = nonEmptyString(value.urlTemplate, 'targets.urlTemplate', 'preview URL template')
  // Keep the scheme, suffix, port and path entirely in the reviewed profile.
  if (!/^https?:\/\/[a-z0-9-]*\{\{target\.name\}\}[a-z0-9-]*\.[a-z0-9.-]+(?::\d+)?(?:\/[^{}\\\s]*)?$/.test(urlTemplate))
    fail('targets.urlTemplate', 'put one {{target.name}} in the first DNS label below a fixed suffix')
  const { url } = parseTarget({ url: urlTemplate.replace(TARGET_SLOT, 'a'), health, hosts })
  if (!new URL(url).hostname.split('.').every((label) => DNS_LABEL.test(label)))
    fail('targets.urlTemplate', 'give the preview a valid DNS name')
  return { urlTemplate, namePattern: previewPattern(value.namePattern), health, hosts, ...common }
}

export class TargetSelectionError extends ProfileValidationError {
  constructor(message: string) {
    super('targetName', message)
    this.name = 'TargetSelectionError'
  }
}

/** Resolve before planning or execution. The selected profile carries no other destinations. */
export function selectTarget(profile: QaProfile, name?: string): QaProfile {
  const { targets, ...rest } = profile
  if (!targets) {
    if (name !== undefined) throw new TargetSelectionError(`${JSON.stringify(name)} was supplied but this profile has no target set`)
    return profile
  }
  const choices = 'pool' in targets
    ? `pool [${targets.pool.map((entry) => entry.name).join(', ')}]`
    : `${targets.urlTemplate} with namePattern ${targets.namePattern}`
  if (name === undefined) throw new TargetSelectionError(`supply --target-name (workflow input target-name) for ${choices}`)
  const invalid = () => new TargetSelectionError(`${JSON.stringify(name)} is outside ${choices}`)
  let url: string
  let hosts = targets.hosts
  if ('pool' in targets) {
    const entry = targets.pool.find((entry) => entry.name === name)
    if (!entry) throw invalid()
    url = entry.url
    hosts = entry.hosts
  } else {
    if (!DNS_LABEL.test(name) || !new RegExp(targets.namePattern).test(name)) throw invalid()
    url = targets.urlTemplate.replace(TARGET_SLOT, name)
    const parsed = URL.parse(url)
    if (!parsed || !DNS_LABEL.test(parsed.hostname.split('.')[0]!)) throw invalid()
  }
  return { ...rest, target: { name, ...parseTarget({ url, health: targets.health, hosts, revision: targets.revision, dataset: targets.dataset, login: targets.login }) } }
}

function parseTarget(value: unknown): ProfileTarget {
  if (!isRecord(value)) fail('target', 'target must be a YAML object with url and health')
  const url = nonEmptyString(value.url, 'target.url', 'target URL')
  const base = httpUrl(url, 'target.url', 'target URL')
  if (value.login !== undefined && (base.username || base.password)) fail('target.url', 'keep credentials out of target URLs')
  if (!isRecord(value.health)) fail('target.health', 'target.health must be a YAML object with http and timeout')
  // The health check may be a path on the target, which is the usual case.
  const http = nonEmptyString(value.health.http, 'target.health.http', 'health URL')
  let healthUrl: string
  if (http.startsWith('/')) {
    const onTarget = pathOnTarget(base.href, http)
    if (onTarget === undefined) fail('target.health.http', `the health path ${JSON.stringify(http)} climbs out of the target ${url}`)
    healthUrl = onTarget
  } else {
    healthUrl = httpUrl(http, 'target.health.http', 'health URL').href
  }
  const timeout = nonEmptyString(value.health.timeout, 'target.health.timeout', 'health timeout')
  try {
    parseDurationMs(timeout)
  } catch (error) {
    fail('target.health.timeout', error instanceof Error ? error.message : String(error))
  }
  return {
    url,
    health: { http: healthUrl, timeout },
    ...targetOptions(value, 'target'),
    hosts: value.hosts === undefined ? [] : stringArray(value.hosts, 'target.hosts', 'target hosts'),
  }
}

/** The image build's bound (#241), held to being a duration when the profile is read. */
function bootBuild(value: unknown): { timeout: string } {
  if (!isRecord(value)) fail('app.boot.build', 'app.boot.build must be a YAML object with timeout')
  for (const key of Object.keys(value)) if (key !== 'timeout') fail(`app.boot.build.${key}`, `app.boot.build takes timeout, not ${JSON.stringify(key)}`)
  const timeout = nonEmptyString(value.timeout, 'app.boot.build.timeout', 'build timeout')
  try {
    parseDurationMs(timeout)
  } catch (error) {
    fail('app.boot.build.timeout', error instanceof Error ? error.message : String(error))
  }
  return { timeout }
}

/** The seed's bound (#240), held to being a duration when the profile is read, not when the seed is due. */
function seedTimeout(value: unknown): string {
  const timeout = nonEmptyString(value, 'app.seed.timeout', 'seed timeout')
  try {
    parseDurationMs(timeout)
  } catch (error) {
    fail('app.seed.timeout', error instanceof Error ? error.message : String(error))
  }
  return timeout
}

const COMPOSE_BOOT_KEYS = new Set(['compose', 'service', 'build'])
const COMMAND_BOOT_KEYS = new Set(['command', 'image', 'port', 'build'])

/**
 * The boot recipe: a compose file and its service, or a start command, an
 * image and a port (#379). The two forms do not mix, so a profile never
 * reads as one form while booting as the other.
 */
function parseBoot(value: Record<string, unknown>): ProfileBoot {
  const build = value.build === undefined ? {} : { build: bootBuild(value.build) }
  const command = value.command !== undefined || value.image !== undefined || value.port !== undefined
  if (command && (value.compose !== undefined || value.service !== undefined))
    fail('app.boot', 'app.boot takes either compose and service, or command, image and port, not both')
  const keys = command ? COMMAND_BOOT_KEYS : COMPOSE_BOOT_KEYS
  for (const key of Object.keys(value))
    if (!keys.has(key))
      fail(`app.boot.${key}`, `app.boot takes ${command ? 'command, image, port and build' : 'compose, service and build'}, not ${JSON.stringify(key)}`)
  if (!command)
    return {
      compose: nonEmptyString(value.compose, 'app.boot.compose', 'compose file'),
      service: nonEmptyString(value.service, 'app.boot.service', 'compose service'),
      ...build,
    }
  const image = nonEmptyString(value.image, 'app.boot.image', 'image')
  if (/\s/.test(image)) fail('app.boot.image', `app.boot.image must be an image reference with no whitespace, got ${JSON.stringify(image)}`)
  const port = value.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    fail('app.boot.port', `app.boot.port must be the port the app listens on inside the image, an integer from 1 to 65535, got ${JSON.stringify(port)}`)
  return { command: nonEmptyString(value.command, 'app.boot.command', 'start command'), image, port, ...build }
}

function parseApp(value: unknown): ProfileApp {
  if (!isRecord(value)) fail('app', 'app must be a YAML object with boot, health and seed, and login when the app has a password sign-in')
  if (!isRecord(value.boot)) fail('app.boot', 'app.boot must be a YAML object with compose and service, or with command, image and port')
  if (!isRecord(value.health)) fail('app.health', 'app.health must be a YAML object with http and timeout')
  if (!isRecord(value.seed)) fail('app.seed', 'app.seed must be a YAML object with command')
  if (value.login !== undefined && !isRecord(value.login)) fail('app.login', 'app.login must be a YAML object with fixture and role')
  return {
    boot: parseBoot(value.boot),
    health: {
      http: nonEmptyString(value.health.http, 'app.health.http', 'health URL'),
      timeout: nonEmptyString(value.health.timeout, 'app.health.timeout', 'health timeout'),
    },
    seed: {
      command: nonEmptyString(value.seed.command, 'app.seed.command', 'seed command'),
      ...(value.seed.timeout === undefined ? {} : { timeout: seedTimeout(value.seed.timeout) }),
    },
    ...(isRecord(value.login) ? { login: parseLogin(value.login) } : {}),
  }
}

const TOTP_DIGITS = [6, 7, 8]
const TOTP_ALGORITHM_VALUES = ['SHA1', 'SHA256', 'SHA512'] as const

function parseTargetLogin(value: unknown, at: string): TargetLogin {
  const fields = ['role', 'identifier', 'password', 'totp', 'backupCode', 'apiToken', 'apiHeader']
  if (!isRecord(value) || Object.keys(value).some(key => !fields.includes(key)))
    fail(at, 'give a QA role and named fixture references only')
  const login: TargetLogin = { role: nonEmptyString(value.role, `${at}.role`, 'login role') }
  if (value.identifier !== undefined) login.identifier = nonEmptyString(value.identifier, `${at}.identifier`, 'public QA identifier')
  for (const key of ['password', 'totp', 'backupCode', 'apiToken'] as const) {
    const spec = value[key]
    if (spec === undefined) continue
    const field = `${at}.${key}`
    const allowed = key === 'totp' ? ['ref', 'step', 'digits', 'period', 'algorithm'] : ['ref', 'step']
    if (!isRecord(spec) || Object.keys(spec).some(k => !allowed.includes(k)) || !validFixtureName(spec.ref))
      fail(field, 'reference a disposable QA fixture with { ref: QARE_FIXTURE_NAME }')
    requireExecute(spec.step, field, fail)
    if (key === 'totp') login.totp = { ref: spec.ref, ...factorSettings(spec, field) }
    else login[key] = { ref: spec.ref }
  }
  if (!login.password && !login.totp && !login.apiToken) fail(at, 'declare a password, second factor or API token reference')
  if (login.backupCode && !login.totp) fail(`${at}.backupCode`, 'a backup code needs a totp reference')
  if (value.apiHeader !== undefined) {
    const header = value.apiHeader
    if (!login.apiToken || typeof header !== 'string' || !HEADER_NAME.test(header) || CLIENT_WRITTEN_HEADERS.has(header.toLowerCase()))
      fail(`${at}.apiHeader`, 'give an API token and a header the client can set')
    login.apiHeader = header
  }
  return login
}

function parseLogin(value: Record<string, unknown>): ProfileLogin {
  const login: ProfileLogin = {
    fixture: nonEmptyString(value.fixture, 'app.login.fixture', 'login fixture path'),
    role: nonEmptyString(value.role, 'app.login.role', 'login role'),
    ...(value.totp === undefined ? {} : { totp: parseLoginTotp(value.totp) }),
    ...(value.backupCode === undefined ? {} : { backupCode: parseBackupCode(value.backupCode) }),
  }
  if (login.totp === undefined && login.backupCode !== undefined)
    fail('app.login.backupCode', 'a backup code is an alternative factor, so the profile must also declare login.totp')
  return login
}

function parseLoginTotp(value: unknown): ProfileLoginTotp {
  if (!isRecord(value)) fail('app.login.totp', 'app.login.totp must be a YAML object with secret, digits, period and algorithm')
  const secret = nonEmptyString(value.secret, 'app.login.totp.secret', 'totp secret')
  return { secret, ...factorSettings(value, 'app.login.totp') }
}

function factorSettings(value: Record<string, unknown>, at: string): Omit<ProfileLoginTotp, 'secret'> {
  const digits = value.digits === undefined ? 6 : value.digits
  if (typeof digits !== 'number' || !TOTP_DIGITS.includes(digits))
    fail(`${at}.digits`, `totp digits must be one of ${TOTP_DIGITS.join(', ')} (got ${JSON.stringify(digits)})`)
  const period = value.period === undefined ? 30 : value.period
  if (typeof period !== 'number' || !Number.isInteger(period) || period <= 0 || period > 3600)
    fail(`${at}.period`, 'totp period must be a whole number of seconds between 1 and 3600')
  const algorithm = value.algorithm === undefined ? 'SHA1' : value.algorithm
  if (!TOTP_ALGORITHM_VALUES.includes(algorithm as ProfileLoginTotp['algorithm']))
    fail(`${at}.algorithm`, `totp algorithm must be one of ${TOTP_ALGORITHM_VALUES.join(', ')} (got ${JSON.stringify(algorithm)})`)
  return { digits, period, algorithm: algorithm as ProfileLoginTotp['algorithm'] }
}

function parseBackupCode(value: unknown): { value: string } {
  if (!isRecord(value)) fail('app.login.backupCode', 'app.login.backupCode must be a YAML object with value')
  return { value: nonEmptyString(value.value, 'app.login.backupCode.value', 'backup code value') }
}

function parseStubs(value: unknown): ProfileStub[] {
  if (!Array.isArray(value)) fail('stubs', 'stubs must be an array of stub entries')
  return value.map((entry, index) => parseStub(entry, index))
}

function parseStub(value: unknown, index: number): ProfileStub {
  const base = `stubs[${index}]`
  if (!isRecord(value)) fail(base, 'stub must be a YAML object with service, hosts and provided_by')
  if (!isRecord(value.provided_by))
    fail(`${base}.provided_by`, 'stub provided_by must be a YAML object with compose_service')
  const hosts = stringArray(value.hosts, `${base}.hosts`, 'stub hosts').map((entry) => {
    const wildcard = entry.startsWith('*.')
    const name = hostName(wildcard ? entry.slice(2) : entry)
    if (name === undefined)
      fail(`${base}.hosts`, `${JSON.stringify(entry)} is not a host name: write the name alone, such as api.example.com or *.example.com`)
    return wildcard ? `*.${name}` : name
  })
  let ports: number[] | undefined
  if (value.ports !== undefined) {
    if (!Array.isArray(value.ports)) fail(`${base}.ports`, 'stub ports must be an array of port numbers')
    ports = value.ports.map((entry) => {
      if (typeof entry !== 'number' || !Number.isInteger(entry) || entry <= 0 || entry > 65_535)
        fail(`${base}.ports`, 'a stub port is a number in 1..65535')
      if (entry === 80 || entry === 443) fail(`${base}.ports`, 'a stub port may not be 80 or 443: those are the gate\'s own two, and the gate already answers the host by them')
      return entry
    })
    if (hosts.some((host) => host.startsWith('*.')))
      fail(`${base}.hosts`, 'a stub that names ports must name each host exactly, not as a wildcard')
  }
  if (value.browser !== undefined && typeof value.browser !== 'boolean') fail(`${base}.browser`, 'stub browser must be true or false')
  const service = nonEmptyString(value.service, `${base}.service`, 'service name')
  // A stub is a compose service of the stack (#416): one that names none is
  // refused by its name, since no stub is ever read from a file.
  if (typeof value.provided_by.compose_service !== 'string' || value.provided_by.compose_service.trim() === '')
    fail(`${base}.provided_by.compose_service`, `the stub ${service} must name the compose service that provides it in provided_by.compose_service`)
  return {
    service,
    hosts,
    ...(ports === undefined ? {} : { ports }),
    ...(value.browser === true ? { browser: true as const } : {}),
    provided_by: { compose_service: value.provided_by.compose_service },
  }
}

function parseVisual(value: unknown): ProfileVisual {
  if (!isRecord(value)) fail('visual', 'visual must be a YAML object with widths and themes')
  return {
    widths: numberArray(value.widths, 'visual.widths', 'widths'),
    themes: stringArray(value.themes, 'visual.themes', 'themes'),
  }
}

/**
 * The profile's `a11y` section (#149): which rule set the audits run, which
 * impacts fail a check, which known violations are accepted and why, and
 * whether every flow is audited. A field nobody knows is refused, because a
 * misspelt `standing` would otherwise quietly audit nothing.
 */
function parseA11y(value: unknown): ProfileA11y {
  if (!isRecord(value)) fail('a11y', 'a11y must be a YAML object with standard, fail, accept and standing')
  for (const key of Object.keys(value))
    if (!['standard', 'fail', 'accept', 'standing'].includes(key)) fail(`a11y.${key}`, `a11y takes standard, fail, accept and standing, not ${JSON.stringify(key)}`)
  if (value.standard !== undefined && (typeof value.standard !== 'string' || !Object.hasOwn(A11Y_STANDARDS, value.standard)))
    fail('a11y.standard', `a11y.standard must be one of ${Object.keys(A11Y_STANDARDS).join(', ')}, not ${JSON.stringify(value.standard)}`)
  let impacts: A11yImpact[] | undefined
  if (value.fail !== undefined) {
    if (!Array.isArray(value.fail) || value.fail.length === 0)
      fail('a11y.fail', `a11y.fail must be a non-empty array of impacts (${A11Y_IMPACTS.join(', ')}); leave it out to fail on serious and critical`)
    impacts = value.fail.map((impact: unknown, index) => {
      if (typeof impact !== 'string' || !(A11Y_IMPACTS as readonly string[]).includes(impact))
        fail(`a11y.fail[${index}]`, `impact ${JSON.stringify(impact)} must be one of ${A11Y_IMPACTS.join(', ')}`)
      return impact as A11yImpact
    })
  }
  if (value.standing !== undefined && typeof value.standing !== 'boolean') fail('a11y.standing', 'a11y.standing must be a boolean')
  let accept: A11yAccepted[] | undefined
  if (value.accept !== undefined) {
    if (!Array.isArray(value.accept)) fail('a11y.accept', 'a11y.accept must be an array of accepted violations, each with a rule and a reason')
    accept = value.accept.map((entry: unknown, index) => {
      const base = `a11y.accept[${index}]`
      if (!isRecord(entry)) fail(base, 'an accepted violation must be a YAML object with rule and reason')
      for (const key of Object.keys(entry))
        if (!['rule', 'page', 'element', 'reason'].includes(key)) fail(`${base}.${key}`, `an accepted violation takes rule, page, element and reason, not ${JSON.stringify(key)}`)
      const rule = nonEmptyString(entry.rule, `${base}.rule`, 'rule')
      const page = entry.page === undefined ? undefined : nonEmptyString(entry.page, `${base}.page`, 'page')
      const element = entry.element === undefined ? undefined : nonEmptyString(entry.element, `${base}.element`, 'element')
      // Accepted debt names why it is carried, or it is just a switch.
      const reason = nonEmptyString(entry.reason, `${base}.reason`, 'reason')
      return { rule, ...(page === undefined ? {} : { page }), ...(element === undefined ? {} : { element }), reason }
    })
  }
  return {
    ...(value.standard === undefined ? {} : { standard: value.standard as string }),
    ...(impacts === undefined ? {} : { fail: impacts }),
    ...(value.standing === undefined ? {} : { standing: value.standing as boolean }),
    ...(accept === undefined ? {} : { accept }),
  }
}

/** A GitHub login: letters, digits and single hyphens, at most 39 characters. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/
/** A team as a mention names it: the organisation, a slash, the team's slug. */
const GITHUB_TEAM = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * The profile's `findings` section (#154). What it names is written after an
 * at sign on a public issue, so each value is held to the shape of a login
 * (or, for the fallback, a team): nothing else can ride in as a mention.
 */
/** The most names a fallback may list: the most one issue mentions (`MAX_MENTIONS`), so none is ever dropped without a word. */
const MAX_FALLBACK = 10

/**
 * `findings.fallback` (#298): one name, as it was always written, or a list
 * of people and teams in any mix. Either way it loads as a list. Each entry
 * becomes a real mention on an issue, so each is held to the shape of a
 * login or a team before anything else reads it, and a list that could not
 * mean what it says (nobody, the same handle twice, more names than one
 * issue mentions) is refused by the entry rather than quietly trimmed.
 */
function parseFallback(value: unknown): string[] {
  const handle = (entry: unknown, field: string): string => {
    const named = typeof entry === 'string' ? entry.replace(/^@/, '') : ''
    if (!GITHUB_LOGIN.test(named) && !GITHUB_TEAM.test(named))
      fail(field, `${field} must be a GitHub login ("octocat") or a team ("org/team"), not ${JSON.stringify(entry)}`)
    return named
  }
  if (!Array.isArray(value)) {
    if (typeof value !== 'string')
      fail('findings.fallback', `findings.fallback must be a GitHub login ("octocat"), a team ("org/team"), or a list of them, not ${JSON.stringify(value)}`)
    return [handle(value, 'findings.fallback')]
  }
  if (value.length === 0)
    fail('findings.fallback', 'findings.fallback is a list that names nobody; name a person or a team, or leave findings.fallback out to mention nobody')
  if (value.length > MAX_FALLBACK)
    fail('findings.fallback', `findings.fallback names ${value.length} people and teams, and one issue mentions at most ${MAX_FALLBACK}; name a team in place of its members`)
  const names: string[] = []
  value.forEach((entry: unknown, index) => {
    const named = handle(entry, `findings.fallback[${index}]`)
    // GitHub reads a handle without regard to case, so the same one twice is one mention written twice.
    const first = names.findIndex((seen) => seen.toLowerCase() === named.toLowerCase())
    if (first !== -1)
      fail(`findings.fallback[${index}]`, `findings.fallback[${index}] (${JSON.stringify(entry)}) repeats findings.fallback[${first}]; name each person or team once`)
    names.push(named)
  })
  return names
}

function parseFindings(value: unknown): ProfileFindings {
  if (!isRecord(value)) fail('findings', 'findings must be a YAML object with fallback and bots')
  for (const key of Object.keys(value))
    if (!['fallback', 'bots'].includes(key)) fail(`findings.${key}`, `findings takes fallback and bots, not ${JSON.stringify(key)}`)
  const fallback = value.fallback === undefined ? undefined : parseFallback(value.fallback)
  let bots: string[] | undefined
  if (value.bots !== undefined) {
    if (!Array.isArray(value.bots)) fail('findings.bots', 'findings.bots must be an array of GitHub logins')
    bots = value.bots.map((entry: unknown, index) => {
      const login = typeof entry === 'string' ? entry.replace(/^@/, '') : ''
      // A bot's own login ends in [bot]; GitHub names those itself, and one may be listed here too.
      if (!GITHUB_LOGIN.test(login.replace(/\[bot\]$/, ''))) fail(`findings.bots[${index}]`, `findings.bots[${index}] must be a GitHub login, not ${JSON.stringify(entry)}`)
      return login
    })
  }
  return {
    ...(fallback === undefined ? {} : { fallback }),
    ...(bots === undefined ? {} : { bots }),
  }
}

/**
 * The profile's `ux` section (#150): whether the advisory review runs, and
 * the house rules it is given. A field nobody knows is refused, because a
 * misspelt `review` would otherwise quietly leave the review on.
 */
function parseUx(value: unknown): ProfileUx {
  if (!isRecord(value)) fail('ux', 'ux must be a YAML object with review and rules')
  for (const key of Object.keys(value))
    if (!['review', 'rules'].includes(key)) fail(`ux.${key}`, `ux takes review and rules, not ${JSON.stringify(key)}`)
  if (value.review !== undefined && typeof value.review !== 'boolean') fail('ux.review', 'ux.review must be a boolean')
  let rules: string[] | undefined
  if (value.rules !== undefined) {
    if (!Array.isArray(value.rules)) fail('ux.rules', 'ux.rules must be an array of house rules, one sentence each')
    rules = value.rules.map((rule: unknown, index) => nonEmptyString(rule, `ux.rules[${index}]`, 'house rule'))
  }
  return {
    ...(value.review === undefined ? {} : { review: value.review as boolean }),
    ...(rules === undefined ? {} : { rules }),
  }
}

function parseSuites(value: unknown): ProfileSuite[] {
  if (!Array.isArray(value)) fail('suites', 'suites must be an array of suite entries')
  return value.map((entry, index) => parseSuite(entry, index))
}

function parseSuite(value: unknown, index: number): ProfileSuite {
  const base = `suites[${index}]`
  if (!isRecord(value)) fail(base, 'suite must be a YAML object with name, command and kind')
  const kind = value.kind
  if (typeof kind !== 'string' || !SUITE_KINDS.includes(kind as ProfileSuiteKind))
    fail(`${base}.kind`, `unknown suite kind ${JSON.stringify(kind)} (expected "command", "flow" or "visual")`)
  if (value.isolated !== undefined && typeof value.isolated !== 'boolean')
    fail(`${base}.isolated`, 'isolated must be a boolean')
  const command = nonEmptyString(value.command, `${base}.command`, 'command')
  const { stdoutJson } = value
  if (stdoutJson !== undefined) {
    if (kind !== 'command' || value.filter !== undefined || value.report !== undefined)
      fail(`${base}.stdoutJson`, 'stdoutJson requires a command suite without a filter or report')
    if (typeof stdoutJson !== 'string' || !/^[a-z][a-z0-9_-]{0,62}\.json$/.test(stdoutJson) || stdoutJson === 'result.json')
      fail(`${base}.stdoutJson`, 'use a lowercase JSON filename such as receipt.json, without a path or the reserved name result.json')
  }
  return {
    ...(stdoutJson === undefined ? {} : { stdoutJson }),
    name: nonEmptyString(value.name, `${base}.name`, 'name'),
    command,
    kind: kind as ProfileSuiteKind,
    ...(value.isolated === undefined ? {} : { isolated: value.isolated as boolean }),
    ...suiteSelection(value, base, command),
  }
}

/**
 * A suite's test filter and the report that reads it (#376): the same pair a
 * declared command takes (#157), both or neither, because a filter whose
 * selection cannot be counted could select nothing and still exit 0.
 */
function suiteSelection(value: Record<string, unknown>, base: string, command: string): Pick<ProfileSuite, 'filter' | 'report'> {
  const filter = value.filter === undefined ? undefined : nonEmptyString(value.filter, `${base}.filter`, 'filter')
  const report = value.report === undefined ? undefined : nonEmptyString(value.report, `${base}.report`, 'report')
  if (filter === undefined && report === undefined) return {}
  if (filter === undefined)
    fail(base, `report ${JSON.stringify(report)} needs a filter to verify: name the placeholder of command that takes the test name or path`)
  if (report === undefined)
    fail(base, `filter ${JSON.stringify(filter)} needs a report to read: declare the machine-readable format the suite prints`)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(filter) || !command.includes(`{{${filter}}}`))
    fail(base, `filter ${JSON.stringify(filter)} must name a placeholder of command, which carries no {{${filter}}}`)
  if (!REPORT_FORMATS.includes(report as ReportFormat))
    fail(base, `report ${JSON.stringify(report)} must be one of the formats the runner reads: ${REPORT_FORMATS.join(', ')}`)
  return { filter, report: report as ReportFormat }
}

function parseSms(value: unknown, command: boolean): NonNullable<QaProfile['sms']> {
  if (command || !isRecord(value) || !isRecord(value.range) || !isRecord(value.source))
    fail('sms', 'a Compose app must declare a range and a catcher source')
  const { first, last } = value.range
  if (typeof first !== 'string' || typeof last !== 'string' || !validRange(first, last))
    fail('sms.range', 'use up to 10000 consecutive international test numbers of the same length')
  const { kind, url } = value.source
  if (kind !== 'catcher' || typeof url !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost):\{\{run\.app_port\}\}(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(url))
    fail('sms.source', 'use a catcher on the app loopback port, for example http://127.0.0.1:{{run.app_port}}/sms')
  return { range: { first, last }, source: { kind, url } }
}

function parseMail(value: unknown): ProfileMail {
  if (!isRecord(value)) fail('mail', 'mail must be a YAML object with inbox or source')
  if (value.inbox !== undefined && value.source !== undefined)
    fail('mail', 'mail names one place its messages are read from: inbox or source, not both')
  if (value.inbox === undefined && value.source === undefined)
    fail('mail', 'mail names where its messages are read from: inbox or source')
  const domain = value.domain === undefined ? {} : { domain: parseMailDomain(value.domain) }
  if (value.source === undefined) {
    const inbox = nonEmptyString(value.inbox, 'mail.inbox', 'mail inbox')
    httpUrl(inbox, 'mail.inbox', 'mail inbox')
    return { inbox, ...domain }
  }
  if (!isRecord(value.source)) fail('mail.source', 'mail.source must be a YAML object with kind and url')
  const kind = value.source.kind
  if (typeof kind !== 'string' || !(MAIL_SOURCE_KINDS as readonly string[]).includes(kind))
    fail('mail.source.kind', `unknown mail source kind ${JSON.stringify(kind)} (expected ${MAIL_SOURCE_KINDS.map((name) => JSON.stringify(name)).join(' or ')})`)
  const url = nonEmptyString(value.source.url, 'mail.source.url', 'mail source URL')
  // The URL may name run values ({{run.app_port}}), which the run substitutes
  // and validates; here each stands for a value that leaves a URL a URL.
  httpUrl(url.replace(/\{\{run\.[A-Za-z_][A-Za-z0-9_]*\}\}/g, '1'), 'mail.source.url', 'mail source URL')
  // The receiver whose authentication results a mail check may trust (#218).
  // A catcher in the stack receives mail without judging it and strips no
  // forged header, so it is never one: declaring it so would let the app
  // under test vouch for its own mail.
  let authserv: string | undefined
  if (value.source.authserv !== undefined) {
    if (kind === 'mailpit')
      fail('mail.source.authserv', 'a mailpit catcher judges no mail and removes no forged header, so its messages carry no authentication results that can be trusted; authserv is for a source that reads a receiving provider')
    if (typeof value.source.authserv !== 'string' || !MAIL_DOMAIN.test(value.source.authserv))
      fail('mail.source.authserv', `mail source authserv ${JSON.stringify(value.source.authserv)} must be a lower-case host name, such as mx.example.com: the id the receiving provider writes its Authentication-Results under`)
    authserv = value.source.authserv as string
  }
  return { source: { kind: kind as MailSourceKind, url, ...(authserv === undefined ? {} : { authserv }) }, ...domain }
}

const MAIL_DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/

function parseMailDomain(value: unknown): string {
  // The DNS limits too: 63 characters to a label, 253 to the name.
  if (typeof value !== 'string' || !MAIL_DOMAIN.test(value) || value.length > 253 || value.split('.').some((label) => label.length > 63))
    fail('mail.domain', `mail domain ${JSON.stringify(value)} must be a lower-case host name, such as qa-mail.example.com: it is what follows the @ of every address a run mints`)
  return value
}

function validatePlaceholders(run: string, base: string): void {
  const withoutTokens = run.replace(/\{\{[A-Za-z_][A-Za-z0-9_]*\}\}/g, '')
  if (!/[{}]/.test(withoutTokens)) return
  fail(
    base,
    `run ${JSON.stringify(run)} carries a malformed placeholder; a substitution site is a {{name}} token of letters, digits and underscores`,
  )
}

function parseCommands(value: unknown): Record<string, ProfileCommand> {
  if (!isRecord(value)) fail('commands', 'commands must be a YAML object of named commands')
  const commands = Object.create(null) as Record<string, ProfileCommand>
  for (const [name, entry] of Object.entries(value)) {
    const base = `commands.${name}`
    if (isUnsafeProfileName(name))
      fail(base, `command name ${JSON.stringify(name)} must not carry a separator, ".." or a control character`)
    if (!isRecord(entry)) fail(base, 'a declared command must be a YAML object with run and about')
    const run = nonEmptyString(entry.run, `${base}.run`, 'run')
    const character = shellCharacter(run)
    if (character !== undefined)
      fail(
        base,
        `run ${JSON.stringify(run)} carries ${JSON.stringify(character)}, which a shell would interpret: the command is split on whitespace and spawned with no shell`,
      )
    validatePlaceholders(run, base)
    for (const token of run.split(/\s+/)) {
      const placeholders = token.match(/\{\{[A-Za-z_][A-Za-z0-9_]*\}\}/g)
      if (placeholders !== null && placeholders.length > 1)
        fail(
          base,
          `run ${JSON.stringify(run)} carries more than one placeholder in a token: at most one placeholder per whitespace-separated token`,
        )
    }
    const program = run.split(/\s+/).find((token) => token !== '')
    if (program !== undefined && (program.startsWith('{{') || program.includes('=')))
      fail(
        base,
        `run ${JSON.stringify(run)} must name its program itself: the command is split on whitespace and its first token is the program a check spawns, so a placeholder or an assignment cannot be the program`,
      )
    if (program !== undefined && SHELL_BUILTINS.has(program))
      fail(
        base,
        `run ${JSON.stringify(run)} starts with ${JSON.stringify(program)}, which a shell interprets and the runner cannot spawn: name the program that runs`,
      )
    const about = nonEmptyString(entry.about, `${base}.about`, 'about')
    const egress = entry.egress === undefined ? undefined : nonEmptyString(entry.egress, `${base}.egress`, 'egress')
    if (egress !== undefined && egress !== 'contained' && egress !== 'uncontained')
      fail(
        `${base}.egress`,
        `egress ${JSON.stringify(egress)} must be contained or uncontained: a command runs in a cell with only the declared hosts through the gate, or it says uncontained and runs with the network its step has`,
      )
    const scratch = entry.scratch === undefined ? undefined : parseScratch(entry.scratch, base)
    if (egress === 'uncontained' && scratch !== undefined)
      fail(
        base,
        'a command that runs uncontained is held to no scratch: the read-only copy and the writable paths are the cell\'s, so remove one of egress: uncontained and scratch',
      )
    const notRunExit = entry.notRunExit === undefined ? undefined : parseNotRunExit(entry.notRunExit, `${base}.notRunExit`)
    const extras = {
      ...(egress === undefined ? {} : { egress: egress as 'contained' | 'uncontained' }),
      ...(scratch === undefined ? {} : { scratch }),
      ...(notRunExit === undefined ? {} : { notRunExit }),
    }
    const filter = entry.filter === undefined ? undefined : nonEmptyString(entry.filter, `${base}.filter`, 'filter')
    const report = entry.report === undefined ? undefined : nonEmptyString(entry.report, `${base}.report`, 'report')
    if (filter === undefined && report === undefined) {
      commands[name] = { run, about, ...extras }
      continue
    }
    if (filter === undefined)
      fail(
        base,
        `report ${JSON.stringify(report)} needs a filter to verify: name the placeholder whose filled token is the test filter`,
      )
    if (report === undefined)
      fail(
        base,
        `filter ${JSON.stringify(filter)} needs a report to read: declare the machine-readable format the command prints`,
      )
    if (!run.includes(`{{${filter}}}`))
      fail(base, `filter ${JSON.stringify(filter)} must name a placeholder of run, which carries no {{${filter}}}`)
    if (!REPORT_FORMATS.includes(report as ReportFormat))
      fail(
        base,
        `report ${JSON.stringify(report)} must be one of the formats the runner reads: ${REPORT_FORMATS.join(', ')}`,
      )
    commands[name] = { run, about, filter, report: report as ReportFormat, ...extras }
  }
  return commands
}

/** A declared command's "ran nothing" exit code (#529): a whole number from 3 to 125. */
function parseNotRunExit(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < NOT_RUN_EXIT_MIN || value > NOT_RUN_EXIT_MAX)
    fail(
      field,
      `notRunExit ${JSON.stringify(value)} must be an exit code from ${NOT_RUN_EXIT_MIN} to ${NOT_RUN_EXIT_MAX}: 0 is a pass, 1 and 2 are what any program exits with when it fails or is misused, and 126 and above mean the command could not run or was killed`,
    )
  return value
}

/**
 * The paths a contained command may write (#224): each relative to the
 * repository, with no step that leaves it, so the cell can mount a writable
 * directory at the same path over the read-only copy. Anything else would
 * promise a write the copy never keeps.
 */
function parseScratch(value: unknown, base: string): string[] {
  if (!Array.isArray(value)) fail(`${base}.scratch`, 'scratch must be a list of paths relative to the repository')
  if (value.length === 0) fail(`${base}.scratch`, 'scratch names no path: an empty list writes nothing, so remove it')
  return value.map((entry) => {
    const path = nonEmptyString(entry, `${base}.scratch`, 'scratch path')
    if (path.startsWith('/'))
      fail(`${base}.scratch`, `scratch path ${JSON.stringify(path)} must be a path relative to the repository, not an absolute one`)
    if (path.split('/').some((segment) => segment === '..' || segment === '' || segment === '.'))
      fail(`${base}.scratch`, `scratch path ${JSON.stringify(path)} must stay inside the repository, with no "..", "." or empty step in it`)
    return path
  })
}

/**
 * Words a shell interprets as builtins, which the runner carries no binary
 * for: a declared command naming one would fail to spawn, the exact failure
 * the declared commands exist to prevent.
 */
const SHELL_BUILTINS = new Set([
  'alias',
  'cd',
  'eval',
  'exec',
  'export',
  'logout',
  'read',
  'set',
  'shift',
  'source',
  'times',
  'trap',
  'type',
  'ulimit',
  'umask',
  'wait',
])

function parseRedact(value: unknown): ProfileRedaction {
  if (!isRecord(value)) fail('redact', 'redact must be a YAML object with values, patterns and/or masks')
  const redact: ProfileRedaction = {
    ...(value.values === undefined ? {} : { values: stringArray(value.values, 'redact.values', 'redact values') }),
    ...(value.patterns === undefined
      ? {}
      : { patterns: stringArray(value.patterns, 'redact.patterns', 'redact patterns') }),
    ...(value.masks === undefined ? {} : { masks: stringArray(value.masks, 'redact.masks', 'redact masks') }),
  }
  // Compiled here so a bad pattern stops the profile loading, not the upload
  // at the end of a run. A mask selector that does not parse fails the same
  // way: a screenshot a mask cannot resolve would publish unmasked.
  try {
    redactionRules(redact)
    validateMaskSelectors(redact.masks)
  } catch (error) {
    if (error instanceof RedactionError) fail('redact', error.message)
    throw error
  }
  return redact
}

const MCP_STEPS: McpStep[] = ['plan', 'execute']

/**
 * The host's registered MCP servers (#93). A server that needs a credential
 * declares so by name, and the profile refuses to place it in the execute
 * step, which runs pull request code: the refusal names the reason, so the
 * mistake is a profile mistake, not a run-time surprise.
 */
function parseMcp(value: unknown): ProfileMcpServer[] {
  if (!Array.isArray(value)) fail('mcp', 'mcp must be an array of host tool server entries')
  const seen: string[] = []
  const servers = value.map((entry, index) => {
    const base = `mcp[${index}]`
    if (!isRecord(entry)) fail(base, 'a host tool server must be a YAML object with name, command or url, tools and steps')
    const name = nonEmptyString(entry.name, `${base}.name`, 'name')
    if (isUnsafeProfileName(name))
      fail(base, `server name ${JSON.stringify(name)} must not carry a separator, ".." or a control character: it names the tools on the channel and the evidence records`)
    if (seen.includes(name)) fail(base, `a server named ${JSON.stringify(name)} is already registered`)
    seen.push(name)
    if (entry.command !== undefined && entry.url !== undefined)
      fail(base, 'a server names one of command (start it) or url (reach it), not both')
    if (entry.command === undefined && entry.url === undefined)
      fail(base, 'a server must say how to start or reach it: name command or url')
    let command: string | undefined
    if (entry.command !== undefined) {
      command = nonEmptyString(entry.command, `${base}.command`, 'command')
      const character = shellCharacter(command)
      if (character !== undefined)
        fail(
          base,
          `command ${JSON.stringify(command)} carries ${JSON.stringify(character)}, which a shell would interpret: the command is split on whitespace and spawned with no shell`,
        )
    }
    let url: string | undefined
    if (entry.url !== undefined) {
      url = nonEmptyString(entry.url, `${base}.url`, 'url')
      httpUrl(url, base, 'url')
      const parsed = new URL(url)
      if (parsed.username !== '' || parsed.password !== '')
        fail(
          base,
          `url ${JSON.stringify(url)} carries userinfo, which the server is never reached with: put the secret in the credential store and name it, or serve the MCP endpoint without basic auth`,
        )
    }
    const tools = stringArray(entry.tools, `${base}.tools`, 'tools')
    if (tools.length === 0)
      fail(`${base}.tools`, 'a server must allow at least one tool: an empty allowlist registers nothing')
    for (const tool of tools) {
      if (tool.includes(',') || /[\x00-\x1f\x7f]/.test(tool))
        fail(
          `${base}.tools`,
          `tool name ${JSON.stringify(tool)} must not carry the channel's comma delimiter or a control character: the allowlist reaches the model session comma-separated`,
        )
    }
    const steps: McpStep[] = stringArray(entry.steps, `${base}.steps`, 'steps').map((step, stepIndex) => {
      if (!MCP_STEPS.includes(step as McpStep))
        fail(`${base}.steps[${stepIndex}]`, `unknown step ${JSON.stringify(step)} (expected "plan", "execute")`)
      return step as McpStep
    })
    if (steps.length === 0) fail(`${base}.steps`, 'a server must name the steps it may run in')
    // A plan-step server reaches the model session through nare's MCP client
    // (#399), which carries only names it can offer a model: refused here, by
    // name, rather than when nare starts.
    if (steps.includes('plan'))
      for (const problem of [nareNameProblem(name), ...tools.map((tool) => nareNameProblem(name, tool))])
        if (problem !== undefined) fail(base, `${problem}, and this server runs in the plan step`)
    const credential =
      entry.credential === undefined ? undefined : nonEmptyString(entry.credential, `${base}.credential`, 'credential')
    if (credential !== undefined && steps.includes('execute'))
      fail(
        `${base}.steps`,
        `a server that needs the credential ${JSON.stringify(credential)} cannot run in the execute step: the execute step runs pull request code, which must never hold it`,
      )
    const driver = entry.driver === undefined ? undefined : parseMcpDriver(entry.driver, base, tools)
    if (driver !== undefined && !steps.includes('execute'))
      fail(
        `${base}.driver`,
        'a server that drives the flow runs its checks in the execute step, which this entry is not allowed to run in',
     )
    return {
      name,
      ...(command !== undefined ? { command } : { url }),
      tools,
      steps,
      ...(credential === undefined ? {} : { credential }),
      ...(driver === undefined ? {} : { driver }),
    }
  })
  // Two servers whose names and tools build the same channel name (server "a"
  // with tool "b.c" against server "a.b" with tool "c") would leave one of the
  // two unreachable: the profile is refused, by name, before anything starts.
  const routes = new Set<string>()
  for (const server of servers)
    for (const tool of server.tools) {
      const route = channelToolName(server.name, tool)
      if (routes.has(route))
        fail(
          'mcp',
          `the channel names ${JSON.stringify(route)} twice: server tools cannot share one name, so rename a server or a tool`,
        )
      routes.add(route)
    }
  const offered = new Set<string>()
  for (const server of servers.filter((entry) => entry.steps.includes('plan')))
    for (const tool of server.tools) {
      const name = nareToolName(server.name, tool)
      if (offered.has(name)) fail('mcp', `nare would offer ${JSON.stringify(name)} twice to the plan step's model session, so rename a server or a tool`)
      offered.add(name)
    }
  const drivers = servers.filter((server) => server.driver !== undefined)
  if (drivers.length > 1) fail('mcp', 'one server at most may carry a driver mapping: the flow is driven by one host, not two')
  return servers
}

/**
 * The driver mapping on one server entry (#94): each intent must be one the
 * harness carries, and every argument the intent carries must be bound to a
 * tool argument, so the mapping is the driver's capability declaration and
 * nothing is guessed when a step runs. A mapped tool must be on the entry's
 * allowlist, or the plan could reach a tool the profile never published.
 */
function parseMcpDriver(
  value: unknown,
  base: string,
  allowed: readonly string[],
): Record<string, ProfileMcpToolMap> {
  if (!isRecord(value) || Object.keys(value).length === 0)
    fail(`${base}.driver`, `${base}.driver must be a YAML object mapping flow intents to host tools, and cannot be empty`)
  const driver: Record<string, ProfileMcpToolMap> = {}
  for (const [intent, entry] of Object.entries(value)) {
    const intentBase = `${base}.driver.${intent}`
    const slots = MCP_DRIVER_INTENTS[intent]?.slots
    if (slots === undefined)
      fail(
        `${intentBase}`,
        `${JSON.stringify(intent)} is not a flow intent the driver can map; map one of ${Object.keys(MCP_DRIVER_INTENTS).join(', ')}`,
      )
    if (!isRecord(entry)) fail(intentBase, `${intentBase} must be a YAML object with tool, and the arguments its tool takes`)
    const tool = nonEmptyString(entry.tool, `${intentBase}.tool`, 'tool name')
    if (!allowed.includes(tool))
      fail(
        `${intentBase}.tool`,
        `the tool ${JSON.stringify(tool)} the ${intent} mapping drives is not on the server's allowlist, so the plan could never reach it`,
      )
    const args: Record<string, string> = {}
    for (const [arg, slot] of Object.entries(entry.args ?? {})) {
      if (arg === '') fail(`${intentBase}.args`, `${intentBase}.args cannot carry an empty argument name`)
      if (typeof slot !== 'string' || !slots.includes(slot))
        fail(
          `${intentBase}.args.${arg}`,
          `${intentBase}.args.${arg} must be one of the action fields the ${intent} intent carries: ${slots.join(', ')}`,
        )
      args[arg] = slot
    }
    const bound = new Set(Object.values(args))
    const missing = slots.filter((slot) => !bound.has(slot))
    if (missing.length > 0)
      fail(
        intentBase,
        `the ${intent} mapping binds no tool argument to ${missing.join(', ')}, which the intent carries`,
      )
    driver[intent] = { tool, ...(Object.keys(args).length > 0 ? { args } : {}) }
  }
  return driver
}

