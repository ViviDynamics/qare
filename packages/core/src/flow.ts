import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { A11yAuditRequest, A11yFlowAudit, A11yFlowAudits, A11yPageAudit } from './a11y.js'
import type { ExecutionKind } from './environment.js'
import {
  REPAIRS_SCHEMA_VERSION,
  decideRepair,
  describeReference,
  findCandidates,
  identityOfPath,
  identityText,
  withTerminalName,
  type FlowRepairRecord,
} from './locator.js'
import { makeFlowRecorder, type FlowRecorder, type FlowRecordingOpts } from './flow-recording.js'
import { DEFAULT_CHECK_TIMEOUT_MS, runCommandCheck } from './run.js'
import { SNAPSHOT_SCHEMA_VERSION, assertionRows, nameFindings, trimToSubtree, type SnapshotNode } from './snapshot.js'
import { totpCode, totpWindow, windowRemaining } from './totp.js'

/**
 * The fixed flow vocabulary a plan may ask for (#70, #121). Actions are named
 * for intent rather than for a library, so the same check runs against any
 * driver that declares the same set; the driver resolves element references
 * against the page, and nothing here names a selector.
 */
/**
 * A role-and-name reference may also say the label the explored snapshot
 * showed before the change renamed it (#504): `name` and `at` are what the
 * head shows, and `renamedFrom` is how the base side reaches the same control.
 * `added` marks a control the change adds (#503), which no snapshot of the
 * base showed, so it carries no snapshot path.
 */
export type FlowElement = { role: string; name: string; at?: string; page?: string; renamedFrom?: string; added?: true } | { testId: string }

export type FlowAction =
  | { action: 'open'; url: string }
  | { action: 'type'; element: FlowElement; value: string }
  | { action: 'click'; element: FlowElement }
  /** Chooses the option whose accessible name is `value` in the element (#70). */
  | { action: 'choose'; element: FlowElement; value: string }
  /** Waits until the element is visible, without asserting anything about it (#70). */
  | { action: 'waitFor'; element: FlowElement }
  /**
   * Asserts the text is visible, with its letter case as written, as part of
   * a longer text and with white space normalized (#536). A failed assert is
   * a failed check (#70).
   */
  | { action: 'assertText'; text: string }
  /** Asserts the element is visible. A failed assert is a failed check (#70). */
  | { action: 'assertElement'; element: FlowElement }
  /**
   * Asserts the path the page is at, and the query parameters named beside
   * it, judged here from the URL the driver reports (#430). A failed assert
   * is a failed check.
   */
  | { action: 'assertUrl'; path: string; query?: Record<string, string> }
  /**
   * Asserts where named items of one role sit (#498): in that order, or, with
   * a position, as that item of the container and the ones after it. Judged
   * here from the driver's snapshot. A failed assert is a failed check.
   */
  | ({ action: 'assertOrder' } & OrderAssertion)
  /** Asserts no node of the page holds a text (#503), judged from the snapshot. */
  | ({ action: 'assertAbsent' } & AbsenceAssertion)
  /** Takes a screenshot of the page as it stands, as evidence (#70). */
  | { action: 'capture' }
  /** Types the code the harness generates from the profile's seeded secret (#64). */
  | { action: 'totp'; element: FlowElement }
  /** Types the profile's seeded backup code, where the app accepts one (#64). */
  | { action: 'backupCode'; element: FlowElement }
  /**
   * Types the password of the profile's login role, read from its fixture
   * (#488): a flow signs in through the app's password form without the plan
   * ever carrying the password.
   */
  | { action: 'password'; element: FlowElement }

/**
 * The flow as the base side runs it (#504). A control the change renames is
 * named by the head's label, with `renamedFrom` the label the base showed:
 * at the base every action that reaches a control (a click, typing, a
 * choice, a wait) reaches it by its old label, so a flow that only passes
 * through the control still runs there and the base can be compared. An
 * assertion is never relabelled: it asserts what the head must show, and the
 * base failing it is the comparison it exists for.
 */
export function atBaseLabels(actions: readonly FlowAction[]): FlowAction[] {
  return actions.map((action) => {
    if (action.action.startsWith('assert') || !('element' in action)) return action
    const element = action.element
    if ('testId' in element || element.renamedFrom === undefined) return action
    const { renamedFrom, ...head } = element
    const base: FlowElement = { ...head, name: renamedFrom, ...(head.at === undefined ? {} : { at: withTerminalName(head.at, renamedFrom) }) }
    return { ...action, element: base } as FlowAction
  })
}

/**
 * What an `assertAbsent` holds the page to (#503): no node, of `role` when
 * it names one, whose accessible name, inline text or value holds `text`.
 */
export interface AbsenceAssertion {
  text: string
  role?: string
}

/**
 * What an `assertOrder` holds the page to (#498): the items of `role` in the
 * container `within` (the whole page without one), with `names` among them
 * in that order. With `position`, the first name is that item, counted from
 * one, and each next name the item after it.
 */
export interface OrderAssertion {
  role: string
  names: string[]
  within?: { role: string; name: string }
  position?: number
}

/**
 * What one driver supports (#70): a plan naming an action the driver lacks is
 * rejected before anything runs, with the action and the driver named. Evidence
 * kinds are what the driver can produce for the harness to publish.
 */
export interface FlowDriverCapabilities {
  name: string
  actions: readonly string[]
  evidence: readonly string[]
  /**
   * The check kinds beyond a flow that need a seam of the driver's own and
   * that it serves (#72): a `visual` capture, an `a11y` audit. A plan naming
   * one the driver leaves out is refused before anything runs, naming the
   * kind and the driver. Absent, the driver does not say, and such a check
   * finds out when it runs.
   */
  checks?: readonly string[]
}

/** The check kinds a driver has to serve with a seam of its own (#72). */
export const DRIVER_CHECK_KINDS = ['visual', 'a11y'] as const

/** The driver-served check kinds this driver declares it cannot run; none when it does not say. */
export function undeclaredCheckKinds(driver: FlowDriverCapabilities | undefined): string[] {
  const checks = driver?.checks
  return checks === undefined ? [] : DRIVER_CHECK_KINDS.filter((kind) => !checks.includes(kind))
}

/** The profile's `login.totp` section, carried to the flow that types its codes. */
export interface FlowTotpConfig {
  secret: string
  digits: number
  period: number
  algorithm: 'SHA1' | 'SHA256' | 'SHA512'
  backupCode?: string
}

/**
 * What a driver throws when an assertion could not be decided (#236): the
 * page went away, or the driver itself failed while it looked. It is not the
 * application failing the assertion, so the check is unverified with the
 * driver's own words, never failed. Any other error from an assertion means
 * what it named was not there.
 */
export class FlowAssertUndecidedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'FlowAssertUndecidedError'
  }
}

/**
 * An `assertText` the page did not meet, in the driver's words because they
 * say what the page shows in its place (#536): the text only in another
 * letter case. The words are the failure's reason, swept as a reason is.
 */
export class FlowTextAssertError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FlowTextAssertError'
  }
}

/**
 * What a password sign-in came to (#488): where it landed, or why the page
 * was not signed in. A reason names pages and fields, never the account.
 */
export type PasswordSignInOutcome = { signedIn: true; at: string } | { signedIn: false; reason: string }

/** What a capture is asked beside the profile's masks, which the driver holds itself. */
export interface FlowCaptureOpts {
  /**
   * Elements blacked out in this capture (#78): the ones the flow typed a
   * secret into, so a value redaction would sweep from text never reaches
   * pixels it cannot read.
   */
  conceal?: readonly FlowElement[]
}

