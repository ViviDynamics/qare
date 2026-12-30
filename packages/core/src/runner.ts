import { withoutFixtures } from './target-login.js'
import { EXPLORATION_BRIDGE_ALIAS } from './explore-bridge.js'
export type ToolPolicy = 'none' | 'read-only'

/**
 * The exploration channel (#87): the read-only tool server the sandbox runs
 * beside the application, and where it answers. It rides the request as data,
 * never as the runner's own tool policy, so nare's file tools stay off and
 * nothing that writes files or runs commands crosses the channel.
 */
export interface AgentToolChannel {
  /** The tools the session may call: the read-only exploration allowlist. */
  allowlist: readonly string[]
  /** Where the sandbox's exploration server answers. */
  endpoint: string
}

/**
 * One host MCP server the session may reach (#93), as nare's MCP client
 * reaches it (#399): a Streamable HTTP endpoint the plan step serves, under
 * an alias, with the tools the profile allowed there. The model calls each as
 * `<alias>__<tool>`.
 */
export interface AgentMcpServer {
  /** The name nare addresses the server by: the registered server's own name. */
  alias: string
  /** Where the server's MCP endpoint answers. */
  url: string
  /** The tools the session may call there, by the server's own names. */
  tools: readonly string[]
}

/** The host's registered MCP servers a run may look through (#93). */
export interface AgentMcpChannel {
  servers: readonly AgentMcpServer[]
}

export interface AgentBudget {
  maxOutputTokens: number
}

/**
 * What the planner, the verifier and the UX review may write in one turn (#254). A reasoning
 * model spends this budget thinking before it answers, so the default leaves
 * room for both; a caller with a model that needs more, or allows less, names
 * its own in the environment.
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16384
export const MAX_OUTPUT_TOKENS_ENV = 'QARE_MAX_OUTPUT_TOKENS'

export function outputBudget(env: Record<string, string | undefined> = process.env): AgentBudget {
  const raw = env[MAX_OUTPUT_TOKENS_ENV]?.trim() ?? ''
  if (raw === '') return { maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS }
  const tokens = Number(raw)
  // Digits alone are not enough: a number too long to hold exactly would
  // reach nare rounded, or as Infinity.
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(tokens))
    throw new Error(`${MAX_OUTPUT_TOKENS_ENV} is "${raw}", and the output budget is a whole number of tokens above zero`)
  return { maxOutputTokens: tokens }
}

/**
 * A turn cut off at its budget says what the budget was and what raises it.
 *
 * No colon or equals sign follows a word ending in `tokens` (#260): the
 * secret sweep reads that as a token and its value, and the message is
 * published in a pull request comment, where the word after it was redacted.
 */
export function stopDetail(
  stopReason: AgentStopReason,
  budget: AgentBudget,
  env: Record<string, string | undefined> = process.env,
): string {
  if (stopReason === 'context') return contextDetail(env)
  // nare asked again once, naming the schema error (#545), and the answer
  // still did not satisfy it.
  if (stopReason === 'schema_violation') return 'schema_violation, the answer did not satisfy its schema after nare asked again once naming the error'
  if (stopReason !== 'max_tokens') return stopReason
  return `max_tokens, the turn was cut off at its budget of ${budget.maxOutputTokens} output tokens, which ${MAX_OUTPUT_TOKENS_ENV} raises (max-output-tokens in the pipeline)`
}

/**
 * The window nare measures a turn's context against (#391). nare reads it from
 * this variable, else asks the backend, else assumes 32000; behind an
 * OpenAI-compatible proxy the backend says nothing, so the fallback is what a
 * caller gets unless it names the window. qare passes the variable through
 * untouched and keeps no estimate of its own, so the value it reads here is
 * the one nare was given.
 */
export const CONTEXT_WINDOW_ENV = 'NARE_CONTEXT_WINDOW'
const NARE_FALLBACK_CONTEXT_WINDOW = 32000

function contextDetail(env: Record<string, string | undefined>): string {
  const window = env[CONTEXT_WINDOW_ENV]?.trim() ?? ''
  const raise = 'nare-context-window in the pipeline'
  if (window === '')
    return `context, the turn's context estimate reached the window nare fell back to (the backend's own, else ${NARE_FALLBACK_CONTEXT_WINDOW} tokens) because ${CONTEXT_WINDOW_ENV} was not set, and ${raise} sets the model's real window`
  return `context, the turn's context estimate reached the window of ${window} tokens that ${CONTEXT_WINDOW_ENV} set, which ${raise} raises`
}

