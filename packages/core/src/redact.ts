import { lstat, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { RunAdvisory } from './advisory.js'
import { DEFAULT_CODE_PATTERN } from './mailbox.js'
import { BOOT_TAIL_LINES, loadResult, type RunBootFailure, type RunClientArtefact, type RunEgress, type RunResult, type RunTarget } from './result.js'

/**
 * Evidence is published on pull requests, so qare redacts it before it leaves
 * the machine that produced it (#52).
 *
 * The first four built-in rules are nare's event redaction (nare/events.py at
 * the then-pinned 2026.9.10), so what nare keeps out of its own events stays out of
 * qare's evidence too. At that version nare applied them to its events and
 * offered no caller redaction command, so qare applies the same
 * rules here rather than a second, different set. The rest cover token shapes
 * nare's list does not.
 */
export const REDACTED = '[redacted]'

export interface RedactionRule {
  name: string
  /** Global; a rule that keeps part of its match does so through `replacement`. */
  pattern: RegExp
  replacement: string | ((match: string, ...groups: string[]) => string)
}

// Bounded repeats where nare's are open: evidence is up to a megabyte of
// output from pull request code, and an open `[\w.\-]*` before a fixed word
// backtracks quadratically over a long run of word characters. The key's
// leading affix (AUTH_ in AUTH_TOKEN) stays outside the match, because the
// key is kept and only its value replaced.
const KEY_VALUE = new RegExp(
  '((?:api[_-]?key|auth|token|secret|password|passwd|credential)[\\w.\\-]{0,64}["\']?\\s{0,16}[=:]\\s{0,16}["\']?)' +
    '(?:(?:bearer|basic|token)\\s{1,16})?\\S+',
  'gi',
)

// `tests/auth.spec.ts:12:5` and `(src/token.ts:42:10)` are a file and a line,
// the references test output is made of, not a key and its value.
const FILE_LINE = /^[\w.\-]*\.[A-Za-z]\w*:\d+(?::\d+)*\)?[,;]?$/

function redactKeyValue(match: string, key: string): string {
  return FILE_LINE.test(match) ? match : `${key}${REDACTED}`
}