export interface FlowPage {
  open(url: string): Promise<void>
  click(element: FlowElement): Promise<void>
  type(element: FlowElement, value: string): Promise<void>
  choose(element: FlowElement, value: string): Promise<void>
  waitFor(element: FlowElement): Promise<void>
  /** A polling driver can report its first negative read before checking again. */
  assertText(text: string, onFirstMiss?: () => void): Promise<void>
  assertElement(element: FlowElement, onFirstMiss?: () => void): Promise<void>
  screenshot(path: string, capture?: FlowCaptureOpts): Promise<void>
  /**
   * Whether the driver blacks out the elements a capture is asked to conceal
   * (#78). A driver that does keeps being recorded past a typed secret, with
   * the secret's field concealed; one that does not say so is not asked to,
   * and its recording stops before the secret is typed.
   */
  conceals?: true
  /**
   * One frame of the screen as it stands, as a PNG, masked as a screenshot
   * is (#78). The flow samples frames into its recording. Optional: a driver
   * without it is not recorded, and declares no `recording` evidence.
   */
  frame?: (capture?: FlowCaptureOpts) => Promise<Uint8Array>
  /**
   * The page's accessibility snapshot in the normalised schema (#82), mapped
   * from the driver's own tree. Optional: a driver without a snapshot seam
   * keeps working; its flow checks carry no snapshot evidence.
   */
  snapshot?: () => Promise<SnapshotNode>
  /**
   * Where the page stands, as the driver reports it: its URL and title.
   * Optional; the exploration channel (#87, #377) reads it, and a flow does not.
   */
  observe?: () => Promise<{ url: string; title: string }>
  /**
   * Sign in through the app's password form, from where the page stands
   * (#488): the page's own password field, or the one a "Sign in" or "Log
   * in" link there opens, filled with the account and submitted. Optional;
   * exploration signs its browser in with it, and a flow does not, since a
   * flow signs in through the actions its plan names.
   */
  passwordSignIn?: (account: { identifier: string; password: string }) => Promise<PasswordSignInOutcome>
  /**
   * The URL the page is at, as the driver reports it (#430): what an
   * `assertUrl` is judged against, in the harness's own code. Optional: a
   * driver without it does not declare `assertUrl`.
   */
  url?: () => Promise<string>
  /**
   * Audit the page as it stands against the accessibility rule set (#149),
   * at the width and theme asked for, and put the viewport back. Optional:
   * a driver without the seam leaves an `a11y` check unverified.
   */
  audit?: (request: A11yAuditRequest) => Promise<A11yPageAudit>
}

export interface FlowTrace {
  start(): Promise<string>
  stop(path: string): Promise<void>
}

export interface FlowCheckOpts {
  actions: FlowAction[]
  page: FlowPage
  trace?: FlowTrace
  /** The check's own directory inside the evidence: the action log and screenshots land here. */
  outDir: string
  /**
   * Where the trace is written: a Playwright trace is a zip, which evidence
   * redaction cannot read (#52), so it is kept out of the published evidence
   * and its location is noted in the action log instead.
   */
  tracesDir?: string
  /**
   * Applied to the action log before it is written: the log carries user-
   * authored strings, so it goes through the same sweep as the rest of the
   * published evidence.
   */
  redactLog?: (text: string) => string
  /**
   * Profile masks (#119): page regions the browser blacks out while it takes
   * every screenshot of this check, so fixture data never reaches the pixels.
   * The action log names them beside each screenshot they applied to.
   */
  masks?: string[]
  /**
   * The profile's seeded second factor (#64). A `totp` or `backupCode` action
   * without it is unverified before anything runs: the code path cannot run
   * without the secret the profile seeds.
   */
  totp?: FlowTotpConfig
  /**
   * The password of the profile's login role, from its fixture (#488). A
   * `password` action without it is unverified before anything runs.
   */
  password?: string
  /** Only the selected target can receive a deployed login fixture. */
  loginTarget?: string
  /** Every code the harness generated, so the caller can sweep them from the evidence (#64). */
  generatedCodes?: string[]
  /** Whether a code the flow did not generate itself — a mail-borne one — is already on the page (#64). */
  codesOnPage?: boolean
  /** Injectable clock, so window arithmetic is pinned in tests. */
  now?: () => number
  /** How long an `assertUrl` waits for the page to settle on its path (#430); five seconds unless a caller names another. */
  assertTimeoutMs?: number
  /** How often an `assertUrl` reads the URL while it waits (#430). */
  pollIntervalMs?: number
  /**
   * Audit the pages the flow visits (#149): the rule set's tags, and the
   * widths and themes each settled page is audited at. No width audits once,
   * at the viewport the flow ran in.
   */
  a11y?: { tags: readonly string[]; widths: readonly number[]; themes: readonly string[] }
  /**
   * The screen recording (#78), taken whenever the driver has a `frame` seam
   * and kept when the check did not pass. `false` turns it off; the bounds
   * are the recording's own unless a caller names others.
   */
  recording?: FlowRecordingOpts | false
  /**
   * Stops the flow (#78): a caller that gave up on it, at a timeout, aborts
   * this, and from then on the flow takes no frame, starts no action and
   * writes nothing, so it adds nothing to evidence already vouched for.
   */
  signal?: AbortSignal
}

export interface FlowCheckResult {
  outcome: 'passed' | 'failed' | 'unverified'
  reason?: string
  evidence: string[]
  /** Every repair proposed this check, applied or refused (#83). */
  repairs?: FlowRepairRecord[]
  /** The audits the flow made, when it was asked to audit (#149). What they come to is the caller's to decide. */
  a11y?: A11yFlowAudits
  /** When the check stopped, for a check that did not pass (#78): the moment its platform log is cut around. */
  failedAt?: number
}

const KNOWN_KINDS: readonly string[] = [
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
]

/**
 * A code typed this close to a window boundary is generated for the next
 * window instead: the app validating it across the boundary would reject it
 * (RFC 6238 §5.2), and the retry below only covers a boundary that crosses
 * while the flow is moving (#64).
 */
const BOUNDARY_GUARD_MS = 1000

const FAILURE_SCREENSHOT = 'failure.png'
const FINAL_SCREENSHOT = 'final.png'
const ACTION_LOG = 'actions.log'
const RECORDING = 'recording.png'

/** How long an `assertUrl` waits for a redirect to settle, as the drivers' own assertions do (#236). */
const DEFAULT_ASSERT_TIMEOUT_MS = 5_000
const DEFAULT_POLL_INTERVAL_MS = 100

/** An `assertAbsent` the page did not meet (#503): where the text still is. */
class FlowAbsenceAssertError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FlowAbsenceAssertError'
  }
}

/** An `assertOrder` the page did not meet (#498): what failed, with the order it read. */
class FlowOrderAssertError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FlowOrderAssertError'
  }
}

/** An `assertUrl` the page did not meet (#430): what failed, with the URL it read. */
class FlowUrlAssertError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FlowUrlAssertError'
  }
}

/** A URL assertion as a reader would say it: the path, and each query parameter it holds the page to. */
export function describeUrlAssertion(assertion: { path: string; query?: Record<string, string> }): string {
  const query = Object.entries(assertion.query ?? {})
  return query.length === 0 ? assertion.path : `${assertion.path} with ${query.map(([name, value]) => `${name}=${JSON.stringify(value)}`).join(', ')}`
}

