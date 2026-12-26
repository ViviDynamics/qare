import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { FileLedgerStore, loadProfile, loadResult, loginSecrets, mainPassesPath, parseFleetConfig, parseMainPasses, redactionRules, RUN_VERDICTS, valueRules, VERSION, type DismissedFinding, type MainPasses } from '@qare/core'
import { GitHubClient, GitHubClientError } from './github.js'
import { GitHubQaAssetsPusher, QA_ASSETS_BRANCH } from './qa-assets.js'
import { fileRefusalStubs, GitHubStubIssuePoster } from './stub-issues.js'
import { requeueUnblocked, stubDiffArgs, stubKeysFromDiffText } from './requeue.js'
import { GitHubEvidencePoster, attemptMarker, loadPlannerDiffExcluded, postEvidence } from './post-evidence.js'
import { deliverIngest, IngestDeliveryError } from './ingest-deliver.js'
import { loadQuestions, postQuestions } from './post-questions.js'
import { parseSweepPayload, publishSweep } from './sweep-report.js'
import { reportPipelineFailure } from './report-failure.js'
import { carryOutAdvisoryReplies, readAdvisoryContext } from './advisory-replies.js'
import { MAX_NEW_ISSUES, publishMainFindings, type MainFindingAction } from './main-findings.js'
import { buildFleetReport, publishFleetReport } from './fleet-report.js'
// The GitHub client and the stub issue poster, for `qare init --file-issues`
// (#146): the CLI files a stub issue the way the pipeline does.
export { GitHubClient, GitHubClientError } from './github.js'
// Who qare posts as (#61): the interface, its three implementations, and the
// resolution that picks one from what the install configured.
export {
  ACTIONS_LOGIN,
  ACTIONS_TOKEN_ENV,
  APP_ID_ENV,
  APP_PRIVATE_KEY_ENV,
  APP_SLUG_ENV,
  APP_TOKEN_EXPIRES_AT_ENV,
  APP_TOKEN_ENV,
  PERSONAL_TOKEN_ENV,
  ActionsTokenIdentity,
  AppInstallationIdentity,
  MintedAppIdentity,
  TokenIdentity,
  resolveIdentity,
} from './identity.js'
export type { GitHubIdentity, IdentityOptions } from './identity.js'
export { GitHubStubIssuePoster } from './stub-issues.js'

export interface Writer {
  write(chunk: string): void
}

const execFileAsync = promisify(execFile)

export function entry(out: Writer = process.stdout): void {
  out.write(`@qare/action ${VERSION}\n`)
}

export async function main(argv: string[], out: Writer = process.stdout, err: Writer = process.stderr): Promise<number> {
  const [command, ...rest] = argv
  try {
    if (command === 'stub-issues') return await stubIssuesCommand(rest, out)
    if (command === 'requeue') return await requeueCommand(rest, out)
    if (command === 'post-evidence') return await postEvidenceCommand(rest, out)
    if (command === 'ingest-deliver') return await ingestDeliverCommand(rest, out)
    if (command === 'post-questions') return await postQuestionsCommand(rest, out)
    if (command === 'sweep-report') return await sweepReportCommand(rest, out)
    if (command === 'report-failure') return await reportFailureCommand(rest, out)
    if (command === 'report-skip') return await reportSkipCommand(rest, out)
    if (command === 'advisory-context') return await advisoryContextCommand(rest, out)
    if (command === 'advisory-replies') return await advisoryRepliesCommand(rest, out)
    if (command === 'main-findings') return await mainFindingsCommand(rest, out)
    if (command === 'fleet-report') return await fleetReportCommand(rest, out)
  } catch (error) {
    err.write(error instanceof Error ? `${error.name}: ${error.message}\n` : `${String(error)}\n`)
    return 1
  }
  entry(out)
  if (command !== undefined) {
    err.write(`unknown command ${JSON.stringify(command)}: qare-action understands "stub-issues", "requeue", "post-evidence", "ingest-deliver", "post-questions", "sweep-report", "report-failure", "report-skip", "advisory-context", "advisory-replies", "main-findings" and "fleet-report"\n`)
    return 1
  }
  return 0
}

function stubIssuesCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  return runStubIssues({
    resultPath: flags.string('result'),
    pr: flags.number('pr'),
    repository: flags.string('repository'),
    apiRoot: flags.string('api-root'),
    tokenEnv: flags.string('token-env'),
  }).then((filed) => {
    if (filed === undefined) {
      out.write('verdict is not refused: no stub issues to file\n')
      return 0
    }
    for (const item of filed) out.write(`filed stub issue #${item.issue} for ${item.key}\n`)
    return 0
  })
}