export const BUILTIN_REDACTION_RULES: readonly RedactionRule[] = [
  // Covered by the sk- rule below; kept so the first four stay nare's list.
  { name: 'anthropic key', pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g, replacement: REDACTED },
  { name: 'sk- key', pattern: /sk-[A-Za-z0-9_-]{20,}/g, replacement: REDACTED },
  { name: 'github token', pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g, replacement: REDACTED },
  { name: 'key or password assignment', pattern: KEY_VALUE, replacement: redactKeyValue },
  { name: 'github fine-grained token', pattern: /github_pat_[A-Za-z0-9_]{20,}/g, replacement: REDACTED },
  { name: 'aws access key id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: REDACTED },
  { name: 'slack token', pattern: /xox[abposr]-[A-Za-z0-9-]{10,}/g, replacement: REDACTED },
  {
    name: 'json web token',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
    replacement: REDACTED,
  },
  // An unterminated block (output cut at the capture limit) is redacted to the
  // end rather than left half-published.
  {
    name: 'private key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: REDACTED,
  },
  {
    name: 'password in a url',
    pattern: /(\b[a-z][a-z0-9+.-]{0,32}:\/\/[^\s:@/]{1,256}:)[^\s@/]{1,256}@/gi,
    replacement: `$1${REDACTED}@`,
  },
]

/** A `.qa/` profile's `redact` section: fixture data that must not be published. */
export interface ProfileRedaction {
  /** Literal strings, redacted wherever they appear. */
  values?: string[]
  /** Regular expressions (JavaScript syntax, no flags), redacted wherever they match. */
  patterns?: string[]
  /**
   * Playwright selectors naming page regions masked at capture (#119): the
   * regions are blacked out while a screenshot is taken, so fixture data never
   * reaches the pixels a text rule cannot read. The same masks apply to every
   * screenshot of the run, at base and head alike.
   */
  masks?: string[]
}

// The engines playwright-core 1.63 resolves a selector part with, the user
// facing ones from the evaluator's registry. An unknown engine is one a
// screenshot can never resolve, so it is refused at load.
const MASK_ENGINES = new Set([
  'css',
  'css:light',
  'xpath',
  'xpath:light',
  'text',
  'text:light',
  'id',
  'id:light',
  'data-testid',
  'data-testid:light',
  'data-test-id',
  'data-test-id:light',
  'data-test',
  'data-test:light',
  'nth',
  'role',
  'visible',
])

// The engine-name shape parseSelectorString accepts before it decides a part
// is `engine=body` rather than CSS; `*` prefixes a capture part.
const MASK_ENGINE_NAME = /^[a-zA-Z_0-9-+:*]+$/

/**
 * Split on `>>` the way Playwright's own selector parser does: outside quotes,
 * with backslash escapes, and no opening quote in a `text=` part's body, where
 * a `>>` stays inside the text rather than chaining the selector.
 */
function maskSelectorParts(selector: string): string[] {
  const parts: string[] = []
  let quote: string | undefined
  let index = 0
  const textPartStarted = (): boolean => /^\s*text\s*=(.)/.test(selector.slice(0, index))
  while (index < selector.length) {
    const c = selector[index]
    if (c === '\\' && index + 1 < selector.length) index += 2
    else if (c === quote) {
      quote = undefined
      index++
    } else if (!quote && (c === '"' || c === "'" || c === '`') && !textPartStarted()) {
      quote = c
      index++
    } else if (!quote && c === '>' && selector[index + 1] === '>') {
      parts.push(selector.slice(0, index))
      selector = selector.slice(index + 2)
      index = 0
    } else index++
  }
  parts.push(selector)
  return parts
}

/**
 * A selector that does not parse fails the profile when it loads, like a bad
 * redact pattern (#119): a mask that only failed at capture time would publish
 * the screenshot it was supposed to guard. The check follows playwright-core's
 * selector parser for the parts it decides without a page — `>>` parts, engine
 * names, capture parts, quoting and bracketing — and refuses `internal:*`
 * engines, which are not a surface for profiles. Deeper CSS syntax is the
 * browser's to reject at capture.
 */
export function validateMaskSelectors(selectors: readonly string[] | undefined): void {
  for (const selector of selectors ?? []) {
    if (selector.trim() === '')
      throw new RedactionError(`redact mask ${JSON.stringify(selector)} is not a valid Playwright selector (a selector must not be empty)`)
    let captures = 0
    for (const part of maskSelectorParts(selector)) {
      const trimmed = part.trim()
      if (trimmed === '') {
        throw new RedactionError(
          `redact mask ${JSON.stringify(selector)} is not a valid Playwright selector (a part of a >> chain is empty)`,
        )
      }
      let name: string | undefined
      let body: string
      const eqIndex = trimmed.indexOf('=')
      if (eqIndex !== -1 && MASK_ENGINE_NAME.test(trimmed.slice(0, eqIndex).trim())) {
        name = trimmed.slice(0, eqIndex).trim()
        body = trimmed.slice(eqIndex + 1)
      } else if (
        (trimmed.length > 1 && trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.length > 1 && trimmed.startsWith("'") && trimmed.endsWith("'"))
      ) {
        name = 'text'
        body = trimmed
      } else if (/^\(*\/\//.test(trimmed) || trimmed.startsWith('..')) {
        name = 'xpath'
        body = trimmed
      } else {
        name = 'css'
        body = trimmed
      }
      if (name.startsWith('*')) {
        name = name.slice(1)
        captures += 1
      }
      if (name.startsWith('internal:'))
        throw new RedactionError(
          `redact mask ${JSON.stringify(selector)} names the internal engine ${JSON.stringify(name)}, which is not a surface for profiles`,
        )
      if (!MASK_ENGINES.has(name)) {
        throw new RedactionError(
          `redact mask ${JSON.stringify(selector)} names the unknown engine ${JSON.stringify(name)} (known engines: ${[...MASK_ENGINES].join(', ')})`,
        )
      }
      if (body.trim() === '') {
        throw new RedactionError(
          `redact mask ${JSON.stringify(selector)} has an empty ${JSON.stringify(name)} body`,
        )
      }
      if (name === 'css') {
        let quote: string | undefined
        let squares = 0
        let parens = 0
        for (let i = 0; i < body.length; i++) {
          const c = body[i]
          if (c === '\\') {
            i++
            continue
          }
          if (quote !== undefined) {
            if (c === quote) quote = undefined
            continue
          }
          if (c === '"' || c === "'") {
            quote = c
            continue
          }
          if (c === '[') squares++
          else if (c === ']') squares--
          else if (c === '(') parens++
          else if (c === ')') parens--
        }
        if (quote !== undefined) {
          throw new RedactionError(
            `redact mask ${JSON.stringify(selector)} has an unterminated quote in its css part`,
          )
        }
        if (squares !== 0 || parens !== 0) {
          throw new RedactionError(
            `redact mask ${JSON.stringify(selector)} has unbalanced brackets in its css part`,
          )
        }
      }
    }
    if (captures > 1)
      throw new RedactionError(
        `redact mask ${JSON.stringify(selector)} captures more than once (only one part of a >> chain may start with *)`,
      )
  }
}

export class RedactionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RedactionError'
  }
}