/** One trailing slash is the same landing (`/dashboard/` is `/dashboard`), except for the root. */
function landing(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

/**
 * Why the page's URL is not where an `assertUrl` says, or undefined when it
 * is (#430). The path is compared after both sides are parsed as URLs, so an
 * encoded path matches its plain spelling; each query parameter named must
 * be there with its value, and parameters the assertion does not name may be
 * there too.
 */
export function urlMismatch(observed: string, assertion: { path: string; query?: Record<string, string> }): string | undefined {
  let url: URL
  try {
    url = new URL(observed)
  } catch {
    return `the page's URL ${JSON.stringify(observed)} is not one a path can be read from`
  }
  let expected: string
  try {
    // Resolved against the page itself, so both paths go through the same
    // parser for the same scheme.
    expected = new URL(assertion.path, url).pathname
  } catch {
    expected = assertion.path
  }
  if (landing(url.pathname) !== landing(expected)) return `the page is at ${url.pathname}, not ${assertion.path}`
  for (const [name, value] of Object.entries(assertion.query ?? {})) {
    const values = url.searchParams.getAll(name)
    if (values.length === 0) return `the query parameter ${name} is not there`
    if (!values.includes(value)) return `the query parameter ${name} is ${values.map((held) => JSON.stringify(held)).join(' and ')}, not ${JSON.stringify(value)}`
  }
  return undefined
}

/** What an order judged from one snapshot came to (#498), with the items it read and the part of the snapshot it read them in. */
export interface OrderJudgement {
  verdict: 'held' | 'failed' | 'undecided'
  /** Why it failed or could not be decided; empty when it held. */
  detail: string
  /** The label of every item of the role in the container, in document order. */
  observed: string[]
  /** The snapshot cut to the container, its ancestors kept: the evidence. */
  scope: SnapshotNode
  /**
   * The path of the container the items were counted in, when it is not the
   * whole page: the one `within` names, or, for a position with no `within`,
   * the innermost list, table or landmark holding every named item (#518).
   */
  countedIn?: string
}

/** An order assertion as a reader would say it. */
export function describeOrderAssertion(assertion: OrderAssertion): string {
  const { role, names, within, position } = assertion
  const quoted = names.map((name) => JSON.stringify(name)).join(', ')
  const where = within === undefined ? '' : ` within ${within.role} ${JSON.stringify(within.name)}`
  if (position === undefined) return `the ${role}s ${quoted} are in that order${where}`
  if (names.length === 1) return `the ${role} ${quoted} is ${role} ${position}${where}`
  return `the ${role}s ${quoted} are ${role}s ${position} to ${position + names.length - 1}${where}`
}

/** Case and runs of spacing aside, as a driver reference matches a name. */
function folded(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * What an item is called (#498): its accessible name, or, for an item with
 * none (a list item), the words inside it, each named descendant by its name.
 * A property line the driver adds (`/url`) is not the page's words.
 */
function labelOf(node: SnapshotNode): string {
  if (node.name !== undefined) return node.name
  return [node.text, ...node.children.filter((child) => !child.role.startsWith('/')).map(labelOf)]
    .filter((part): part is string => part !== undefined && part !== '')
    .join(' ')
}

/** The candidates a name answers: the ones it is exactly, else the ones it is part of. */
function answering<T>(candidates: readonly T[], name: string, label: (candidate: T) => string): T[] {
  const wanted = folded(name)
  const exact = candidates.filter((candidate) => folded(label(candidate)) === wanted)
  return exact.length > 0 ? exact : candidates.filter((candidate) => folded(label(candidate)).includes(wanted))
}

/** A row of column headers heads a table; it is not one of its rows of data. */
function isHeaderRow(node: SnapshotNode): boolean {
  return node.role === 'row' && node.children.some((child) => child.role === 'columnheader')
}

function copySubtree(node: SnapshotNode): SnapshotNode {
  return { ...node, states: { ...node.states }, children: node.children.map(copySubtree) }
}

/** How an `assertAbsent` reads, in the action log and its reason (#503). */
export function describeAbsence(assertion: AbsenceAssertion): string {
  return `the text ${JSON.stringify(assertion.text)} is not on the page${assertion.role === undefined ? '' : ` in a ${assertion.role}`}`
}

/**
 * The nodes that hold an absent text (#503), in document order: of the role
 * when one is named, matching the node's accessible name, inline text or value
 * in part, with case and spacing aside, as a driver reference matches a name.
 * The document itself and a node's properties (`/url`) are not nodes of the page.
 */
export function absenceMatches(root: SnapshotNode, assertion: AbsenceAssertion): SnapshotNode[] {
  const wanted = folded(assertion.text)
  const found: SnapshotNode[] = []
  const walk = (node: SnapshotNode, isRoot: boolean): void => {
    if (!isRoot && !node.role.startsWith('/') && (assertion.role === undefined || node.role === assertion.role)) {
      if ([node.name, node.text, node.value].some((held) => held !== undefined && folded(held).includes(wanted))) found.push(node)
    }
    for (const child of node.children) walk(child, false)
  }
  walk(root, true)
  return found
}

/**
 * The roles a position with no `within` is counted in (#518): a list, a table
 * or a group of its rows, or a landmark. A row, a cell or a list item holds one
 * item, never the list it sits in.
 */
const POSITION_CONTAINERS: ReadonlySet<string> = new Set([
  'list',
  'table',
  'grid',
  'treegrid',
  'rowgroup',
  'listbox',
  'tree',
  'menu',
  'menubar',
  'tablist',
  'radiogroup',
  'feed',
  'main',
  'navigation',
  'banner',
  'contentinfo',
  'complementary',
  'region',
  'form',
  'search',
])

/** The items of `role` under `container`, in document order, each with its ancestors from the root. */
function itemsOf(container: SnapshotNode, role: string, above: readonly SnapshotNode[] = []): Array<{ node: SnapshotNode; chain: SnapshotNode[] }> {
  // An item's own items (a nested list's) are not counted, and a table's
  // header row is not one of its rows.
  const items: Array<{ node: SnapshotNode; chain: SnapshotNode[] }> = []
  const collect = (node: SnapshotNode, chain: SnapshotNode[]): void => {
    for (const child of node.children) {
      if (child.role === role) {
        if (!isHeaderRow(child)) items.push({ node: child, chain: [...chain, node] })
        continue
      }
      collect(child, [...chain, node])
    }
  }
  collect(container, [...above])
  return items
}

/**
 * Where a position with no `within` is counted (#518): the innermost list,
 * table, row group or landmark that holds every item the names answer, so
 * the first task in a table is task 1 and not link 11 behind the header's
 * links. None, or a name no item or two items answer, leaves the whole page,
 * where the judgement says so.
 */
function positionContainer(root: SnapshotNode, role: string, names: readonly string[]): { node: SnapshotNode; chain: SnapshotNode[] } | undefined {
  const items = itemsOf(root, role)
  const chains: SnapshotNode[][] = []
  for (const name of names) {
    const matched = answering(items, name, (item) => labelOf(item.node))
    if (matched.length !== 1) return undefined
    chains.push((matched[0] as { chain: SnapshotNode[] }).chain)
  }
  const [first, ...rest] = chains
  if (first === undefined) return undefined
  let shared = 0
  while (shared < first.length && rest.every((chain) => chain[shared] === first[shared])) shared += 1
  for (let at = shared - 1; at > 0; at -= 1) {
    const node = first[at] as SnapshotNode
    if (POSITION_CONTAINERS.has(node.role)) return { node, chain: first.slice(0, at) }
  }
  return undefined
}

/**
 * Judge an order assertion against one snapshot (#498), in code. A name no
 * item answers, or a container that is not there, fails: what it named was
 * not there. A name two items answer equally, or two containers, is
 * undecided: the reference does not say which.
 */
export function orderMismatch(root: SnapshotNode, assertion: OrderAssertion): OrderJudgement {
  const { role, names, within, position } = assertion
  let container = root
  let scope = copySubtree(root)
  if (within !== undefined) {
    const found: Array<{ node: SnapshotNode; chain: SnapshotNode[] }> = []
    const walk = (node: SnapshotNode, chain: SnapshotNode[]): void => {
      if (node.role === within.role && node.name !== undefined) found.push({ node, chain })
      for (const child of node.children) walk(child, [...chain, node])
    }
    walk(root, [])
    const matched = answering(found, within.name, (entry) => entry.node.name ?? '')
    const [only] = matched
    if (only === undefined || matched.length > 1)
      return {
        verdict: only === undefined ? 'failed' : 'undecided',
        detail: only === undefined ? `no ${within.role} answers ${JSON.stringify(within.name)}` : `${matched.length} ${within.role}s answer ${JSON.stringify(within.name)}, so it does not say which holds the ${role}s`,
        observed: [],
        scope,
      }
    container = only.node
    // The container and the chain of ancestors up to the root, nothing else.
    scope = only.chain.reduceRight<SnapshotNode>((inner, ancestor) => ({ ...ancestor, states: { ...ancestor.states }, children: [inner] }), copySubtree(only.node))
  }
  // A position counted on the whole page counts the header's and the
  // navigation's items too (#518): with no container named, it is counted in
  // the one that holds the named items.
  const held = within === undefined && position !== undefined ? positionContainer(root, role, names) : undefined
  if (held !== undefined) {
    container = held.node
    scope = held.chain.reduceRight<SnapshotNode>((inner, ancestor) => ({ ...ancestor, states: { ...ancestor.states }, children: [inner] }), copySubtree(held.node))
  }
  const items = itemsOf(container, role).map((item) => item.node)
  const observed = items.map(labelOf)
  const where =
    within !== undefined ? `in ${within.role} ${JSON.stringify(within.name)}` : held !== undefined ? `in the ${held.node.role} at ${held.node.path}` : 'on the page'
  const countedIn = container === root ? undefined : container.path
  const judged = (verdict: OrderJudgement['verdict'], detail: string): OrderJudgement => ({ verdict, detail, observed, scope, ...(countedIn === undefined ? {} : { countedIn }) })
  const indexes: number[] = []
  let ambiguous: string | undefined
  for (const name of names) {
    const matched = answering(items.map((_, index) => index), name, (index) => observed[index] ?? '')
    if (matched.length === 0)
      return judged(
        'failed',
        items.length === 0
          ? `there is no ${role} ${where}, so none answers ${JSON.stringify(name)}`
          : `no ${role} answers ${JSON.stringify(name)} ${where} (the ${role}s are ${listed(observed)})`,
      )
    if (matched.length > 1) ambiguous ??= `${matched.length} ${role}s answer ${JSON.stringify(name)} ${where}, so it does not say which`
    indexes.push(matched[0] as number)
  }
  if (ambiguous !== undefined) return judged('undecided', ambiguous)
  for (const [at, index] of indexes.entries()) {
    const name = names[at] as string
    if (position !== undefined) {
      const expected = position - 1 + at
      if (index === expected) continue
      if (expected >= items.length)
        return judged('failed', `there are ${items.length} ${role}s ${where}, so ${JSON.stringify(name)} cannot be ${role} ${expected + 1}`)
      return judged('failed', `${role} ${expected + 1} is ${JSON.stringify(observed[expected])}, not the one ${JSON.stringify(name)} names, which is ${role} ${index + 1}`)
    }
    const before = indexes[at - 1]
    if (before === undefined || index > before) continue
    const previous = names[at - 1] as string
    return judged(
      'failed',
      index === before
        ? `${JSON.stringify(previous)} and ${JSON.stringify(name)} both name ${role} ${index + 1}`
        : `${JSON.stringify(name)} names ${role} ${index + 1}, which comes before ${role} ${before + 1}, the one ${JSON.stringify(previous)} names`,
    )
  }
  return judged('held', '')
}

/** At most the first ten labels, quoted, and how many more there are. */
function listed(labels: readonly string[]): string {
  const shown = labels.slice(0, 10).map((label) => JSON.stringify(label)).join(', ')
  return labels.length > 10 ? `${shown} and ${labels.length - 10} more` : shown
}

function unknownKind(action: FlowAction): string | undefined {
  const kind = (action as { action?: unknown }).action
  return KNOWN_KINDS.includes(String(kind)) ? undefined : String(kind)
}

export function describeElement(element: FlowElement): string {
  return 'testId' in element ? `testId=${element.testId}` : `role=${element.role} name=${element.name}`
}

function describeAction(action: FlowAction, index: number): string {
  switch (action.action) {
    case 'open':
      return `action ${index}: open ${action.url}`
    case 'type':
      return `action ${index}: type ${describeElement(action.element)}=${action.value}`
    case 'click':
      return `action ${index}: click ${describeElement(action.element)}`
    case 'choose':
      return `action ${index}: choose ${describeElement(action.element)}=${action.value}`
    case 'waitFor':
      return `action ${index}: wait for ${describeElement(action.element)}`
    case 'assertText':
      return `action ${index}: assert text "${action.text}" is visible`
    case 'assertElement':
      return `action ${index}: assert the element ${describeElement(action.element)} is visible`
    case 'assertUrl':
      return `action ${index}: assert the page is at ${describeUrlAssertion(action)}`
    case 'assertOrder':
      return `action ${index}: assert ${describeOrderAssertion(action)}`
    case 'assertAbsent':
      return `action ${index}: assert ${describeAbsence(action)}`
    case 'capture':
      return `action ${index}: capture a screenshot`
    case 'totp':
      return `action ${index}: totp code generated from the profile's seeded secret and typed into ${describeElement(action.element)}`
    case 'backupCode':
      return `action ${index}: backup code from the profile's seeded value typed into ${describeElement(action.element)}`
    case 'password':
      return `action ${index}: the login role's password from the profile's fixture typed into ${describeElement(action.element)}`
  }
}

/**
 * Drive one flow check through the page seam, producing the evidence the issue
 * asks for: the action log, a screenshot at the end and at the point of
 * failure, and a trace kept out of the published evidence.
 *
 * A failed assert is a failed check. Anything that is not the page's fault —
 * an unknown action, an action that cannot run, a trace that cannot start —
 * is unverified, never failed: the criterion says nothing about the change.
 */
export async function runFlowCheck(opts: FlowCheckOpts): Promise<FlowCheckResult> {
  const { actions, page, trace, outDir, tracesDir, redactLog, masks, totp, password, generatedCodes, codesOnPage = false, now = Date.now, a11y, recording, signal } = opts
  const assertTimeoutMs = opts.assertTimeoutMs ?? DEFAULT_ASSERT_TIMEOUT_MS
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const stopped = (): boolean => signal?.aborted === true

  if (actions.length === 0) {
    return { outcome: 'unverified', reason: 'flow has no actions', evidence: [] }
  }

  for (const action of actions) {
    const kind = unknownKind(action)
    if (kind !== undefined) {
      return {
        outcome: 'unverified',
        reason: `unknown action kind: ${kind}`,
        evidence: [],
      }
    }
  }

  // A second factor the profile does not seed is a gap the flow cannot run
  // past: named before anything runs, like an unknown action (#64).
  const needsTotp = actions.some((action) => action.action === 'totp' || action.action === 'backupCode')
  if (needsTotp && totp === undefined) {
    return {
      outcome: 'unverified',
      reason: 'the flow types a second factor, but the profile declares no login.totp; the code path cannot run without the secret the profile seeds',
      evidence: [],
    }
  }
  if (totp !== undefined && actions.some((action) => action.action === 'backupCode') && totp.backupCode === undefined) {
    return {
      outcome: 'unverified',
      reason: 'the flow types a backup code, but the profile declares no login.backupCode value; the alternative factor cannot run without a seeded code',
      evidence: [],
    }
  }

  // The password comes from the fixture, never the plan (#488): a profile
  // whose fixture names none leaves the flow nothing to type.
  if (password === undefined && actions.some((action) => action.action === 'password')) {
    return {
      outcome: 'unverified',
      reason: "the flow types the login role's password, but the profile's login fixture names no password for that role",
      evidence: [],
    }
  }

  await mkdir(outDir, { recursive: true })

  const log: string[] = []
  const writeLog = async (): Promise<void> => {
    if (stopped()) return
    const text = log.join('\n')
    await writeFile(join(outDir, ACTION_LOG), `${redactLog === undefined ? text : redactLog(text)}\n`)
  }
  // Evidence says which masks applied to each screenshot (#119): the masks are
  // the profile's own, so the note is the same for every capture, and user-
  // authored strings like the selectors are redacted with the log.
  const masksNote = masks === undefined || masks.length === 0 ? '' : ` masks: ${masks.join(', ')}`
  // The failure screenshot is evidence an image rule cannot read, so it is
  // withheld while a second-factor code may still sit on the page (#64).
  // A second-factor code the page has been handed — generated here or read
  // from mail — may still sit in an input on it, and redaction cannot read
  // pixels: every capture is withheld until the flow can prove otherwise (#64).
  let codeOnPage = codesOnPage
  // One capture at a time (#78): a frame, a screenshot and an audit each put
  // masks up and take them down, and none may do so under another.
  let capturing: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const next = capturing.then(work, work)
    capturing = next.catch(() => {})
    return next
  }
  // The elements the flow typed a secret into (#78), blacked out in every
  // capture from the moment before the value is typed.
  const concealed: FlowElement[] = []
  // A secret typed into a page whose driver cannot conceal it (#78): like a
  // one-time code, it may sit on the page from then on, so every capture of
  // pixels is withheld rather than published with nothing over the field.
  let secretOnPage = false
  const SECRET_ON_PAGE = 'a secret was typed into the page, and the driver cannot conceal the element it went into'
  const capture = (): FlowCaptureOpts | undefined => (concealed.length === 0 ? undefined : { conceal: [...concealed] })
  const screenshot = async (name: string, opts: { required?: boolean } = {}): Promise<string | undefined> => {
    if (codeOnPage) {
      log.push(`${name} withheld: the second-factor code is visible on the page, and redaction cannot read pixels`)
      return undefined
    }
    if (secretOnPage) {
      log.push(`${name} withheld: ${SECRET_ON_PAGE}`)
      return undefined
    }
    if (stopped()) return undefined
    try {
      await exclusive(() => page.screenshot(join(outDir, name), capture()))
      log.push(`screenshot ${name}${masksNote}`)
      return name
    } catch (error) {
      log.push(`screenshot ${name} failed: ${String(error)}`)
      // A capture the plan asked for is the proof it asked for: the flow cannot
      // pass as though the pixels were published when the capture failed (#70).
      if (opts.required) throw error
      return undefined
    }
  }

  if (trace) {
    try {
      await trace.start()
    } catch (error) {
      return { outcome: 'unverified', reason: `trace start failed: ${String(error)}`, evidence: [] }
    }
  }

  // The recording (#78): frames the driver takes, sampled after every action
  // and on a timer between them. It is not made while a one-time code is on
  // the page, for the reason a screenshot is withheld then (#64).
  let recorder: FlowRecorder | undefined
  let recordingStopped = false
  if (page.frame !== undefined && recording !== false) {
    const frame = page.frame
    if (codeOnPage) log.push('recording not made: a one-time code is on the page, and redaction cannot read pixels')
    else recorder = makeFlowRecorder({ take: () => frame(capture()), exclusive, now, ...(recording === undefined ? {} : { recording }) })
  }
  // A flow that is stopped takes no more frames from that moment.
  const stopRecorder = (): void => void recorder?.stop()
  signal?.addEventListener('abort', stopRecorder, { once: true })
  // A secret about to be typed (#78): no capture that could show it is in
  // flight when it lands, and none after it shows the element it is in.
  const conceal = async (element: FlowElement, index: number): Promise<void> => {
    if (page.conceals !== true) {
      // Nothing is claimed that the driver cannot do: its recording ends
      // here and its captures are withheld from here on, as for a code.
      secretOnPage = true
      if (recorder !== undefined && !recordingStopped) {
        recordingStopped = true
        log.push(`recording stopped before action ${index}: a secret is about to be typed, and the driver cannot conceal the element it goes into`)
        await recorder.stop()
      }
      return
    }
    // The whole reference is the identity: two fields of one role and name at different paths are two fields.
    if (!concealed.some((entry) => JSON.stringify(entry) === JSON.stringify(element))) {
      concealed.push(element)
      log.push(`${describeElement(element)} is concealed in every capture from here on: the value typed into it is one redaction sweeps`)
    }
    await exclusive(async () => {})
  }
  // A typed value is a secret when the run's redaction would sweep it from
  // the action log: the value itself, or the value beside the name of the
  // field it goes into. What the log cannot show, the pixels do not either.
  const typesSecret = (action: Extract<FlowAction, { action: 'type' }>, index: number): boolean => {
    if (redactLog === undefined) return false
    const line = describeAction(action, index)
    return redactLog(action.value) !== action.value || redactLog(line) !== line
  }
  // A one-time code about to be typed stops the recording for good (#64,
  // #78): what was recorded until now stays, and nothing after it is taken.
  const stopRecordingFor = async (index: number): Promise<void> => {
    if (recorder === undefined || recordingStopped) return
    recordingStopped = true
    log.push(`recording stopped before action ${index}: a second-factor code is about to be on the page, and redaction cannot read pixels`)
    await recorder.stop()
  }

  let outcome: FlowCheckResult['outcome'] = 'passed'
  let reason: string | undefined
  let failedAt: number | undefined
  let failureScreenshot: string | undefined
  // A capture is evidence the flow took on the way past, so it is listed in
  // the result whatever happens to the actions that follow it (#70).
  const captures: string[] = []
  const evidence: string[] = [ACTION_LOG]

  // At every assertion the page is snapshotted into the normalised schema and
  // the subtree the assertion touched is written to the evidence (#82), so the
  // same criterion yields comparable snapshots across clients. A control in
  // that subtree with no accessible name is a named finding, not a silent pass.
  const snapshotAt = async (index: number, trim?: string, waiting?: SnapshotNode): Promise<void> => {
    if (stopped()) return
    if (page.snapshot === undefined) {
      log.push('snapshot not taken: the driver exposes no accessibility snapshot')
      return
    }
    try {
      const full = await page.snapshot()
      const tableRows = trim ? assertionRows(full, trim, waiting) : []
      const trimmed = trim === undefined ? full : trimToSubtree(full, trim)
      const findings = nameFindings(trimmed)
      const name = `assert-${index}.json`
      const record = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        ...(trim === undefined ? {} : { assertedText: trim }),
        ...(tableRows.length === 0 ? {} : { tableRows }),
        snapshot: trimmed,
        findings,
      }
      const serialized = `${JSON.stringify(record, null, 2)}\n`
      await writeFile(join(outDir, name), redactLog === undefined ? serialized : redactLog(serialized))
      evidence.push(name)
      log.push(`snapshot ${name}: ${trimmed.path}`)
      for (const finding of findings) log.push(finding)
    } catch (error) {
      log.push(`snapshot failed: ${String(error)}`)
    }
  }

  // An order assertion's evidence (#498): the part of the snapshot it was
  // judged in, the order it asked for and the order it read, written once,
  // from the last snapshot read, whatever it came to.
  // What an assertAbsent read (#503): the snapshot it judged and the nodes
  // that held the text, written whatever the assertion came to.
  const absenceRecord = async (index: number, assertion: AbsenceAssertion, root: SnapshotNode, found: SnapshotNode[]): Promise<void> => {
    if (stopped()) return
    const name = `assert-${index}.json`
    const record = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      assertedAbsent: { text: assertion.text, ...(assertion.role === undefined ? {} : { role: assertion.role }) },
      found: found.map((node) => node.path),
      snapshot: root,
    }
    const serialized = `${JSON.stringify(record, null, 2)}\n`
    try {
      await writeFile(join(outDir, name), redactLog === undefined ? serialized : redactLog(serialized))
      evidence.push(name)
      log.push(`snapshot ${name}: ${found.length === 0 ? 'no node holds' : `${found.length} node${found.length === 1 ? '' : 's'} hold`} ${JSON.stringify(assertion.text)}`)
    } catch (error) {
      log.push(`snapshot ${name} not saved: ${String(error)}`)
    }
  }
  const orderRecord = async (index: number, assertion: OrderAssertion, judged: OrderJudgement): Promise<void> => {
    if (stopped()) return
    const name = `assert-${index}.json`
    const findings = nameFindings(judged.scope)
    const record = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      assertedOrder: {
        role: assertion.role,
        names: assertion.names,
        ...(assertion.within === undefined ? {} : { within: assertion.within }),
        ...(assertion.position === undefined ? {} : { position: assertion.position }),
      },
      ...(judged.countedIn === undefined ? {} : { countedIn: judged.countedIn }),
      observed: judged.observed,
      snapshot: judged.scope,
      findings,
    }
    const serialized = `${JSON.stringify(record, null, 2)}\n`
    try {
      await writeFile(join(outDir, name), redactLog === undefined ? serialized : redactLog(serialized))
      evidence.push(name)
      log.push(
        `snapshot ${name}: ${judged.scope.path}, ${judged.observed.length} ${assertion.role}s${judged.countedIn === undefined ? '' : ` in ${judged.countedIn}`} read in order: ${listed(judged.observed)}`,
      )
      for (const finding of findings) log.push(finding)
    } catch (error) {
      log.push(`snapshot failed: ${String(error)}`)
    }
  }

  // The element actions a locator repair may act on (#83): the assertion
  // kinds are absent on purpose. A repair never touches what a check asserts,
  // and an `open` or `capture` names no element at all.
  const REPAIRABLE_ACTIONS: readonly string[] = ['type', 'click', 'choose', 'waitFor', 'totp', 'backupCode', 'password']

  // One action, driven through the seam. Both the plan's own drive and a
  // repaired re-drive land here, and everything the switch touches — the
  // captures, the codes the flow puts on the page — is the check's own state,
  // shared by both (#83).
  const typeFixture = async (element: FlowElement, value: string) => {
    if (opts.loginTarget) {
      const selected = new URL(opts.loginTarget)
      const here = page.url && URL.parse(await page.url())
      const root = selected.pathname.replace(/\/$/, '')
      if (!here || here.origin !== selected.origin || (here.pathname !== root && !here.pathname.startsWith(root + '/')))
        throw new Error('the login page is outside the selected target or its URL is unavailable')
    }
    await page.type(element, value)
  }
  const drive = async (current: FlowAction, index: number): Promise<string | undefined> => {
    switch (current.action) {
      case 'open':
        await page.open(current.url)
        break
      case 'type':
        if (typesSecret(current, index)) await conceal(current.element, index)
        await page.type(current.element, current.value)
        break
      case 'click':
        await page.click(current.element)
        break
      case 'choose':
        await page.choose(current.element, current.value)
        break
      case 'waitFor':
        await page.waitFor(current.element)
        break
      case 'assertText':
      case 'assertElement': {
        // A driver that polls can show what was visible while it waited.
        // A missing snapshot never supplies a previous state (#587).
        let missed = false
        let waiting: SnapshotNode | undefined
        const onFirstMiss = (): void => {
          missed = true
          log.push(`action ${index}: not visible on the first read, waiting`)
          // Observe alongside the poll. A slow read must neither extend the
          // deadline nor supply an earlier state after the assertion settles.
          if (page.snapshot !== undefined) {
            void page.snapshot().then((observed) => { waiting = observed }, () => { /* optional observation unavailable */ })
          }
        }
        if (current.action === 'assertText') await page.assertText(current.text, onFirstMiss)
        else await page.assertElement(current.element, onFirstMiss)
        const text = current.action === 'assertText' ? current.text : 'name' in current.element ? current.element.name : undefined
        await snapshotAt(index, text, waiting)
        if (missed) return `${describeAction(current, index)} (appeared without another driver action)`
        break
      }
      case 'assertUrl': {
        // The driver only reports where the page is; whether that is where
        // the plan says is decided here, in code (#430). A redirect is waited
        // out the way a text still rendering is (#236), and the assertion
        // fails with the last URL it read.
        if (page.url === undefined) throw new FlowAssertUndecidedError('the driver reports no URL, so where the page is cannot be read')
        const deadline = Date.now() + assertTimeoutMs
        for (;;) {
          let observed: string
          try {
            observed = await page.url()
          } catch (error) {
            throw new FlowAssertUndecidedError(`the URL could not be read: ${String(error)}`, { cause: error })
          }
          const mismatch = urlMismatch(observed, current)
          if (mismatch === undefined) return `action ${index}: assert the page is at ${describeUrlAssertion(current)}: it is, at ${observed}`
          if (Date.now() >= deadline || stopped()) throw new FlowUrlAssertError(`assert failed: ${mismatch} (it read ${observed})`)
          await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
        }
      }
      case 'assertOrder': {
        // The driver only reports its snapshot; where the items sit is
        // decided here, in code (#498). A list still rendering or sorting is
        // waited out as a redirect is, and the assertion fails with the
        // order it last read.
        if (page.snapshot === undefined) throw new FlowAssertUndecidedError('the driver exposes no accessibility snapshot, so the order cannot be read')
        const deadline = Date.now() + assertTimeoutMs
        for (;;) {
          let root: SnapshotNode
          try {
            root = await page.snapshot()
          } catch (error) {
            throw new FlowAssertUndecidedError(`the snapshot could not be read: ${String(error)}`, { cause: error })
          }
          const judged = orderMismatch(root, current)
          if (judged.verdict === 'held') {
            await orderRecord(index, current, judged)
            return `action ${index}: assert ${describeOrderAssertion(current)}: they are`
          }
          if (Date.now() >= deadline || stopped()) {
            await orderRecord(index, current, judged)
            if (judged.verdict === 'failed') throw new FlowOrderAssertError(`assert failed: ${judged.detail}`)
            throw new FlowAssertUndecidedError(judged.detail)
          }
          await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
        }
      }
      case 'assertAbsent': {
        // The driver only reports its snapshot; whether the text is gone is
        // decided here, in code (#503). A text still leaving the page is
        // waited out as an order is, and the assertion fails naming where the
        // text still was. The plan put a positive assertion before it, so the
        // page it reads has rendered.
        if (page.snapshot === undefined) throw new FlowAssertUndecidedError('the driver exposes no accessibility snapshot, so what the page holds cannot be read')
        const deadline = Date.now() + assertTimeoutMs
        for (;;) {
          let root: SnapshotNode
          try {
            root = await page.snapshot()
          } catch (error) {
            throw new FlowAssertUndecidedError(`the snapshot could not be read: ${String(error)}`, { cause: error })
          }
          const found = absenceMatches(root, current)
          if (found.length === 0) {
            await absenceRecord(index, current, root, found)
            return `action ${index}: assert ${describeAbsence(current)}: it is not`
          }
          if (Date.now() >= deadline || stopped()) {
            await absenceRecord(index, current, root, found)
            throw new FlowAbsenceAssertError(`assert failed: the text ${JSON.stringify(current.text)} is on the page, at ${found.map((node) => node.path).join(', ')}`)
          }
          await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
        }
      }
      case 'capture': {
        const name = `capture-${index}.png`
        const taken = await screenshot(name, { required: true })
        if (taken !== undefined) captures.push(name)
        break
      }
      case 'totp': {
        const config = totp!
        // A code generated against a window that ends before the app reads
        // it is born stale: wait out the boundary and mint the next
        // window's code instead (#64).
        const remaining = windowRemaining(config.period, now())
        if (remaining < BOUNDARY_GUARD_MS) {
          await new Promise((resolve) => setTimeout(resolve, remaining))
        }
        await stopRecordingFor(index)
        const window = totpWindow(config.period, now())
        const code = totpCode(config.secret, config, now())
        // The code is on the page from the moment the type is attempted:
        // a type that half-succeeds and then throws must not publish a
        // capture of the input, so the flag is set before the attempt (#64).
        codeOnPage = true
        // The sweep knows the value from the moment the seam may: a type
        // that throws after partially filling the input still has the value
        // swept from the failure reason (#64).
        generatedCodes?.push(code)
        await typeFixture(current.element, code)
        // A boundary that crosses while the flow is moving can leave the
        // app validating the old window's code; the code is retried once,
        // in the window it now sits in (#64).
        if (totpWindow(config.period, now()) !== window) {
          const retried = totpCode(config.secret, config, now())
          generatedCodes?.push(retried)
          await typeFixture(current.element, retried)
          return `action ${index}: the code straddled a window boundary; the next window's code is typed in its place into ${describeElement(current.element)}`
        }
        return `action ${index}: totp code generated for window ${window} and typed into ${describeElement(current.element)}`
      }
      case 'backupCode': {
        const value = totp!.backupCode!
        await stopRecordingFor(index)
        // The recovery value is fail-closed the same way: the capture is
        // withheld from a type that throws, whatever the seam did first (#64).
        codeOnPage = true
        generatedCodes?.push(value)
        await typeFixture(current.element, value)
        break
      }
      case 'password':
        // A secret like any other the flow types (#78): its field is
        // concealed in every capture from the moment before it is typed, or
        // captures are withheld where the driver cannot conceal it.
        await conceal(current.element, index)
        await typeFixture(current.element, password!)
        break
    }
    return undefined
  }

  // The locator repair itself (#83): an element action failed, its reference
  // carries the snapshot path it was authored against, and the page holds a
  // snapshot now. The repair is proposed, applied with one re-drive, or
  // refused to review, by the identity rule in locator.ts; whichever way it
  // goes it is recorded, and the check's assertions are never touched.
  const repairLocator = async (
    action: FlowAction,
    index: number,
    log: string[],
    records: FlowRepairRecord[],
  ): Promise<{ line: string } | { refused: string } | undefined> => {
    if (!REPAIRABLE_ACTIONS.includes(action.action)) return undefined
    const element = 'element' in action ? action.element : undefined
    if (element === undefined || 'testId' in element || element.at === undefined || page.snapshot === undefined) return undefined
    const identity = identityText(identityOfPath(element.at).landmarks)
    let root: SnapshotNode
    try {
      root = await page.snapshot()
    } catch (error) {
      log.push(`locator repair skipped: the snapshot the repair needed failed: ${String(error)}`)
      return undefined
    }
    const decision = decideRepair(element.at, findCandidates(root, element))
    if (decision.decision === 'review') {
      records.push({ action: index, reference: describeReference(element), identity, status: 'refused', refusedReason: decision.reason })
      log.push(`locator repair refused: ${decision.reason}`)
      return { refused: decision.reason }
    }
    const repaired: FlowElement = { role: element.role, name: element.name, at: decision.path }
    records.push({ action: index, reference: describeReference(element), repaired: describeReference(repaired), identity, status: 'applied' })
    log.push(`locator repair applied: action ${index} ${describeReference(element)} -> ${describeReference(repaired)}: ${identity}`)
    try {
      const repairedAction = { ...action, element: repaired }
      const driven = await drive(repairedAction, index)
      return { line: driven ?? describeAction(repairedAction, index) }
    } catch (error) {
      log.push(`locator repair re-drove action ${index} and it still failed: ${String(error)}`)
      return undefined
    }
  }

  // Every repair this check proposed, applied or refused (#83), recorded
  // whether it fixed the action or sent it to review.
  const records: FlowRepairRecord[] = []

  // The accessibility audits (#149). The page is audited where the plan
  // itself declared it settled: after an open, after a wait or an assertion
  // that held, and at the end of a flow that passed. A point nothing acted
  // on the page since the last audit is not audited twice. One audit that
  // cannot be made ends the auditing, named: the rest would only repeat it,
  // and a page that was not audited is never read as a clean one.
  const audits: A11yFlowAudit[] = []
  let auditError: string | undefined
  let actedSinceAudit = false
  const ACTS_ON_PAGE: readonly string[] = ['open', 'type', 'click', 'choose', 'totp', 'backupCode', 'password']
  const SETTLES_PAGE: readonly string[] = ['open', 'waitFor', 'assertText', 'assertElement', 'assertUrl', 'assertOrder']
  const auditAt = async (point: number): Promise<void> => {
    if (a11y === undefined || !actedSinceAudit || auditError !== undefined || stopped()) return
    actedSinceAudit = false
    if (page.audit === undefined) {
      auditError = 'the driver exposes no accessibility audit'
      log.push(`a11y audit not made: ${auditError}`)
      return
    }
    const runAudit = page.audit
    for (const width of a11y.widths.length === 0 ? [undefined] : a11y.widths) {
      for (const theme of a11y.themes) {
        const at = `${width ?? 'viewport'}x${theme}`
        const shot = `a11y/${point}-${at}.png`
        try {
          // A screenshot is evidence redaction cannot read, so none is taken
          // while a one-time code may sit on the page (#64).
          const withheld = codeOnPage || secretOnPage
          if (codeOnPage) log.push(`a11y screenshot withheld at ${at}: the second-factor code is visible on the page, and redaction cannot read pixels`)
          else if (secretOnPage) log.push(`a11y screenshot withheld at ${at}: ${SECRET_ON_PAGE}`)
          else await mkdir(join(outDir, 'a11y'), { recursive: true })
          // The audit's own screenshot conceals what every other capture conceals (#78).
          const audit = await exclusive(() =>
            runAudit({ tags: a11y.tags, ...(width === undefined ? {} : { width }), theme, ...(withheld ? {} : { screenshot: join(outDir, shot), ...capture() }) }),
          )
          const taken = audit.screenshot === true && !withheld
          audits.push({ ...audit, point, ...(taken ? { screenshotPath: shot } : {}) })
          const found = audit.violations.reduce((sum, violation) => sum + violation.nodes.length, 0)
          log.push(`a11y audit after action ${point} at ${audit.width}x${theme}: ${found} violation(s)${taken ? `, screenshot ${shot}${masksNote}` : ''}`)
        } catch (error) {
          auditError = `the accessibility audit after action ${point} at ${at} could not be made: ${String(error)}`
          log.push(`a11y audit failed: ${auditError}`)
          return
        }
      }
    }
  }
  const settled = async (action: FlowAction, index: number): Promise<void> => {
    if (ACTS_ON_PAGE.includes(action.action)) actedSinceAudit = true
    if (SETTLES_PAGE.includes(action.action)) await auditAt(index)
  }

  for (const [index, action] of actions.entries()) {
    if (stopped()) break
    const line = describeAction(action, index)
    try {
      const driven = await drive(action, index)
      log.push(driven ?? line)
      await recorder?.sample()
      await settled(action, index)
    } catch (error) {
      // A flow that was stopped has no failure of its own to report.
      if (stopped()) break
      failedAt = now()
      if (action.action === 'assertUrl' && error instanceof FlowUrlAssertError) {
        // The URL the page was at is the evidence, so it goes in the log as
        // well as the reason, through the same redaction sweep (#430).
        outcome = 'failed'
        reason = redactLog === undefined ? error.message : redactLog(error.message)
        log.push(`action ${index}: ${error.message}`)
        await snapshotAt(index)
        await recorder?.sample()
        failureScreenshot = await screenshot(FAILURE_SCREENSHOT)
        break
      }
      if (action.action === 'assertAbsent' && error instanceof FlowAbsenceAssertError) {
        // Where the text still was is the evidence, saved beside the snapshot (#503).
        outcome = 'failed'
        reason = redactLog === undefined ? error.message : redactLog(error.message)
        log.push(`action ${index}: ${error.message}`)
        await recorder?.sample()
        failureScreenshot = await screenshot(FAILURE_SCREENSHOT)
        break
      }
      if (action.action === 'assertOrder' && error instanceof FlowOrderAssertError) {
        // The order it read is the evidence, already saved beside the
        // snapshot; the reason names where it broke (#498).
        outcome = 'failed'
        reason = redactLog === undefined ? error.message : redactLog(error.message)
        log.push(`action ${index}: ${error.message}`)
        await recorder?.sample()
        failureScreenshot = await screenshot(FAILURE_SCREENSHOT)
        break
      }
      if ((action.action === 'assertText' || action.action === 'assertElement') && !(error instanceof FlowAssertUndecidedError)) {
        outcome = 'failed'
        if (action.action === 'assertText' && error instanceof FlowTextAssertError) {
          // What the page shows in the text's place goes in the log as well
          // as the reason, through the same sweep (#536).
          reason = redactLog === undefined ? error.message : redactLog(error.message)
          log.push(`action ${index}: ${error.message}`)
        } else
          reason =
            action.action === 'assertText'
              ? `assert failed: the text ${JSON.stringify(action.text)} is not visible`
              : `assert failed: the element ${describeElement(action.element)} is not visible`
        // The snapshot at a failed assert shows what the page held instead,
        // trimmed as far as the assertion would have sat (#82). An element
        // assertion trims to its accessible name when it names one and keeps
        // the whole tree for a test-id reference (#82).
        if (action.action === 'assertText') await snapshotAt(index, action.text)
        else await snapshotAt(index, 'name' in action.element ? action.element.name : undefined)
        await recorder?.sample()
        failureScreenshot = await screenshot(FAILURE_SCREENSHOT)
        break
      }
      // A locator repair is the one second chance an element action gets (#83):
      // the reference is re-driven in the repaired element's place, and the
      // action's own line stands in the log when the re-drive succeeds.
      const repaired = await repairLocator(action, index, log, records)
      if (repaired !== undefined && 'line' in repaired) {
        failedAt = undefined
        log.push(repaired.line)
        await recorder?.sample()
        await settled(action, index)
        continue
      }
      // The failure reason quotes what the action saw, and the action may
      // have seen a value the flow put on the page: the same sweep that
      // follows the code through the log follows it into the reason (#64).
      outcome = 'unverified'
      reason =
        repaired !== undefined && 'refused' in repaired
          ? `action ${index} failed: ${redactLog === undefined ? String(error) : redactLog(String(error))}; the locator repair was refused: ${repaired.refused}`
          : `action ${index} failed: ${redactLog === undefined ? String(error) : redactLog(String(error))}`
      await recorder?.sample()
      failureScreenshot = await screenshot(FAILURE_SCREENSHOT)
      break
    }
  }

  signal?.removeEventListener('abort', stopRecorder)
  if (stopped()) {
    await recorder?.stop()
    return { outcome: 'unverified', reason: 'the flow was stopped before it ended', evidence: [] }
  }
  evidence.push(...captures)
  // The state a passing flow ended in is a page it visited, like the others.
  if (outcome === 'passed') await auditAt(actions.length)
  for (const audit of audits) if (audit.screenshotPath !== undefined) evidence.push(audit.screenshotPath)
  if (outcome === 'passed') {
    const final = await screenshot(FINAL_SCREENSHOT)
    if (final !== undefined) evidence.push(final)
  } else if (failureScreenshot !== undefined) {
    evidence.push(failureScreenshot)
  }
  // The recording is kept for a check that did not pass (#78): a screenshot
  // already shows where a passing flow ended, and frames nobody will watch
  // are evidence nobody should have to store.
  if (recorder !== undefined) {
    await recorder.stop()
    const failures = recorder.failures()
    if (outcome === 'passed') log.push(`recording not kept: the flow passed (${recorder.taken()} frames taken)`)
    else {
      const assembled = recorder.assemble(now())
      if (stopped()) {
        // Nothing more is written once the caller has given up on the flow.
      } else if (assembled === undefined)
        log.push(
          recorder.dropped() > 0
            ? `recording not kept: every frame was larger than the ${recorder.bounds().maxBytes} bytes a recording may hold (${recorder.dropped()} dropped)`
            : failures.count === 0
            ? 'recording not kept: no frame was taken'
            : `recording not kept: no frame could be taken (${failures.count} failed, the first with ${redactLog === undefined ? failures.first : redactLog(failures.first ?? '')})`,
        )
      else {
        await writeFile(join(outDir, RECORDING), assembled.apng)
        evidence.push(RECORDING)
        const bounds = recorder.bounds()
        const notes = [
          `${assembled.frames} ${assembled.frames === 1 ? 'frame' : 'frames'} over ${(assembled.durationMs / 1000).toFixed(1)} s, ${assembled.apng.length} bytes`,
          ...(masksNote === '' ? [] : [masksNote.trim()]),
          ...(concealed.length === 0 ? [] : [`concealed: ${concealed.map(describeElement).join(', ')}`]),
          ...(assembled.dropped === 0
            ? []
            : [`${assembled.dropped} earlier ${assembled.dropped === 1 ? 'frame' : 'frames'} dropped to keep it within ${bounds.maxFrames} frames and ${bounds.maxBytes} bytes`]),
          ...(assembled.skipped === 0 ? [] : [`${assembled.skipped} of another size left out`]),
          ...(failures.count === 0 ? [] : [`${failures.count} could not be taken`]),
        ]
        log.push(`recording ${RECORDING}: ${notes.join(', ')}`)
      }
    }
  }
  // The repairs are evidence like the log is: written through the same
  // redaction sweep, listed in the evidence, and named in the run's comment.
  if (records.length > 0 && !stopped()) {
    const serialized = `${JSON.stringify({ schemaVersion: REPAIRS_SCHEMA_VERSION, repairs: records }, null, 2)}\n`
    await writeFile(join(outDir, 'repairs.json'), redactLog === undefined ? serialized : redactLog(serialized))
    evidence.push('repairs.json')
  }
  await writeLog()

  if (trace && !stopped()) {
    const tracePath = join(tracesDir ?? outDir, 'trace.zip')
    try {
      await trace.stop(tracePath)
      log.push(`trace kept out of the published evidence (redaction cannot read a zip): ${tracePath}`)
    } catch (error) {
      log.push(`trace stop failed: ${String(error)}`)
    }
    await writeLog()
  }

  const audited: Pick<FlowCheckResult, 'a11y'> = a11y === undefined ? {} : { a11y: { audits, ...(auditError === undefined ? {} : { error: auditError }) } }
  return outcome === 'passed'
    ? { outcome, evidence, ...(records.length === 0 ? {} : { repairs: records }), ...audited }
    : { outcome, reason, evidence, ...(records.length === 0 ? {} : { repairs: records }), ...audited, ...(failedAt === undefined ? {} : { failedAt }) }
}