async function runStubIssues(
  opts: { resultPath: string | undefined; pr: number | undefined; repository?: string | undefined; apiRoot?: string | undefined; tokenEnv?: string | undefined },
): Promise<Array<{ key: string; issue: number }> | undefined> {
  if (opts.resultPath === undefined || opts.resultPath === '') {
    throw new GitHubClientError('qare-action stub-issues needs --result <path to result.json>')
  }
  if (opts.pr === undefined || !Number.isInteger(opts.pr) || opts.pr <= 0) {
    throw new GitHubClientError('qare-action stub-issues needs --pr <pull request number>')
  }
  const text = await readFile(opts.resultPath, 'utf8')
  const result = loadResult(text)
  if (result.verdict !== 'refused') return undefined
  const client = new GitHubClient({ repository: opts.repository, apiRoot: opts.apiRoot, tokenEnv: opts.tokenEnv })
  return fileRefusalStubs(new GitHubStubIssuePoster(client), result, opts.pr)
}

/**
 * `ingest-deliver`: carry an ingest payload to GitHub (#37). The proposal
 * becomes a pull request against the base branch for a human to apply, and
 * every uncheckable criterion gets its one comment, never repeated. A payload
 * built on a ledger that has since moved is refused here, so the proposal can
 * not silently drop a rule that moved in between.
 */
async function ingestDeliverCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  const proposalPath = flags.string('proposal')
  const base = flags.string('base')
  if (proposalPath === undefined) throw new IngestDeliveryError('qare-action ingest-deliver needs --proposal <path to ingest-proposal.json>')
  if (base === undefined) throw new IngestDeliveryError('qare-action ingest-deliver needs --base <branch the pull request targets>')
  const delivery = await deliverIngest({
    proposalPath,
    ...(flags.string('comments') === undefined ? {} : { commentsPath: flags.string('comments') }),
    base,
    client: new GitHubClient({
      repository: flags.string('repository'),
      apiRoot: flags.string('api-root'),
      tokenEnv: flags.string('token-env'),
    }),
  })
  out.write(
    delivery.alreadyProposed
      ? 'proposal already open as a pull request; nothing new to open\n'
      : `opened pull request #${delivery.pull.number} against ${base}${delivery.pull.htmlUrl === undefined ? '' : `: ${delivery.pull.htmlUrl}`}\n`,
  )
  for (const issue of delivery.postedComments) out.write(`commented once on #${issue}\n`)
  for (const issue of delivery.skippedComments) out.write(`#${issue} already carries the comment; left alone\n`)
  return 0
}