/**
 * The rules for a run: the built-in ones first, then the profile's own. In
 * that order a profile value that happens to sit inside a key or a token
 * cannot cut it short of what the built-in rule needs to recognise it.
 *
 * Throws RedactionError for a pattern that does not compile or that matches
 * the empty string. A pattern that matches nothing only in context (`\b`,
 * a lookahead) is not caught here, so its empty matches are left alone.
 */
export function redactionRules(profile?: ProfileRedaction): RedactionRule[] {
  const own: RedactionRule[] = []
  for (const value of profile?.values ?? []) {
    if (value === '') throw new RedactionError('a redact value must not be empty')
    own.push({ name: 'profile value', pattern: new RegExp(escapeRegExp(value), 'g'), replacement: REDACTED })
  }
  for (const source of profile?.patterns ?? []) own.push(profilePattern(source))
  return [...BUILTIN_REDACTION_RULES, ...own]
}

/**
 * Rules that sweep literals the run itself observed: the profile's seeded
 * second-factor secret and every one-time code a mail message carried (#64).
 * They ride alongside the profile's rules wherever evidence is written.
 */
export function valueRules(values: (string | undefined)[]): RedactionRule[] {
  return values
    .filter((value): value is string => value !== undefined && value !== '')
    .map((value) => ({ name: 'run value', pattern: new RegExp(escapeRegExp(value), 'g'), replacement: REDACTED }))
}

// A local part of the usual characters, an @, and a host: bounded, like every
// rule here, because a message body is output of the app under test.
const MAIL_ADDRESS = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}/g

/**
 * What is swept from a message before it becomes evidence (#65): every mail
 * address in its subject and body, and every run of digits shaped like a
 * one-time code, whether or not the check declared a code to extract. They
 * ride beside the run's own rules for message evidence only: a command's
 * output may legitimately print an address or a number.
 */
export function mailEvidenceRules(): RedactionRule[] {
  return [
    { name: 'mail address', pattern: MAIL_ADDRESS, replacement: REDACTED },
    { name: 'one-time code', pattern: new RegExp(DEFAULT_CODE_PATTERN, 'g'), replacement: REDACTED },
  ]
}