export interface AgentRunRequest {
  prompt: string
  system: string
  toolPolicy: ToolPolicy
  outputSchema: string
  budget: AgentBudget
  /** Permit one nare correction for a repeated or truncated reply. */
  correctCutoff?: boolean
  tools?: AgentToolChannel
  /** The host's registered MCP servers (#93), each its own alias in nare's MCP config. */
  mcp?: AgentMcpChannel
  /**
   * Gives up on the run: when it fires, the runner stops waiting and kills
   * whatever it started. For work nothing may wait on forever (#150).
   */
  signal?: AbortSignal
}

export type AgentRunStatus = 'completed' | 'failed'

export type AgentStopReason = 'end_turn' | 'max_tokens' | 'repetition' | 'context' | 'schema_violation' | 'cancelled' | 'error'

export interface AgentUsage {
  inputTokens: number
  outputTokens: number
}

export interface AgentRunResult {
  status: AgentRunStatus
  stopReason: AgentStopReason
  usage: AgentUsage
  output: unknown
  /** What the harness said went wrong, when it said anything. */
  error?: string
  /** The model turns the run took, tool rounds included (#418), when the harness counts them. */
  turns?: number
  /**
   * Every time the harness tried again inside the run (#545): a model request
   * it resent after a passing failure, and an answer it asked for again
   * because it did not satisfy the schema. By class alone, never the
   * provider's words, so the caller can write each one to its log.
   */
  retries?: ModelRetry[]
  /** How the run's model request failed for good (#545), when it did and the harness said. */
  failure?: ModelRequestFailure
}

/**
 * One time the harness tried again inside a run (#545). Transport retries are
 * the harness's own (nare resends a request that failed for a passing reason,
 * with its own budget and backoff), and so is the one schema correction; the
 * caller only reports them.
 */
export type ModelRetry =
  | { kind: 'cutoff'; reason: 'repetition' | 'max_tokens' }
  | {
      kind: 'transport'
      /** nare's class: status, timeout, connection, stream or overloaded. */
      reason: string
      /** The HTTP status the provider answered with, when one arrived. */
      status?: number
      attempt: number
      of: number
      waitSeconds: number
    }
  | {
      kind: 'schema'
      number: number
      /** The rules the answer broke, by code (invalid_json, required, ...). */
      codes: string[]
    }

/** nare's record of a model request that failed for good (#545): an enum, a status and a count. */
export interface ModelRequestFailure {
  reason?: string
  status?: number
  /** Whether it was a passing failure, so the harness's retries ran out; false means it was never retried. */
  transient: boolean
  attempts: number
}

export interface AgentRunner {
  run(request: AgentRunRequest): Promise<AgentRunResult>
}

export class FakeAgentRunnerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FakeAgentRunnerError'
  }
}

export class FakeAgentRunner implements AgentRunner {
  private script: AgentRunResult[]
  private seen: AgentRunRequest[] = []

  constructor(script: AgentRunResult[]) {
    this.script = [...script]
  }

  get requests(): readonly AgentRunRequest[] {
    return this.seen
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    this.seen.push(request)
    if (this.script.length === 0)
      throw new FakeAgentRunnerError(
        'fake runner script is exhausted: every call must be scripted, and nothing falls through to a pass',
      )
    return this.script.shift()!
  }
}

export class NotImplemented extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NotImplemented'
  }
}

/** The nare machine contract this runner is written against (nare docs/contract.md). */
export const NARE_CONTRACT = 4

/** Exit 2 from nare: the run never started, so there is no result line. */
const NEVER_STARTED = 2

/**
 * What a published reason may say about a model call that failed (#469): a
 * fixed class, and never the harness's or the provider's own words. A model
 * proxy's error names the model and can name the proxy, and a reason is
 * published in the pull request comment and the evidence, so on a public
 * repository it would publish deployment details nobody chose to share. The
 * full text is the caller's to keep where the run's log already keeps model
 * output, and nowhere else.
 */
export const MODEL_FAILURES = {
  failed: 'the model call failed',
  stopped: 'the model call was stopped before it answered',
  noAnswer: 'the model call returned no answer',
  unreadable: "the model harness's output could not be read",
  notStarted: 'the model harness could not be started',
  contract: 'the model harness speaks a contract this runner does not read',
  setup: 'the model call could not be set up',
} as const

export type ModelFailureClass = keyof typeof MODEL_FAILURES