async function postEvidenceCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  const resultPath = flags.string('result')
  const pr = flags.number('pr')
  const headSha = flags.string('sha')
  if (resultPath === undefined || resultPath === '')
    throw new GitHubClientError('qare-action post-evidence needs --result <path to judged-result.json>')
  if (pr === undefined) throw new GitHubClientError('qare-action post-evidence needs --pr <pull request number>')
  if (headSha === undefined) throw new GitHubClientError('qare-action post-evidence needs --sha <head commit>')
  // An empty value is what a workflow expression gives when no artifact was
  // uploaded; it means no link, never a link to nothing.
  const artifactUrl = flags.string('artifact-url') || undefined
  if (artifactUrl !== undefined && !/^https:\/\/[^\s<>]+$/.test(artifactUrl))
    throw new GitHubClientError(`--artifact-url must be an https URL (got ${JSON.stringify(artifactUrl)})`)
  // How a blocked verdict's check run reads (#380): neutral unless the caller
  // opted in to failing it. Any other value is refused before anything is
  // posted, so a misspelt opt-in never quietly gates nothing.
  const blockedFlag = flags.string('blocked-conclusion')
  if (blockedFlag !== undefined && blockedFlag !== 'neutral' && blockedFlag !== 'failure')
    throw new GitHubClientError(`--blocked-conclusion is neutral or failure (got ${JSON.stringify(blockedFlag)})`)
  // What the planner's copy of the diff left out (#380), as collect recorded it.
  const excludedPath = flags.string('planner-diff-excluded') || undefined
  const plannerDiffExcluded = excludedPath === undefined ? undefined : loadPlannerDiffExcluded(await readFile(excludedPath, 'utf8'))
  const result = loadResult(await readFile(resultPath, 'utf8'))
  const client = new GitHubClient({
    repository: flags.string('repository'),
    apiRoot: flags.string('api-root'),
    tokenEnv: flags.string('token-env'),
  })
  // A replay can carry an old body even when its head is still current.
  // Standalone callers without a GitHub event retain the original interface.
  const body = process.env.QARE_PR_BODY
  const summaryPath = flags.string('report-summary') || undefined
  if (body !== undefined && !(await client.pullMatches(pr, headSha, body))) {
    const message = 'The pull request changed or closed. No verdict published.\n'
    out.write(message)
    if (summaryPath) await writeFile(summaryPath, `## QARE run superseded\n\n${message}`, 'utf8')
    return 0
  }
  const marker = body === undefined ? undefined : attemptMarker(Number(process.env.GITHUB_RUN_ID), Number(process.env.GITHUB_RUN_ATTEMPT))
  // The sticky comment is found by its author, so the author is whoever this
  // run posts as (#61): the App's bot, the token's user, or the Actions bot.
  const author = flags.string('author') || (await client.identity.login())
  // Screenshots are pushed to qa-assets only when the evidence directory the
  // judge downloaded is named; without it the comment links to the artifact
  // alone, which is still where everything else lives.
  const evidenceDir = flags.string('evidence') || undefined
  const push =
    evidenceDir === undefined ? undefined : new GitHubQaAssetsPusher(client, headSha, { branch: flags.string('branch') })
  // The run's metrics record (#51) rides to the qa-assets branch when its file
  // is named, whether or not there were screenshots to push. It is data the
  // pilot reads later, so a store it could not reach is named and left
  // behind, never fatal: metrics describe runs, they do not gate them.
  const metricsPath = flags.string('metrics') || undefined
  if (metricsPath !== undefined) {
    try {
      const record: unknown = JSON.parse(await readFile(metricsPath, 'utf8'))
      await new GitHubQaAssetsPusher(client, headSha, { branch: flags.string('branch') }).pushMetrics(record)
      out.write(`pushed the run's metrics record to ${flags.string('branch') ?? 'qa-assets'}\n`)
    } catch (error) {
      out.write(`metrics record not pushed (${error instanceof Error ? error.message : String(error)}); the verdict does not depend on it\n`)
    }
  }
  // The conflicts the pull request itself introduces are asked in this very
  // comment, where its author is already notified (#41). The questions file
  // is optional: a run with nothing open renders exactly as it did before.
  const questionsPath = flags.string('questions') || undefined
  const questions = questionsPath === undefined ? [] : loadQuestions(await readFile(questionsPath, 'utf8'))
  const riding = questions.filter((question) => question.source.kind === 'pull-request')
  const dismissedPath = flags.string('dismissed')
  let dismissed: DismissedFinding[] = []
  if (dismissedPath) {
    const data: unknown = JSON.parse(await readFile(dismissedPath, 'utf8'))
    if (typeof data !== 'object' || data === null || !('dismissed' in data) || !Array.isArray(data.dismissed) ||
        !data.dismissed.every((entry: unknown) => typeof entry === 'object' && entry !== null && ['id', 'screen', 'category', 'saw'].every((key) => typeof (entry as Record<string, unknown>)[key] === 'string'))) {
      throw new GitHubClientError('unread advisory dismissal context for publishing')
    }
    dismissed = data.dismissed as DismissedFinding[]
  }
  // The report for the run page (#472), written where the workflow step reads it.
  await postEvidence(new GitHubEvidencePoster(client, pr, headSha, author, marker), result, {
    artifactUrl,
    // A blocked run stays green (#476), so it says so on the run: the step
    // that runs this reads the line as a warning annotation.
    annotate: (line: string) => out.write(`${line}\n`),
    // A summary that cannot be written is said, and never stops the check run.
    ...(summaryPath === undefined
      ? {}
      : {
          writeSummary: async (markdown: string) => {
            try {
              await writeFile(summaryPath, markdown, 'utf8')
            } catch (error) {
              out.write(`the report summary was not written (${error instanceof Error ? error.message : String(error)}); the verdict is posted either way\n`)
            }
          },
        }),
    push,
    evidenceDir,
    questions: riding,
    dismissed,
    ...(blockedFlag === undefined ? {} : { blockedConclusion: blockedFlag }),
    ...(plannerDiffExcluded === undefined ? {} : { plannerDiffExcluded }),
  })
  out.write(`posted verdict ${result.verdict} on pull request #${pr} at ${headSha.slice(0, 12)}\n`)
  if (result.verdict === 'blocked') out.write(`blocked verdict posted as check run ${blockedFlag === 'failure' ? 'failure' : 'neutral'}\n`)
  if (riding.length > 0) out.write(`asked ${riding.length} question(s) in the evidence comment\n`)
  return 0
}

