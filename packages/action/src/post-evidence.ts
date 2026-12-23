import { codeSpan, redactResult, renderBlockedAnnotation, renderCheckRun, renderComment, renderQuestion, renderReport } from '@qare/core'
import type { BlockedConclusion, CheckRunPayload, DismissedFinding, EvidencePoster, ResolutionQuestion, RunResult } from '@qare/core'
import { advisoryData } from './advisory-replies.js'
import { GitHubApiError, GitHubClientError, type GitHubClient } from './github.js'
import type { ScreenshotPusher } from './qa-assets.js'

/** Marks qare's evidence comment, so a later run updates it instead of adding another. */
export const EVIDENCE_MARKER = '<!-- qare:evidence -->'

/** Only a verdict published by this attempt can suppress its failure report. */
export function attemptMarker(id: number, attempt: number): string {
  if (![id, attempt].every((n) => Number.isSafeInteger(n) && n > 0)) throw new GitHubClientError('invalid workflow run or attempt')
  return `<!-- qare:attempt ${id}/${attempt} -->`
}

/** The check run's name on the commit. */
export const CHECK_RUN_NAME = 'QARE verdict'

/** The login the pipeline's GITHUB_TOKEN comments as. */
export const DEFAULT_AUTHOR = 'github-actions[bot]'

/**
 * Posts to one pull request at one head commit: a single sticky comment,
 * updated on every run, and a check run on that commit.
 *
 * The comment to update is found by the marker and by its author, this
 * identity. The marker alone is not enough: anyone can write it, and a token
 * that can edit their comment would put qare's verdict where they can change it.
 */
export class GitHubEvidencePoster implements EvidencePoster {
  constructor(
    private readonly client: GitHubClient,
    private readonly pr: number,
    private readonly headSha: string,
    private readonly author: string = DEFAULT_AUTHOR,
    private readonly attempt?: string,
  ) {
    if (!Number.isInteger(pr) || pr <= 0) throw new GitHubClientError(`a pull request number is a positive integer (got ${pr})`)
    if (!/^[0-9a-f]{40}$/.test(headSha))
      throw new GitHubClientError(`a head SHA is 40 lowercase hex characters (got ${JSON.stringify(headSha)})`)
    if (author.trim() === '') throw new GitHubClientError('the comment author is a GitHub login')
  }

  async postSkip(): Promise<string | undefined> {
    return this.upsert([
      '## QARE skipped verification',
      '',
      'No acceptance criteria were found in the linked issues or PR description. No checks ran and there is no verdict for this run.',
      '',
      'To request verification, edit the PR description and add an observable outcome under this heading.',
      '',
      '```markdown',
      '## Acceptance criteria',
      '- The export includes taxes.',
      '```',
      '',
      'Save the description to start a run if this workflow listens for edits. If only a linked issue changed or this workflow does not listen for edits, push a commit.',
    ].join('\n'), 'skipped')
  }

  async postComment(body: string): Promise<string | undefined> {
    return this.upsert(body, 'checked')
  }

  private async upsert(body: string, action: 'checked' | 'skipped'): Promise<string | undefined> {
    // The comment is updated in place as the pull request moves, so it says
    // which commit it describes.
    const suffix = this.attempt === undefined ? '' : `\n${this.attempt}`
    const marked = `${EVIDENCE_MARKER}\n${body}\n\n<sub>qare ${action} ${this.headSha}</sub>${suffix}`
    const existing = (await this.client.listIssueComments(this.pr))
      .filter((comment) => comment.user?.login === this.author && comment.body?.startsWith(EVIDENCE_MARKER))
      .pop()
    if (existing !== undefined) {
      try {
        return await this.client.updateIssueComment(existing.id, marked)
      } catch (error) {
        // Deleted since it was listed: post a fresh one. Anything else, a
        // rate limit or a permission problem, fails rather than leaving a
        // stale verdict beside a new one.
        if (!(error instanceof GitHubApiError && error.status === 404)) throw error
      }
    }
    return await this.client.postIssueComment(this.pr, marked)
  }

  async createCheckRun(payload: CheckRunPayload): Promise<void> {
    await this.client.createCheckRun({
      name: CHECK_RUN_NAME,
      head_sha: this.headSha,
      status: 'completed',
      conclusion: payload.conclusion,
      output: { title: payload.title, summary: payload.summary },
    })
  }
}

/**
 * Post a judged result where reviewers look. The comment names evidence and
 * links only to the run's uploaded evidence artifact, while each screenshot the
 * caller pushed to the `qa-assets` branch links there, so it keeps resolving
 * after the artifact expires (ADR-0002). Reasons are redacted here with the
 * built-in rules as a last pass: judge has already applied the profile's, and
 * this is the point where they are published.
 */