/** A failed model call: the fixed reason to publish, and the full text for the log. */
export interface ModelFailure {
  reason: string
  detail?: string
}

export class NareRunnerError extends Error {
  /** Which fixed class a published reason names this failure by (#469). */
  readonly failure: ModelFailureClass

  constructor(message: string, failure: ModelFailureClass = 'failed') {
    super(message)
    this.name = 'NareRunnerError'
    this.failure = failure
  }
}

/**
 * The failure of a model call that threw (#469). A NareRunnerError names its
 * own class; an abort is a call stopped before it answered; anything else is
 * a failed call, with its error class named when that is a plain identifier
 * other than Error, so a bug still shows as one. The message is the detail
 * only, never the reason.
 */
export function modelCallFailure(error: unknown): ModelFailure {
  if (!(error instanceof Error)) return { reason: MODEL_FAILURES.failed, detail: String(error) }
  const detail = `${error.name}: ${error.message}`
  if (error instanceof NareRunnerError) return { reason: MODEL_FAILURES[error.failure], detail }
  if (error.name === 'AbortError') return { reason: MODEL_FAILURES.stopped, detail }
  const named = error.name !== 'Error' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(error.name)
  return { reason: named ? `${MODEL_FAILURES.failed} (${error.name})` : MODEL_FAILURES.failed, detail }
}

/**
 * What a published reason adds after how a run stopped (#469): a run that
 * stopped on an error says the call failed, whatever the harness said about
 * it. The harness's words are the detail, for the log only.
 */
export function stoppedRunFailure(result: Pick<AgentRunResult, 'stopReason' | 'error' | 'failure'>): { suffix: string; detail?: string } {
  const named = result.failure === undefined ? undefined : failureClass(result.failure)
  return {
    suffix: result.stopReason === 'error' ? `: ${MODEL_FAILURES.failed}${named === undefined ? '' : ` (${named})`}` : '',
    ...(result.error === undefined || result.error === '' ? {} : { detail: result.error }),
  }
}

/**
 * The class of a model request that failed for good (#545), from nare's
 * record: the HTTP status or the kind of failure, and whether it was tried
 * again. Only a status code, an enum and a count, so it is safe to publish.
 */
export function failureClass(failure: ModelRequestFailure): string | undefined {
  const what = failure.status !== undefined ? `HTTP ${failure.status}` : failure.reason
  if (what === undefined) return undefined
  if (!failure.transient) return `${what}, not retried`
  return `${what}, after ${failure.attempts} ${failure.attempts === 1 ? 'attempt' : 'attempts'}`
}

/**
 * One log line for each time the harness tried again inside a run (#545),
 * by class: the caller prefixes who asked, and writes them where the run's
 * log keeps model output.
 */
export function modelRetryLines(result: Pick<AgentRunResult, 'retries'>): string[] {
  return (result.retries ?? []).map((retry) => {
    if (retry.kind === 'cutoff') return `nare asked again after a cut-off reply (${retry.reason})`
    if (retry.kind === 'schema')
      return `nare asked again for an answer that did not satisfy the schema (correction ${retry.number}: ${retry.codes.join(', ') || 'no code given'})`
    const what = retry.status !== undefined ? `HTTP ${retry.status}` : retry.reason
    return `nare resent the model request after a passing failure (${what}), retry ${retry.attempt} of ${retry.of} after ${retry.waitSeconds}s`
  })
}

/** A word nare uses as a class: lower case letters and underscores, short. Anything else is not a class. */
const CLASS_WORD = /^[a-z][a-z_]{0,39}$/