/** Only an explicit, successful empty collection may request this notice. */
async function reportSkipCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  const pr = flags.number('pr')
  const sha = flags.string('sha')
  const body = process.env.QARE_PR_BODY
  if (pr === undefined || sha === undefined || body === undefined)
    throw new GitHubClientError('qare-action report-skip needs --pr, --sha and QARE_PR_BODY')
  const client = new GitHubClient({ repository: flags.string('repository'), apiRoot: flags.string('api-root'), tokenEnv: flags.string('token-env') })
  const poster = new GitHubEvidencePoster(client, pr, sha, await client.identity.login())
  // Paths improve the draft but are optional. Recheck the head and body
  // after this read so an edit during collection supersedes the notice.
  const files = await client.listPullFiles(pr, 100).catch(() => [])
  if (!(await client.pullMatches(pr, sha, body))) {
    out.write('The pull request changed or closed. No skip notice posted.\n')
    return 0
  }
  // A skip has no verdict. Never replace a failing check with a neutral one.
  await poster.postSkip(body, files)
  out.write('Posted the missing criteria notice on the pull request.\n')
  return 0
}

/**
 * `qare-action report-failure`: the pipeline failed and published no verdict
 * (#203). Read the run's jobs, and when one failed, post on the pull request
 * that no criterion was evaluated, naming the job and step, so a failure in
 * qare or its runner is never read as the project failing its criteria.
 */
async function reportFailureCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  const runId = flags.number('run-id')
  const pr = flags.number('pr')
  const headSha = flags.string('sha')
  if (runId === undefined || runId <= 0) throw new GitHubClientError('qare-action report-failure needs --run-id <workflow run id>')
  if (pr === undefined) throw new GitHubClientError('qare-action report-failure needs --pr <pull request number>')
  if (headSha === undefined) throw new GitHubClientError('qare-action report-failure needs --sha <head commit>')
  const attempt = flags.number('attempt') ?? 1
  if (attempt <= 0) throw new GitHubClientError(`--attempt must be a positive integer (got ${attempt})`)
  const runUrl = flags.string('run-url') || undefined
  if (runUrl !== undefined && !/^https:\/\/[^\s<>`]+$/.test(runUrl))
    throw new GitHubClientError(`--run-url must be an https URL (got ${JSON.stringify(runUrl)})`)
  // Execute's verdict output, passed as is: empty when it recorded none.
  const recordedVerdict = flags.string('recorded-verdict') || undefined
  if (recordedVerdict !== undefined && !(RUN_VERDICTS as readonly string[]).includes(recordedVerdict))
    throw new GitHubClientError(
      `--recorded-verdict must be a run verdict (${RUN_VERDICTS.join(', ')}) or empty (got ${JSON.stringify(recordedVerdict)})`,
    )
  const client = new GitHubClient({
    repository: flags.string('repository'),
    apiRoot: flags.string('api-root'),
    tokenEnv: flags.string('token-env'),
  })
  const author = flags.string('author') || (await client.identity.login())
  const body = process.env.QARE_PR_BODY
  if (body !== undefined && !(await client.pullMatches(pr, headSha, body))) {
    out.write('The pull request changed or closed. No failure report posted.\n')
    return 0
  }
  const poster = new GitHubEvidencePoster(client, pr, headSha, author)
  const outcome = await reportPipelineFailure(client, poster, {
    matchAttempt: body !== undefined,
    id: runId,
    attempt,
    pr,
    headSha,
    author,
    url: runUrl,
    recordedVerdict,
    // The workflow's pipeline job ids: jobs outside them (one gated on push,
    // the report job itself) are neither the failure nor skipped by it.
    pipeline: flags.list('pipeline'),
    // The id of the job asking, which is still running: the calling job it
    // is listed under is the one whose jobs are this pipeline's (#145).
    reporter: flags.string('reporter'),
  })
  if (outcome.kind === 'nothing-failed') {
    out.write(`no job in run ${runId} failed: nothing to report\n`)
    return 0
  }
  if (outcome.kind === 'verdict-kept') {
    out.write(`a verdict for ${headSha.slice(0, 12)} is already on pull request #${pr}; left it in place\n`)
    return 0
  }
  const { failure } = outcome
  const where = failure.step === undefined ? failure.job : `${failure.job} failing at ${failure.step}`
  const side = recordedVerdict === undefined ? 'not evaluated' : `verdict ${recordedVerdict} not published`
  out.write(`reported ${where} on pull request #${pr} at ${headSha.slice(0, 12)}: ${side}, qare or environment failure\n`)
  return 0
}

/** Read previously recorded dismissals using the configured posting identity. GET only. */
async function advisoryContextCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  const pr = flags.number('pr')
  const outPath = flags.string('out')
  if (pr === undefined || pr <= 0 || !outPath) throw new GitHubClientError('qare-action advisory-context needs --pr <pull request number> and --out <path>')
  const client = new GitHubClient({ repository: flags.string('repository'), apiRoot: flags.string('api-root'), tokenEnv: flags.string('token-env') })
  const author = await client.identity.login()
  const context = readAdvisoryContext(await client.listIssueComments(pr), author)
  await writeFile(outPath, `${JSON.stringify({ dismissed: [...context.dismissed.values()] }, null, 2)}\n`, 'utf8')
  out.write(`read ${context.dismissed.size} recorded advisory dismissal(s) on pull request #${pr}\n`)
  return 0
}