export async function postEvidence(
  poster: EvidencePoster,
  result: RunResult,
  opts: {
    artifactUrl?: string | undefined
    push?: ScreenshotPusher
    evidenceDir?: string
    questions?: ResolutionQuestion[]
    dismissed?: DismissedFinding[]
    blockedConclusion?: BlockedConclusion
    plannerDiffExcluded?: PlannerDiffExcluded
    /**
     * Where the report goes on the run page (#472): the verdict and the
     * criterion table, with a link to the comment once it is posted. Written
     * even when posting the comment fails, so the run still says what it found.
     */
    writeSummary?: (markdown: string) => Promise<void>
    /**
     * Where a blocked verdict's warning annotation goes (#476): one workflow
     * command line, printed where the runner reads it. Given even when posting
     * the comment fails, so a blocked run still says so on the run page.
     */
    annotate?: (line: string) => void
  } = {},
): Promise<void> {
  const screenshots =
    opts.push === undefined || opts.evidenceDir === undefined ? undefined : await opts.push.push(result, opts.evidenceDir)
  const dismissed = new Set(opts.dismissed?.map((finding) => finding.id) ?? [])
  const advisory = result.advisory
  const presentation = advisory === undefined ? result : {
    ...result,
    advisory: {
      ...advisory,
      findings: advisory.findings.filter((finding) => !dismissed.has(finding.id)),
      dismissed: [...new Set([...(advisory.dismissed ?? []), ...advisory.findings.filter((finding) => dismissed.has(finding.id)).map((finding) => finding.id)])],
    },
  }
  const redacted = redactResult(presentation)
  const links = { kind: 'artifact', url: opts.artifactUrl, screenshots } as const
  const comment =
    renderComment(redacted, links) +
    renderPlannerDiffSection(opts.plannerDiffExcluded) +
    renderQuestionSection(opts.questions ?? []) +
    // The advisory findings again, as data (#150): a reply names one by id,
    // and qare reads it back from this comment to dismiss or promote it.
    advisoryData(redacted, screenshots)
  let commentUrl: string | undefined
  try {
    commentUrl = (await poster.postComment(comment)) ?? undefined
  } finally {
    const annotation = renderBlockedAnnotation(redacted, commentUrl)
    if (annotation !== undefined) opts.annotate?.(annotation)
    if (opts.writeSummary !== undefined) await opts.writeSummary(`${renderReport(redacted, links, { commentUrl })}\n`)
  }
  // The check run carries the same table (#472), from the same redacted result.
  await poster.createCheckRun(
    renderCheckRun(redacted, { links, commentUrl, ...(opts.blockedConclusion === undefined ? {} : { blocked: opts.blockedConclusion }) }),
  )
}

/**
 * What collect left out of the planner's copy of the diff (#380): the
 * pathspecs it applied, the pipeline's defaults and the caller's own, and the
 * paths of the change they matched. The planner never saw those paths, so
 * the comment says so; execute and judge read the whole diff either way.
 */
export interface PlannerDiffExcluded {
  patterns: string[]
  paths: string[]
}

/** The most left-out paths the comment names before it counts the rest. */
const EXCLUDED_PATHS_SHOWN = 50

/** Read the record collect wrote; anything else is a record nobody can trust. */
export function loadPlannerDiffExcluded(text: string): PlannerDiffExcluded {
  const data: unknown = JSON.parse(text)
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  if (typeof data !== 'object' || data === null || !strings((data as Record<string, unknown>).patterns) || !strings((data as Record<string, unknown>).paths))
    throw new GitHubClientError('the planner diff exclusion record is not {"patterns": [...], "paths": [...]}')
  const record = data as { patterns: string[]; paths: string[] }
  return { patterns: record.patterns, paths: record.paths }
}

function renderPlannerDiffSection(excluded: PlannerDiffExcluded | undefined): string {
  if (excluded === undefined || excluded.patterns.length === 0) return ''
  const shown = excluded.paths.slice(0, EXCLUDED_PATHS_SHOWN)
  const rest = excluded.paths.length - shown.length
  const count = `${excluded.paths.length} path${excluded.paths.length === 1 ? '' : 's'}`
  // Collapsed by default (#472): the pathspecs are long, and the report is above.
  const lines = [
    '',
    '',
    '## Planner diff',
    '',
    '<details>',
    `<summary>The planner did not see ${count} of this change; execute and judge read the whole diff.</summary>`,
    '',
    `The planner's copy of the diff left out these pathspecs: ${excluded.patterns.map(codeSpan).join(' ')}. They matched ${count} of this change, which the planner did not see; execute and judge read the whole diff.`,
  ]
  if (shown.length > 0) lines.push('', shown.map(codeSpan).join(', ') + (rest > 0 ? `, and ${rest} more.` : ''))
  lines.push('', '</details>')
  return lines.join('\n')
}

/**
 * The questions a pull request's evidence comment carries: each question in
 * its own self-contained body, marker and all, so "asked once" is found the
 * same way a question on an issue is. Absent when there are none, so a
 * settled conflict leaves the comment as it was.
 */
function renderQuestionSection(questions: ResolutionQuestion[]): string {
  if (questions.length === 0) return ''
  return ['', '---', '', questions.map(renderQuestion).join('\n\n---\n\n')].join('\n')
}