function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * A retry from one of nare's progress events (#545), or none. Only the class
 * is read: the event's text and its `error` carry the provider's own words
 * (#469), which stay out of everything qare writes from here.
 */
function retryOf(event: { detail?: unknown }): ModelRetry | undefined {
  const detail = event.detail
  if (typeof detail !== 'object' || detail === null) return undefined
  const { retry, schema_correction: correction, errors, cutoff } = detail as Record<string, unknown>
  if (typeof cutoff === 'object' && cutoff !== null) {
    const { corrected, kind } = cutoff as Record<string, unknown>
    if (corrected === true && (kind === 'max_tokens' || kind === 'repetition')) return { kind: 'cutoff', reason: kind }
  }
  if (typeof retry === 'object' && retry !== null) {
    const r = retry as Record<string, unknown>
    const attempt = count(r.attempt)
    const of = count(r.retries)
    const status = httpStatus(r.status)
    const wait = typeof r.wait === 'number' && Number.isFinite(r.wait) && r.wait >= 0 ? r.wait : undefined
    if (typeof r.reason !== 'string' || !CLASS_WORD.test(r.reason) || attempt === undefined || of === undefined || wait === undefined) return undefined
    return { kind: 'transport', reason: r.reason, ...(status === undefined ? {} : { status }), attempt, of, waitSeconds: wait }
  }
  if (typeof correction === 'object' && correction !== null) {
    const number = count((correction as Record<string, unknown>).number)
    if (number === undefined) return undefined
    const codes = Array.isArray(errors)
      ? [...new Set(errors.map((error) => (typeof error === 'object' && error !== null ? (error as Record<string, unknown>).code : undefined)).filter((code): code is string => typeof code === 'string' && CLASS_WORD.test(code)))]
      : []
    return { kind: 'schema', number, codes }
  }
  return undefined
}

/** nare's failure record on a result line (#545), or none when it is absent or not the shape nare documents. */
function failureOf(value: unknown): ModelRequestFailure | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const f = value as Record<string, unknown>
  const attempts = count(f.attempts)
  if (typeof f.transient !== 'boolean' || attempts === undefined) return undefined
  const status = httpStatus(f.status)
  const reason = typeof f.reason === 'string' && CLASS_WORD.test(f.reason) ? f.reason : undefined
  return { ...(reason === undefined ? {} : { reason }), ...(status === undefined ? {} : { status }), transient: f.transient, attempts }
}

export interface NareAgentRunnerOptions {
  /** The nare executable. Defaults to `nare` on PATH. */
  binary?: string
  /** Working directory for the run. Defaults to the current one. */
  cwd?: string
  /** Confine nare's file tools to this directory (nare's `--root`). */
  root?: string
  /** Extra environment for the child, merged over the current one. */
  env?: Record<string, string>
  /**
   * Declare that the model takes PNG and JPEG input (nare's `--image-input`,
   * #439), so `read` hands a screenshot over as an image. nare does not guess
   * a model's capability, and a text-only model declared capable errors, so
   * this is only ever the caller's own declaration.
   */
  imageInput?: boolean
}

/** nare's terminal stop reasons, narrowed to the ones this interface names. */
const STOP_REASONS: Record<string, AgentStopReason> = {
  end_turn: 'end_turn',
  tool_use: 'end_turn',
  stop_sequence: 'end_turn',
  max_tokens: 'max_tokens',
  repetition: 'repetition',
  // An answer that still failed its schema after nare asked again once (#545).
  schema_violation: 'schema_violation',
  // The context estimate reached the window after elision (#391): a limit the
  // caller sets, so it is kept apart from error.
  context: 'context',
}

interface NareEvent {
  type: string
  text: string
  detail?: unknown
}

interface NareResult {
  type: string
  status: string
  stop_reason: string | null
  usage: { input: number; output: number }
  turns?: number
  output: unknown
  contract: number
  error: string | null
  questions: string[]
  failure?: unknown
}

function toolFlag(policy: ToolPolicy): string {
  // read-only is nare's `read` tool alone: no write, no edit, no bash, and no
  // ask, because a blocked run is a failure here rather than a conversation.
  return policy === 'read-only' ? 'read' : 'none'
}

/**
 * Every channel reaches nare through its own MCP client (#377, #399), so no
 * channel rides the environment. The variables qare once set for them are
 * cleared here, so a stale one in the ambient environment says nothing to
 * anyone.
 */
function childEnv(over: Record<string, string> | undefined): Record<string, string | undefined> {
  const env = withoutFixtures({ ...process.env, ...over })
  delete env.QARE_EXPLORATION_TOOLS
  delete env.QARE_EXPLORATION_ENDPOINT
  delete env.QARE_MCP_TOOLS
  delete env.QARE_MCP_ENDPOINT
  return env
}

/**
 * The MCP config and the allowlist a run's channels come to (#377, #399):
 * the exploration bridge under its alias, each host server under its own,
 * and every tool the session may call, named the way nare names it. A
 * channel that would hand nare an alias twice, or a server with nothing on
 * it, is refused here, before anything starts.
 */