/**
 * `qare-action advisory-replies`: carry out the replies people made to the
 * advisory findings on a pull request (#150). `/qa-dismiss <id>` is recorded,
 * `/qa-promote <id>` files the finding as an issue, each once. `--out` writes
 * the findings that stand dismissed, which judge hands the reviewer of the
 * next run so they are not raised again.
 */
async function advisoryRepliesCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  const pr = flags.number('pr')
  if (pr === undefined || pr <= 0) throw new GitHubClientError('qare-action advisory-replies needs --pr <pull request number>')
  const client = new GitHubClient({
    repository: flags.string('repository'),
    apiRoot: flags.string('api-root'),
    tokenEnv: flags.string('token-env'),
  })
  // Findings and records are read from this identity's own comments, as the
  // sticky evidence comment is found (#61).
  const author = flags.string('author') || (await client.identity.login())
  const replies = await carryOutAdvisoryReplies(client, pr, author)
  const outPath = flags.string('out')
  if (outPath !== undefined && outPath !== '')
    await writeFile(outPath, `${JSON.stringify({ dismissed: replies.dismissed }, null, 2)}\n`, 'utf8')
  out.write(`carried out ${replies.answered} advisory reply(ies) on pull request #${pr}: ${replies.dismissed.length} dismissed finding(s) stand\n`)
  for (const entry of replies.promoted) out.write(`filed advisory finding ${entry.id} as #${entry.issue}\n`)
  return 0
}

/**
 * `qare-action main-findings`: file what a run on `main` found (#154). A run
 * there has no pull request to comment on, so a failed criterion becomes an
 * issue, found again by its marker: opened once, commented on while it still
 * fails, reopened when a person closed it too early, closed when a run
 * proves the criterion again. A run in which nothing booted is one issue.
 *
 * This is a judge-side step: it holds the GitHub identity (#61) and runs
 * nothing from the repository (rule 7). The result, the ledger and the
 * profile are read as data. `--dry-run true` reads and writes nothing, and
 * prints what a real run would do and whom it would mention, with the title,
 * the labels and the body of each issue it would open (#294).
 *
 * `--record-passes true` also records what the run proved (#295), on the
 * `qa-assets` branch beside the screenshots and the metrics, never in the
 * ledger: the next failure of a criterion is then a regression against that
 * pass, traced to the changes since. It is off unless asked for, and a dry
 * run records nothing.
 */
