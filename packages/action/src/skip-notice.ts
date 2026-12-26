import { linkedIssues } from '@qare/core'

// Select from fixed language only. A path, branch or issue body is untrusted
// text, and must never be copied into a comment authored by the bot.
const DRAFTS: Array<[RegExp, string]> = [
  [/(?:^|\/)(?:sessions?|login|sign[_-]?in|authentication)(?:[./_-]|$)/i, 'Signing in with invalid credentials leaves the user signed out and shows an error.'],
  [/(?:^|\/)(?:mailers?|emails?|notifications?)(?:[./_-]|$)/i, 'Submitting once delivers one message to the intended test mailbox with the submitted details.'],
  [/(?:^|\/)exports?(?:[./_-]|$)/i, 'Exporting the filtered list produces one row per visible item and excludes hidden items.'],
  [/^\.github\/workflows\/qare\.ya?ml$/, 'The QARE caller pins the reusable workflow and qare-ref to the same release.'],
  [/(?:^|\/)(?:[^/]+\.lock|package-lock\.json|pnpm-lock\.yaml|go\.sum)$/, 'A clean install resolves the intended dependency version without rewriting the lockfile.'],
  [/^\.github\/workflows\//, 'The workflow runs on a matching change and skips changes outside its trigger.'],
  [/(?:^|\/)(?:api|routes?|controllers?)(?:[./_-]|$)/i, 'A request missing a required field returns a validation error and leaves stored data unchanged.'],
  [/^(?:docs?\/|README\b)/i, 'Following the documented example in a clean checkout produces the stated output.'],
]

export function skipNotice(body: string, files: readonly string[]): string {
  const reason = body.trim() === ''
    ? 'The PR description is empty.'
    : linkedIssues(body).length > 0
      ? 'Neither the linked issues nor the PR description stated acceptance criteria.'
      : 'The PR description states no acceptance criteria and links no issue with a closing keyword.'
  const draft = DRAFTS.find(([pattern]) => files.some((file) => pattern.test(file)))?.[1]
    ?? 'Given [starting state], when [action], the result is [observable outcome].'
  return [
    '## QARE skipped verification',
    '',
    reason + ' No checks ran and there is no verdict for this run.',
    '',
    '**Draft for review**',
    '',
    'Adapt this example to the intended behavior. To request verification, edit the PR description and add the approved wording.',
    '',
    '```markdown',
    '## Acceptance criteria',
    '- ' + draft,
    '```',
    '',
    'Save the description to start a run if this workflow listens for edits. If only a linked issue changed or this workflow does not listen for edits, push a commit.',
  ].join('\n')
}