function channelConfig(request: AgentRunRequest): { config: Record<string, { url: string }>; tools: string[] } | undefined {
  if (request.tools === undefined && request.mcp === undefined) return undefined
  const config: Record<string, { url: string }> = {}
  const tools: string[] = []
  const add = (alias: string, url: string, names: readonly string[]): void => {
    if (Object.hasOwn(config, alias))
      throw new NareRunnerError(`the run's channels name the MCP alias ${JSON.stringify(alias)} twice, so one of them would be unreachable`, 'setup')
    if (names.length === 0)
      throw new NareRunnerError(`the MCP server ${JSON.stringify(alias)} carries no tools, so there would be nothing on it to call`, 'setup')
    config[alias] = { url }
    for (const name of names) tools.push(`${alias}__${name}`)
  }
  if (request.tools !== undefined) add(EXPLORATION_BRIDGE_ALIAS, request.tools.endpoint, request.tools.allowlist)
  if (request.mcp !== undefined) {
    if (request.mcp.servers.length === 0)
      throw new NareRunnerError('the host MCP channel names no servers, so there would be nothing on it to call', 'setup')
    for (const server of request.mcp.servers) add(server.alias, server.url, server.tools)
  }
  return { config, tools }
}

/**
 * Model access through nare (qare #34), the constitution's single seam.
 *
 * nare is a separate process. This runner hands it flags, reads its typed JSONL
 * and its exit code, and parses no prose: the final `result` line carries the
 * status, stop reason, usage and the schema-validated output.
 *
 * Everything that is not a completed run fails closed. A blocked run (nare's
 * `ask`) is a failure here and not a question relayed onward: qare's verifier
 * has nobody to ask, and an unanswered question must never read as an answer.
 */
export class NareAgentRunner implements AgentRunner {
  private readonly options: NareAgentRunnerOptions

