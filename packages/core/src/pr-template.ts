import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { criteriaFromPullRequest, IssueCriteriaError } from './issue-criteria.js'

const SOURCE = '.github/pull_request_template.md'
const LIMIT = 64 * 1024
const SAMPLE = 'Submitting an empty form shows a required field message.'

interface TemplateEvidence {
  source: string
  status: 'passed' | 'failed' | 'unverified'
  reason?: string
  blank?: number
  heading?: string
  sample?: string
  filled?: number
}

// Never take a path, script or replacement text from the planner. The
// checkout may contain a symlink, a pipe or a file that grows as we read.
async function readTemplate(root: string): Promise<string | undefined> {
  if (!(await lstat(join(root, '.github'))).isDirectory()) return undefined
  const file = await open(join(root, SOURCE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > LIMIT) return undefined
    const bytes = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== stat.size) return undefined
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead))
  } finally {
    await file.close()
  }
}

// Replace only the comment containing the actual heading. Adding an
// unrelated heading to the end would make any empty file pass.
function placeholder(body: string) {
  let found: { heading: string; filled: string } | undefined
  let at = 0
  for (;;) {
    const start = body.indexOf('<!--', at)
    if (start < 0) return found
    const end = body.indexOf('-->', start + 4)
    if (end < 0) return undefined
    at = end + 3
    const comment = body.slice(start + 4, end)
    if (comment.includes('<!--')) return undefined
    for (const line of comment.split(/\r?\n/)) {
      if (!/^ {0,3}##[ \t]+(?:Acceptance criteria|Done when)[ \t]*$/i.test(line)) continue
      if (found) return undefined
      const heading = line.trim()
      found = { heading, filled: body.slice(0, start) + heading + '\n- ' + SAMPLE + body.slice(at) }
    }
  }
}

export async function checkPrTemplate(root: string): Promise<TemplateEvidence> {
  const body = await readTemplate(root).catch(() => undefined)
  if (body === undefined) return { source: SOURCE, status: 'unverified', reason: 'expected a regular UTF-8 PR template up to 64 KiB at ' + SOURCE }
  const record: TemplateEvidence = { source: SOURCE, status: 'failed' }
  try {
    record.blank = criteriaFromPullRequest(body).length
    if (record.blank !== 0) return { ...record, reason: 'the blank template already supplies criteria' }
    const slot = placeholder(body)
    if (!slot) return { ...record, reason: 'expected one commented PR criteria heading' }
    record.heading = slot.heading
    record.sample = SAMPLE
    const criteria = criteriaFromPullRequest(slot.filled)
    record.filled = criteria.length
    if (record.filled !== 1 || criteria[0]?.text !== SAMPLE) return { ...record, reason: 'the filled template did not collect exactly the sample criterion' }
    return { ...record, status: 'passed' }
  } catch (error) {
    if (!(error instanceof IssueCriteriaError)) throw error
    return { ...record, reason: 'the criteria reader rejected the ' + (record.blank === undefined ? 'blank' : 'filled') + ' template' }
  }
}