async function mainFindingsCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  const resultPath = flags.string('result')
  const ledgerDir = flags.string('ledger')
  const headSha = flags.string('sha')
  if (resultPath === undefined || resultPath === '')
    throw new GitHubClientError('qare-action main-findings needs --result <path to judged-result.json>')
  if (ledgerDir === undefined || ledgerDir === '') throw new GitHubClientError('qare-action main-findings needs --ledger <the ledger directory>')
  if (headSha === undefined || !/^[0-9a-f]{40}$/.test(headSha))
    throw new GitHubClientError(`--sha must be the 40 character commit the run checked (got ${JSON.stringify(headSha ?? '')})`)
  // An empty value is what a workflow expression gives when there is none.
  const link = (name: string): string | undefined => {
    const url = flags.string(name) || undefined
    if (url !== undefined && !/^https:\/\/[^\s<>`]+$/.test(url)) throw new GitHubClientError(`--${name} must be an https URL (got ${JSON.stringify(url)})`)
    return url
  }
  const runUrl = link('run-url')
  const artifactUrl = link('artifact-url')
  const dryRun = flags.string('dry-run') === 'true'
  // Only the exact word records (#295): anything else, and nothing is written to qa-assets.
  const record = flags.string('record-passes') === 'true'
  const result = loadResult(await readFile(resultPath, 'utf8'))
  const ledger = await new FileLedgerStore(resolve(ledgerDir)).loadDocument()
  // The profile names the fallback and the bots, and what must not be published.
  const profileDir = flags.string('profile') || undefined
  const profile = profileDir === undefined ? undefined : await loadProfile(resolve(profileDir))
  const login = profile?.app?.login
  const rules = [...redactionRules(profile?.redact), ...valueRules(loginSecrets(login))]
  const client = new GitHubClient({
    repository: flags.string('repository'),
    apiRoot: flags.string('api-root'),
    tokenEnv: flags.string('token-env'),
  })
  const author = flags.string('author') || (await client.identity.login())
  const evidenceDir = flags.string('evidence') || undefined
  // What earlier runs on the default branch proved (#295), read whether or
  // not this run records: it is what makes a failure a regression. No record
  // yet is an ordinary no. One that cannot be read stops the step here, by
  // name, before anything is filed and before anything is written over it.
  const branch = flags.string('branch') || QA_ASSETS_BRANCH
  // A repository with several profiles keeps a record for each, so one
  // profile's run never drops another's passes: --passes-profile names the
  // profile directory. Left out, or `.qa`, it is the one usual record.
  let passesPath: string
  try {
    passesPath = mainPassesPath(flags.string('passes-profile') || undefined)
  } catch (error) {
    throw new GitHubClientError(`--passes-profile ${JSON.stringify(flags.string('passes-profile'))} cannot name a record of passes (${error instanceof Error ? error.message : String(error)})`)
  }
  const stored = await client.getContents(passesPath, branch)
  // GitHub answers 404 for a file that is not there and for a repository
  // whose contents this identity may not read, alike. "No record" is only
  // believed from an identity that can read the revision the run checked:
  // otherwise a regression would be filed as a plain failure, silently.
  const committed = stored === undefined || record ? await client.getCommitDate(headSha) : undefined
  if (stored === undefined && committed === undefined)
    throw new GitHubClientError(
      `no record of passes was found at ${passesPath} on the ${branch} branch, and this identity cannot read ${headSha} either, so a record that is not there cannot be told from one it may not read: nothing is filed and nothing is recorded; give the identity read access to the repository's contents`,
    )
  let passes: MainPasses | undefined
  try {
    passes = stored === undefined ? undefined : parseMainPasses(stored.toString('utf8'))
  } catch (error) {
    throw new GitHubClientError(
      `the record of passes at ${passesPath} on the ${branch} branch cannot be read, so nothing is filed and nothing is recorded (${error instanceof Error ? error.message : String(error)}); restore the file from the branch's history, or remove it to start the record again`,
    )
  }
  // A pass names when its revision was committed, so a revision GitHub
  // cannot date gets no pass. A dry run reads the same and writes nothing.
  let committedAt = ''
  if (record) {
    if (committed === undefined)
      throw new GitHubClientError(`could not read when ${headSha} was committed, so no pass can be recorded for it and nothing is filed`)
    committedAt = new Date(committed).toISOString().replace('.000Z', 'Z')
  }
  const outcome = await publishMainFindings(client, {
    result,
    ledger,
    headSha,
    author,
    findings: profile?.findings,
    rules,
    runUrl,
    artifactUrl,
    push: evidenceDir === undefined ? undefined : new GitHubQaAssetsPusher(client, headSha, { branch: flags.string('branch') }),
    evidenceDir,
    dryRun,
    passes,
    recordPasses: record
      ? {
          at: committedAt,
          run: runUrl ?? `run ${process.env.GITHUB_RUN_ID ?? 'unidentified'}-${process.env.GITHUB_RUN_ATTEMPT ?? '1'}`,
          write: async (build) => void (await new GitHubQaAssetsPusher(client, headSha, { branch }).pushMainPasses(build, passesPath)),
        }
      : undefined,
  })
  if (dryRun) out.write('dry run: nothing is written\n')
  if (outcome.actions.length === 0) out.write('no finding on main to file, update or close\n')
  for (const action of outcome.actions) {
    out.write(`${describeMainFindingAction(action, dryRun)}\n`)
    // A dry run shows the issue itself (#294), indented under the line that
    // names it: what would be filed is read before filing is turned on.
    if (action.action === 'opened' && action.draft !== undefined) {
      out.write(`  title: ${action.draft.title}\n`)
      out.write(`  labels: ${action.draft.labels.join(', ')}\n`)
      out.write('  body:\n')
      for (const line of action.draft.body.split('\n')) out.write(`    ${line}\n`)
    }
  }
  for (const criterion of outcome.flaky) out.write(`${criterion} is held by a quarantined check: nothing is filed for a flake\n`)
  if (outcome.passes !== undefined) {
    const { criteria, recorded, kept = [] } = outcome.passes
    const at = headSha.slice(0, 12)
    // What was written is what is said: a pass a later revision's run already
    // recorded is left as it is, and is not reported as recorded here.
    if (criteria.length === 0 && kept.length === 0) out.write('no pass to record: the run proved no criterion the ledger carries as active\n')
    else if (!recorded && criteria.length === 0) out.write(`would record no pass at ${at}: a later revision already holds the pass of ${kept.join(', ')}\n`)
    else if (!recorded) {
      out.write(`would record a pass for ${criteria.length} criteria at ${at}: ${criteria.join(', ')}\n`)
      if (kept.length > 0) out.write(`would leave as a later revision recorded it: ${kept.join(', ')}\n`)
    }
    else if (criteria.length === 0) out.write(`no pass recorded at ${at}: a later revision already holds the pass of ${kept.join(', ')}\n`)
    else {
      out.write(`recorded a pass for ${criteria.length} criteria at ${at} on ${branch} (${passesPath}): ${criteria.join(', ')}\n`)
      if (kept.length > 0) out.write(`left as a later revision recorded it: ${kept.join(', ')}\n`)
    }
  }
  return 0
}

function describeMainFindingAction(action: MainFindingAction, dryRun: boolean): string {
  const about = action.criterion ?? 'the environment'
  if (action.action === 'opened') {
    const label = action.kind === 'environment' ? 'qa-environment' : action.kind === 'regression' ? 'qa-regression' : 'qa-failure'
    const who = action.mentions.length === 0 ? 'mentioning nobody' : `mentioning ${action.mentions.join(', ')}`
    return dryRun || action.issue === undefined
      ? `would open an issue for ${about} (${label}), ${who}`
      : `opened #${action.issue} for ${about} (${label}), ${who}`
  }
  if (action.action === 'deferred') return `left ${about} for the next run: this run opened its ${MAX_NEW_ISSUES} issues`
  const still = action.criterion === undefined ? 'still down' : 'still failing'
  if (action.action === 'updated' || action.action === 'reopened') {
    // #304: an issue filed as a plain failure that this run shows regressed.
    const moved =
      action.relabelled === undefined
        ? ''
        : `, now a regression: relabelled ${action.relabelled.from} to ${action.relabelled.to}, ${
            (action.mentions ?? []).length === 0 ? 'mentioning nobody' : `mentioning ${(action.mentions ?? []).join(', ')}`
          }`
    if (action.action === 'updated') return `${dryRun ? 'would comment' : 'commented'} on #${action.issue} for ${about}: ${still}${moved}`
    return `${dryRun ? 'would reopen' : 'reopened'} #${action.issue} for ${about}: closed while ${still}${moved}`
  }
  return `${dryRun ? 'would close' : 'closed'} #${action.issue} for ${about}: ${action.criterion === undefined ? 'a check executed again' : 'proven again'}`
}

/**
 * `qare-action post-questions`: ask the questions a resolution report holds
 * in their places (#41) — on the linked issue mentioning its author, on a
 * sweep finding's issue mentioning the person the finding blames — each once,
 * by marker. Questions a pull request introduces ride the evidence comment
 * and are only counted here.
 */
async function postQuestionsCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  const questionsPath = flags.string('questions')
  if (questionsPath === undefined || questionsPath === '')
    throw new GitHubClientError('qare-action post-questions needs --questions <path to resolution.json>')
  const questions = loadQuestions(await readFile(questionsPath, 'utf8'))
  const client = new GitHubClient({
    repository: flags.string('repository'),
    apiRoot: flags.string('api-root'),
    tokenEnv: flags.string('token-env'),
  })
  const author = flags.string('author') || (await client.identity.login())
  const posting = await postQuestions(client, questions, author)
  for (const { issue } of posting.posted) out.write(`asked once on #${issue}\n`)
  for (const { issue } of posting.skipped) out.write(`#${issue} already carries the question; left alone\n`)
  if (posting.riding.length > 0)
    out.write(`${posting.riding.length} question(s) ride the pull request's evidence comment\n`)
  return 0
}

function requeueCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  return runRequeue({
    keys: flags.list('keys'),
    keysFromDiff: flags.string('keys-from-diff'),
    profile: flags.string('profile'),
    repository: flags.string('repository'),
    apiRoot: flags.string('api-root'),
    tokenEnv: flags.string('token-env'),
  }).then((targets) => {
    for (const pr of targets) out.write(`re-queued pull request #${pr}\n`)
    return 0
  })
}

async function runRequeue(
  opts: { keys: string[] | undefined; keysFromDiff: string | undefined; profile?: string | undefined; repository?: string | undefined; apiRoot?: string | undefined; tokenEnv?: string | undefined },
): Promise<number[]> {
  let keys = opts.keys
  if (opts.keysFromDiff !== undefined) {
    let args: string[]
    try {
      args = stubDiffArgs(opts.keysFromDiff, opts.profile)
    } catch (error) {
      throw new GitHubClientError(`qare-action requeue: ${error instanceof Error ? error.message : String(error)}`)
    }
    const diff = await execFileAsync('git', args).then(
      (result) => result.stdout,
      (error: unknown) => {
        throw new GitHubClientError(
          `qare-action requeue could not read the stub diff for ${JSON.stringify(opts.keysFromDiff)}: git diff --unified=0 <spec> -- ${args.at(-1) ?? ''} failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      },
    )
    keys = stubKeysFromDiffText(diff)
    // A valid comparison may change the profile without adding any stub hosts.
    // There is then nothing to requeue, and no GitHub identity is needed.
    if (keys.length === 0) return []
  }
  if (keys === undefined || keys.length === 0) {
    throw new GitHubClientError('qare-action requeue needs --keys <host,host,...> or --keys-from-diff <base>...<head> [--profile <dir>]')
  }
  const client = new GitHubClient({ repository: opts.repository, apiRoot: opts.apiRoot, tokenEnv: opts.tokenEnv })
  return requeueUnblocked(client, keys)
}

interface Flags {
  string(name: string): string | undefined
  number(name: string): number | undefined
  list(name: string): string[] | undefined
}

/**
 * `fleet-report`: every repository qare runs in, on one page (#151). It reads
 * the repositories the config lists, each through the identity this step
 * holds, and publishes the page and the summary issue in the repository it
 * runs in. It writes nothing to the repositories it reads. `--dry-run true`
 * reads, publishes nothing, and prints what it would.
 */
async function fleetReportCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  const configPath = flags.string('config')
  if (configPath === undefined || configPath === '') throw new GitHubClientError('qare-action fleet-report needs --config <path to the fleet config, a JSON file listing the repositories>')
  const config = parseFleetConfig(JSON.parse(await readFile(configPath, 'utf8')))
  const branch = flags.string('branch') ?? 'qa-assets'
  const path = flags.string('path') ?? 'fleet/report.md'
  for (const [name, value] of [['branch', branch], ['path', path]] as const)
    if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(value) || value.split('/').includes('..'))
      throw new GitHubClientError(`qare-action fleet-report --${name} must be a plain path of letters, digits, dots, dashes and slashes (got ${JSON.stringify(value)})`)
  const dryRun = flags.string('dry-run') === 'true'
  const connect = (repository: string | undefined): GitHubClient => new GitHubClient({ repository, apiRoot: flags.string('api-root'), tokenEnv: flags.string('token-env') })
  const home = connect(flags.string('repository'))
  const report = await buildFleetReport(config, connect, { now: new Date(), where: `\`${path}\` on the \`${branch}\` branch of this repository` })
  const outPath = flags.string('out')
  if (outPath !== undefined && outPath !== '') await writeFile(outPath, report.page, 'utf8')
  out.write(`read ${report.states.length} ${report.states.length === 1 ? 'repository' : 'repositories'}; ${report.attention} ${report.attention === 1 ? 'thing needs' : 'things need'} attention\n`)
  if (dryRun) {
    out.write(`dry run: nothing published. The page would go to ${path} on ${branch} of ${home.repository}, and the summary issue would carry attention key ${report.summary.key}\n`)
    return 0
  }
  const published = await publishFleetReport(home, report, { branch, path })
  out.write(`page committed to ${published.page.path} on ${published.page.branch}\n`)
  out.write(`summary issue #${published.summary.issue} ${published.summary.action}\n`)
  return 0
}

function sweepReportCommand(argv: string[], out: Writer): Promise<number> {
  const flags = parseFlags(argv)
  return runSweepReport({
    from: flags.string('from'),
    repository: flags.string('repository'),
    apiRoot: flags.string('api-root'),
    tokenEnv: flags.string('token-env'),
  }).then((published) => {
    out.write(`status issue #${published.status}\n`)
    for (const [fingerprint, issue] of published.findings)
      out.write(`finding ${fingerprint} filed as #${issue}\n`)
    return 0
  })
}

async function runSweepReport(
  opts: { from: string | undefined; repository?: string | undefined; apiRoot?: string | undefined; tokenEnv?: string | undefined },
): Promise<{ status: number; findings: Array<[string, number]> }> {
  if (opts.from === undefined || opts.from === '')
    throw new GitHubClientError('qare-action sweep-report needs --from <path to sweep payload>')
  const payload = parseSweepPayload(JSON.parse(await readFile(opts.from, 'utf8')))
  const client = new GitHubClient({ repository: opts.repository, apiRoot: opts.apiRoot, tokenEnv: opts.tokenEnv })
  return await publishSweep(client, payload)
}

function parseFlags(argv: string[]): Flags {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg.startsWith('--')) {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new GitHubClientError(`qare-action needs a value after ${arg}`)
      }
      values.set(arg.slice(2), value)
      i += 1
    }
  }
  return {
    string: (name) => values.get(name),
    number: (name) => {
      const raw = values.get(name)
      if (raw === undefined) return undefined
      const parsed = Number(raw)
      if (!Number.isInteger(parsed)) throw new GitHubClientError(`--${name} must be an integer (got ${JSON.stringify(raw)})`)
      return parsed
    },
    list: (name) => {
      const raw = values.get(name)
      if (raw === undefined) return undefined
      return raw.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