function profilePattern(source: string): RedactionRule {
  let pattern: RegExp
  try {
    pattern = new RegExp(source, 'g')
  } catch (error) {
    throw new RedactionError(
      `redact pattern ${JSON.stringify(source)} is not a valid regular expression (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  if (new RegExp(source).test(''))
    throw new RedactionError(`redact pattern ${JSON.stringify(source)} matches the empty string`)
  return { name: 'profile pattern', pattern, replacement: (match) => (match === '' ? match : REDACTED) }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function redactText(text: string, rules: readonly RedactionRule[] = BUILTIN_REDACTION_RULES): string {
  let redacted = text
  for (const rule of rules)
    redacted =
      typeof rule.replacement === 'string'
        ? redacted.replace(rule.pattern, rule.replacement)
        : redacted.replace(rule.pattern, rule.replacement as (match: string, ...groups: string[]) => string)
  return redacted
}

const SECRET_WORDS = new Set([
  'apikey',
  'auth',
  'authorization',
  'credential',
  'credentials',
  'passwd',
  'password',
  'secret',
  'token',
])

// By word, so accessToken and db_password count and author and oauthProvider
// do not.
export function namesSecret(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
  return words.some((word, index) => SECRET_WORDS.has(word) || (word === 'api' && words[index + 1] === 'key'))
}

/**
 * Every string in a JSON value, redacted, and the whole value of any key that
 * names a secret, whatever its type: `{"password": "hunter2"}` has nothing for
 * a text rule to match, since the value alone does not look like one.
 */
export function redactValue<T>(value: T, rules: readonly RedactionRule[] = BUILTIN_REDACTION_RULES): T {
  return redactNode(value, rules) as T
}

function redactNode(value: unknown, rules: readonly RedactionRule[]): unknown {
  if (typeof value === 'string') return redactText(value, rules)
  if (Array.isArray(value)) return value.map((entry) => redactNode(entry, rules))
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        entry !== null && namesSecret(key) ? REDACTED : redactNode(entry, rules),
      ]),
    )
  return value
}

/**
 * The advisory review's free text, redacted (#150): a finding quotes the
 * page, and the page can hold fixture data. Its id, screen and screenshot
 * path are identities and stay as they are.
 */
export function redactAdvisory(advisory: RunAdvisory, rules: readonly RedactionRule[] = BUILTIN_REDACTION_RULES): RunAdvisory {
  return {
    ...advisory,
    ...(advisory.reason === undefined ? {} : { reason: redactText(advisory.reason, rules) }),
    findings: advisory.findings.map((finding) => ({
      ...finding,
      saw: redactText(finding.saw, rules),
      why: redactText(finding.why, rules),
      ...(finding.element === undefined ? {} : { element: redactText(finding.element, rules) }),
    })),
  }
}

// Preserve service and profile ids as elsewhere in a result. An edited image
// reference or digest would name a different build, so mask the entire field.
function redactCompanions(rows: NonNullable<RunResult['companions']>, rules: readonly RedactionRule[]) {
  return rows.map((row) => {
    const swept = { ...row }
    for (const field of ['repository', 'revision', 'image', 'digest'] as const)
      if (redactText(row[field], rules) !== row[field]) swept[field] = REDACTED
    if (swept.revision === REDACTED) swept.image = REDACTED
    return swept
  })
}

// A URL can carry userinfo or a query. Marker values come from the app
// and the job. Preserve structural fields, including comparison and the flag.
function redactTarget(target: RunTarget, rules: readonly RedactionRule[]): RunTarget {
  const swept = { ...target }
  for (const field of ['url', 'name', 'revision', 'expectedRevision', 'dataset', 'expectedDataset'] as const) {
    const value = target[field]
    if (value !== undefined) swept[field] = redactText(value, rules)
  }
  if (target.hosts) swept.hosts = target.hosts.map((host) => redactText(host, rules))
  return swept
}

/** A stack that did not come up (#407): each service's last lines are the application's own output. */
function redactBootFailure(boot: RunBootFailure, rules: readonly RedactionRule[]): RunBootFailure {
  return {
    services: boot.services.map((service) => ({
      ...service,
      ...(service.tail === undefined ? {} : { tail: service.tail.flatMap((line) => redactText(line, rules).split('\n')).slice(-BOOT_TAIL_LINES) }),
    })),
  }
}

/** A stack's egress record (#382): why it was not contained, and why it could not be read, quote what stopped it. */
function redactEgress(egress: RunEgress, rules: readonly RedactionRule[]): RunEgress {
  return {
    ...egress,
    ...(egress.reason === undefined ? {} : { reason: redactText(egress.reason, rules) }),
    ...(egress.unread === undefined ? {} : { unread: redactText(egress.unread, rules) }),
  }
}

/** An artefact a run installed (#75): why its install could not be removed quotes the teardown. */
function redactArtefact(artefact: RunClientArtefact, rules: readonly RedactionRule[]): RunClientArtefact {
  return artefact.leftover === undefined ? artefact : { ...artefact, leftover: redactText(artefact.leftover, rules) }
}

// Keep ids and evidence paths intact. Rewriting an id can detach a
// criterion from its plan and files.
export function redactResult(result: RunResult, rules: readonly RedactionRule[] = BUILTIN_REDACTION_RULES): RunResult {
  return {
    ...result,
    ...(result.environment?.boundary === undefined ? {} : {
      environment: {
        ...result.environment,
        boundary: {
          ...result.environment.boundary,
          ...(result.environment.boundary.observations === undefined ? {} : { observations: redactValue(result.environment.boundary.observations, rules) }),
          ...(result.environment.boundary.refused === undefined ? {} : { refused: redactValue(result.environment.boundary.refused, rules) }),
        },
      },
    }),
    // The client build, both sides' egress and each app's survive judging into
    // the public comment (#487), so their free text is swept like the rest.
    ...(result.client === undefined
      ? {}
      : {
          client: {
            ...result.client,
            ...(result.client.artefact === undefined ? {} : { artefact: redactArtefact(result.client.artefact, rules) }),
            ...(result.client.base === undefined ? {} : { base: redactArtefact(result.client.base, rules) }),
          },
        }),
    ...(result.egress === undefined ? {} : { egress: redactEgress(result.egress, rules) }),
    ...(result.profiles === undefined
      ? {}
      : { profiles: result.profiles.map((profile) => (profile.egress === undefined ? profile : { ...profile, egress: redactEgress(profile.egress, rules) })) }),
    // What the advisory review reported is model text about the page (#150).
    ...(result.advisory === undefined ? {} : { advisory: redactAdvisory(result.advisory, rules) }),
    ...(result.companions === undefined ? {} : { companions: redactCompanions(result.companions, rules) }),
    ...(result.target === undefined ? {} : { target: redactTarget(result.target, rules) }),
    // Why a base side did not run quotes what stopped it (#147), and a stack
    // that did not come up quotes its services' logs (#407).
    ...(result.base === undefined
      ? {}
      : {
          base: {
            ...result.base,
            ...(result.base.reason === undefined ? {} : { reason: redactText(result.base.reason, rules) }),
            ...(result.base.boot === undefined ? {} : { boot: redactBootFailure(result.base.boot, rules) }),
            ...(result.base.egress === undefined ? {} : { egress: redactEgress(result.base.egress, rules) }),
          },
        }),
    ...(result.boot === undefined ? {} : { boot: redactBootFailure(result.boot, rules) }),
    criteria: result.criteria.map((criterion) => ({
      ...criterion,
      // The criterion's words are shown in a public comment (#373).
      ...(criterion.text === undefined ? {} : { text: redactText(criterion.text, rules) }),
      ...('reason' in criterion && typeof criterion.reason === 'string' ? { reason: redactText(criterion.reason, rules) } : {}),
      ...(criterion.base?.reason === undefined ? {} : { base: { ...criterion.base, reason: redactText(criterion.base.reason, rules) } }),
      // The message a mail check read is the app's own text (#65).
      ...(criterion.mail === undefined
        ? {}
        : {
            mail: criterion.mail.map((message) => ({
              check: redactText(message.check, rules),
              from: redactText(message.from, rules),
              subject: redactText(message.subject, rules),
              excerpt: redactText(message.excerpt, rules),
              links: message.links.map((link) => redactText(link, rules)),
              ...(message.address === undefined ? {} : { address: redactText(message.address, rules) }),
              ...(message.to === undefined ? {} : { to: message.to.map((address) => redactText(address, rules)) }),
              ...(message.cc === undefined ? {} : { cc: message.cc.map((address) => redactText(address, rules)) }),
              ...(message.delivery === undefined ? {} : { delivery: redactText(message.delivery, rules) }),
            })),
          }),
      // A repair record quotes element references: free text the snapshot
      // read back, swept like every other reason (#83).
      ...('repairs' in criterion && criterion.repairs !== undefined
        ? {
            repairs: criterion.repairs.map((repair) => ({
              ...repair,
              check: redactText(repair.check, rules),
              reference: redactText(repair.reference, rules),
              ...(repair.repaired === undefined ? {} : { repaired: redactText(repair.repaired, rules) }),
              ...(repair.refusedReason === undefined ? {} : { refusedReason: redactText(repair.refusedReason, rules) }),
            })),
          }
        : {}),
    })),
  }
}

export interface EvidenceRedaction {
  /** Files looked at, relative to the evidence directory. */
  files: string[]
  /** Files that had something redacted. */
  changed: string[]
  /** Images, published as captured: text rules cannot read pixels. */
  images: string[]
}

/**
 * Redact every file under an evidence directory in place, before it is
 * uploaded.
 *
 * Fails closed: a file it cannot vouch for (a binary that is not an image, a
 * symlink, anything not a regular file) throws RedactionError naming it, and
 * the caller must not upload the directory.
 */
export async function redactEvidenceDir(
  dir: string,
  rules: readonly RedactionRule[] = BUILTIN_REDACTION_RULES,
): Promise<EvidenceRedaction> {
  const info = await lstat(dir).catch(() => undefined)
  if (info === undefined || !info.isDirectory())
    throw new RedactionError(`evidence directory ${dir} does not exist or is not a directory`)
  const report: EvidenceRedaction = { files: [], changed: [], images: [] }
  await walk(dir, dir, rules, report)
  return report
}

async function walk(
  root: string,
  dir: string,
  rules: readonly RedactionRule[],
  report: EvidenceRedaction,
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const path = join(dir, entry.name)
    const name = relative(root, path)
    if (entry.isDirectory()) await walk(root, path, rules, report)
    else if (entry.isFile()) await redactFile(path, name, rules, report)
    else throw new RedactionError(`${name} is not a regular file, so redaction cannot vouch for it`)
  }
}

async function redactFile(
  path: string,
  name: string,
  rules: readonly RedactionRule[],
  report: EvidenceRedaction,
): Promise<void> {
  report.files.push(name)
  const bytes = await readFile(path)
  // Text first: anything that reads as text is redacted as text, so a log
  // that happens to open with an image signature is not waved through.
  const text = decodeText(bytes)
  if (text === undefined) {
    if (!isImage(bytes))
      throw new RedactionError(`${name} is neither text nor an image, so redaction cannot read it`)
    report.images.push(name)
    return
  }
  const redacted =
    name === 'result.json'
      ? redactResultText(text, name, rules)
      : name.endsWith('.json')
        ? redactJsonText(text, rules)
        : redactText(text, rules)
  if (redacted === text) return
  await writeFile(path, redacted)
  report.changed.push(name)
}

// The raw document is redacted rather than the parsed result, so a field the
// parser does not know survives the rewrite.
function redactResultText(text: string, name: string, rules: readonly RedactionRule[]): string {
  let raw: { criteria: Array<Record<string, unknown>>; target?: RunTarget; companions?: RunResult['companions'] }
  try {
    loadResult(text)
    raw = JSON.parse(text) as typeof raw
  } catch (error) {
    throw new RedactionError(
      `${name} is not a valid result, so its reasons cannot be told from its ids (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  let changed = false
  if (raw.target !== undefined) {
    const swept = redactTarget(raw.target, rules)
    changed = JSON.stringify(swept) !== JSON.stringify(raw.target)
    raw.target = swept
  }
  if (raw.companions !== undefined) {
    const swept = redactCompanions(raw.companions, rules)
    if (JSON.stringify(swept) !== JSON.stringify(raw.companions)) changed = true
    raw.companions = swept
  }
  for (const criterion of raw.criteria) {
    if (typeof criterion.reason === 'string') {
      const reason = redactText(criterion.reason, rules)
      if (reason !== criterion.reason) changed = true
      criterion.reason = reason
    }
    // Repair records quote the snapshot's own free text, so the standalone
    // result sweep loses their secrets too (#83).
    if (Array.isArray(criterion.repairs))
      for (const repair of criterion.repairs) {
        if (typeof repair !== 'object' || repair === null) continue
        for (const field of ['check', 'reference', 'repaired', 'refusedReason'] as const) {
          const value = repair[field]
          if (typeof value !== 'string') continue
          const redacted = redactText(value, rules)
          if (redacted !== value) changed = true
          repair[field] = redacted
        }
      }
  }
  return changed ? `${JSON.stringify(raw, null, 2)}\n` : text
}

function redactJsonText(text: string, rules: readonly RedactionRule[]): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return redactText(text, rules)
  }
  const redacted = redactValue(parsed, rules)
  // Rewritten only when something changed, so an untouched file keeps its bytes.
  return JSON.stringify(redacted) === JSON.stringify(parsed) ? text : `${JSON.stringify(redacted, null, 2)}\n`
}

const IMAGE_SIGNATURES: Array<{ at: number; bytes: number[] }> = [
  { at: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }, // PNG
  { at: 0, bytes: [0xff, 0xd8, 0xff] }, // JPEG
  { at: 0, bytes: [0x47, 0x49, 0x46, 0x38] }, // GIF8
]
const RIFF = [0x52, 0x49, 0x46, 0x46]
const WEBP = [0x57, 0x45, 0x42, 0x50]

function hasAt(bytes: Buffer, at: number, signature: number[]): boolean {
  return bytes.length >= at + signature.length && signature.every((byte, index) => bytes[at + index] === byte)
}

function isImage(bytes: Buffer): boolean {
  return (
    IMAGE_SIGNATURES.some(({ at, bytes: signature }) => hasAt(bytes, at, signature)) ||
    (hasAt(bytes, 0, RIFF) && hasAt(bytes, 8, WEBP))
  )
}

/**
 * The text a file's bytes read as, or nothing when they are not text: a NUL
 * byte, or bytes that are not valid UTF-8. The evidence sweep vouches for a
 * file by this test, and a run holds a check's captured output to the same
 * one before it saves it (#470), so the two can never disagree.
 */
export function decodeText(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}