  constructor(options: NareAgentRunnerOptions = {}) {
    this.options = options
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    // mkdtemp makes the directory 0700, so the files below are this run's
    // alone, and the finally removes them however the run ends.
    const workDir = await mkdtemp(join(tmpdir(), 'qare-nare-'))
    try {
      // The prompt travels by file (#401), never as an argument: an argument
      // is capped at 128 KiB on Linux, and a diff is often larger. nare reads
      // the file as UTF-8, every byte kept.
      // What still bounds a prompt is the model's context window (#391):
      // NARE_CONTEXT_WINDOW, which nare measures each turn against and stops
      // at with stop reason context.
      const promptPath = join(workDir, 'prompt.txt')
      await writeFile(promptPath, request.prompt, { encoding: 'utf8', mode: 0o600 })
      const argv = ['run', '--prompt-file', promptPath, '--yes', '--jsonl', '--contract', String(NARE_CONTRACT)]
      const channels = channelConfig(request)
      if (channels === undefined) argv.push('--tools', toolFlag(request.toolPolicy))
      else {
        // The channels reach the session through nare's own MCP client
        // (#377, #399): the exploration bridge and each host server as one
        // Streamable HTTP server under its alias, and an allowlist of their
        // tools alone in place of the run's policy, so the session can call
        // the channels and nothing else. --tools is always named beside the
        // config: left unset, nare offers every tool every configured server
        // lists.
        const configPath = join(workDir, 'mcp.json')
        await writeFile(configPath, JSON.stringify(channels.config), { encoding: 'utf8', mode: 0o600 })
        argv.push('--mcp-config', configPath)
        argv.push('--tools', channels.tools.join(','))
      }
      // qare owns the persona, including an empty one. nare (since contract 2) adds
      // a default coding-agent prompt when read tools are enabled.
      argv.push('--system', request.system)
      if (request.budget.maxOutputTokens > 0) argv.push('--max-tokens', String(request.budget.maxOutputTokens))
      // The planner owns its compact retry. Only the verifier's original
      // single-criterion turn opts into a correction inside nare (#565).
      argv.push('--max-cutoffs', request.correctCutoff ? '1' : '0')
      // An answer that does not satisfy the schema (two JSON documents, a
      // missing field) is asked for again once, naming the error, and then
      // ends the run as schema_violation (#545). nare's own default today,
      // named so a change of default cannot change how often qare asks.
      if (request.outputSchema) argv.push('--max-corrections', '1')
      if (this.options.root) argv.push('--root', this.options.root)
      if (this.options.imageInput === true) argv.push('--image-input')
      if (request.outputSchema) {
        const schemaPath = join(workDir, 'schema.json')
        await writeFile(schemaPath, request.outputSchema, 'utf8')
        argv.push('--schema', schemaPath)
      }
      const { code, stdout } = await this.spawn(argv, request.signal)
      return this.readOutcome(code, stdout)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  }

  private async spawn(
    argv: string[],
    signal?: AbortSignal,
  ): Promise<{ code: number; stdout: string }> {
    const { spawn } = await import('node:child_process')
    const binary = this.options.binary ?? 'nare'
    return await new Promise((resolve, reject) => {
      const child = spawn(binary, argv, {
        cwd: this.options.cwd,
        env: childEnv(this.options.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        // An aborted run kills the process: node sends it SIGTERM and reports
        // the abort as the spawn's error, which rejects below.
        ...(signal === undefined ? {} : { signal }),
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => (stdout += String(chunk)))
      child.stderr.on('data', (chunk) => (stderr += String(chunk)))
      child.on('error', (error) =>
        reject(new NareRunnerError(`could not run nare (${binary}): ${error.message}`, error.name === 'AbortError' ? 'stopped' : 'notStarted')),
      )
      child.on('close', (code) => {
        if (code === NEVER_STARTED) {
          reject(
            new NareRunnerError(
              `nare exited 2: the run never started, so nothing was judged. ${stderr.trim() || 'no reason on stderr'}`,
              'notStarted',
            ),
          )
          return
        }
        resolve({ code: code ?? 1, stdout })
      })
    })
  }

  private readOutcome(code: number, stdout: string): AgentRunResult {
    const lines = stdout
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        try {
          return JSON.parse(line) as NareEvent | NareResult
        } catch {
          // A run killed mid-write, or anything that put a stray line on
          // stdout. Failing closed means the caller sees this as nare's
          // outcome being unreadable, not as a parser error from a parser it
          // never called.
          throw new NareRunnerError(
            `nare wrote a line that is not JSON, so its output cannot be read as an outcome: ${line.slice(0, 120)}`,
            'unreadable',
          )
        }
      })
    const last = lines.length > 0 ? (lines[lines.length - 1] as NareResult) : undefined
    if (!last || last.type !== 'result') {
      throw new NareRunnerError(
        `nare exited ${code} without a result line; its output cannot be read as an outcome`,
        'noAnswer',
      )
    }
    if (last.contract !== NARE_CONTRACT) {
      throw new NareRunnerError(
        `nare speaks contract ${last.contract} and this runner reads ${NARE_CONTRACT}; refusing to parse shapes it does not define`,
        'contract',
      )
    }
    // The answer qare's parsers consume is a JSON STRING, so a schema-
    // constrained run returns nare's own parsed object re-serialised rather
    // than the raw text. A real model fences its JSON: nare's validator sees
    // through the fence and reports done, but JSON.parse on the fenced text
    // throws, and the verifier would then silently find nothing.
    //
    // Without a schema there is nothing parsed to return, so the text stands
    // as it came.
    const text = lines
      .filter((line): line is NareEvent => line.type === 'output')
      .map((event) => event.text)
      .pop()
    const answer =
      last.output === null || last.output === undefined ? text : JSON.stringify(last.output)

    // Only a completed run yields an answer. blocked and error both fail
    // closed, and a stop reason outside the mapped set is reported as an error
    // rather than flattened into end_turn, which would read as finished.
    const retries = lines
      .filter((line): line is NareEvent => line.type === 'progress')
      .map(retryOf)
      .filter((retry): retry is ModelRetry => retry !== undefined)
    const completed = last.status === 'done'
    const failure = completed ? undefined : failureOf(last.failure)
    if (completed && answer === undefined) {
      // nare emits an output event on every done run, so a done result without
      // one means the contract was broken. Reporting completed with no answer
      // would hand the caller a pass carrying nothing.
      throw new NareRunnerError(
        'nare reported a completed run carrying neither an output event nor a parsed object, so there is no answer to read',
        'noAnswer',
      )
    }
    return {
      status: completed ? 'completed' : 'failed',
      stopReason: STOP_REASONS[last.stop_reason ?? ''] ?? 'error',
      usage: { inputTokens: last.usage.input, outputTokens: last.usage.output },
      output: completed ? answer : undefined,
      // Carried through rather than dropped: "stop reason error" sent one
      // caller to reproduce a run by hand to learn the proxy had returned
      // HTTP 524. The reason nare already knows belongs in the result.
      ...(completed || !last.error ? {} : { error: last.error }),
      ...(typeof last.turns === 'number' && Number.isSafeInteger(last.turns) && last.turns >= 0 ? { turns: last.turns } : {}),
      ...(retries.length === 0 ? {} : { retries }),
      ...(failure === undefined ? {} : { failure }),
    }
  }
}