/**
 * Run an existing suite (e.g. cucumber-js) and map its exit code onto a check
 * outcome: exit 0 → passed, any other exit code → failed, and a suite that
 * cannot start or outlives its timeout → unverified.
 *
 * Limitation carried over from the command executor: the suite's `command`
 * string is split on whitespace and spawned directly without a shell, so
 * quoting, pipes and shell syntax are not interpreted.
 */
export async function runSuiteCheck(
  suite: { name: string; command: string },
  opts: { cwd: string; timeoutMs?: number; execution?: ExecutionKind },
): Promise<SuiteCheckOutcome> {
  const outcome = await runCommandCheck(
    { kind: 'command', run: suite.command },
    opts.cwd,
    opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
    opts.execution,
    undefined,
    undefined,
    // The end of a test run is where the failure is (#272).
    'tail',
  )
  // What the suite wrote, and what it closed with, go back with the outcome
  // (#272): they are the only account of why a suite failed.
  const wrote = {
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    ...(outcome.stdoutTruncated === true ? { stdoutTruncated: true } : {}),
    ...(outcome.stderrTruncated === true ? { stderrTruncated: true } : {}),
    ...(outcome.stdoutBytes === undefined ? {} : { stdoutBytes: outcome.stdoutBytes }),
    ...(outcome.stderrBytes === undefined ? {} : { stderrBytes: outcome.stderrBytes }),
    ...(outcome.code === undefined ? {} : { code: outcome.code }),
  }
  if (outcome.status === 'passed') return { outcome: 'passed', ...wrote }
  if (outcome.status === 'failed')
    return { outcome: 'failed', reason: `suite ${suite.name} exited ${outcome.code ?? 'unknown'}`, ...wrote }
  return { outcome: 'unverified', ...(outcome.reason === undefined ? {} : { reason: outcome.reason }), ...wrote }
}

export interface SuiteCheckOutcome {
  outcome: 'passed' | 'failed' | 'unverified'
  reason?: string
  /** What the suite wrote, the end of it when it ran past the capture limit. */
  stdout: string
  stderr: string
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
  /** The bytes the streams were read from, as the suite wrote them (#524). */
  stdoutBytes?: Buffer
  stderrBytes?: Buffer
  /** The exit code the suite closed with, when it ran to an exit. */
  code?: number
}
