import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { RESULT_SCHEMA_VERSION, type RunResult } from '@qare/core'
import { GitHubClient, GitHubClientError } from '../src/github.js'
import { main } from '../src/index.js'
import { GitHubQaAssetsPusher, screenshotsOf } from '../src/qa-assets.js'
import { CHECK_RUN_NAME, EVIDENCE_MARKER, GitHubEvidencePoster, postEvidence } from '../src/post-evidence.js'
import { FAKE_TOKEN, startFakeGithub, type FakeGithub } from './fake-github.js'

const SHA = 'a'.repeat(40)
const ARTIFACT = ['https:', '//github.com/octocat/qare/actions/runs/1/artifacts/2'].join('')

const failed: RunResult = {
  schemaVersion: RESULT_SCHEMA_VERSION,
  verdict: 'failed',
  criteria: [
    { id: 'export-csv', outcome: 'failed', evidence: ['checks/export-csv/0/stdout.txt'] },
    { id: 'totals', outcome: 'proven', evidence: ['checks/totals/0/stdout.txt'] },
  ],
}

let fake: FakeGithub
let client: GitHubClient

beforeEach(async () => {
  fake = await startFakeGithub()
  fake.issues.set(12, { number: 12, title: 'a pull request', body: '', comments: [] })
  client = new GitHubClient({ repository: 'octocat/qare', token: FAKE_TOKEN, apiRoot: fake.url })
})

afterEach(async () => {
  await fake.close()
})

test('posts one marked comment and a check run on the head commit', async () => {
  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed, { artifactUrl: ARTIFACT })

  const [comment] = fake.issues.get(12)?.comments ?? []
  expect(comment?.startsWith(`${EVIDENCE_MARKER}\n## QARE run: failed`)).toBe(true)
  expect(comment).toContain(`qare checked ${SHA}`)
  expect(fake.checkRuns).toHaveLength(1)
  const [run] = fake.checkRuns as Array<{ name: string; head_sha: string; status: string; conclusion: string; output: { title: string; summary: string } }>
  expect(run).toMatchObject({ name: CHECK_RUN_NAME, head_sha: SHA, status: 'completed', conclusion: 'failure' })
  expect(run?.output.title).toBe('QARE')
  expect(run?.output.summary.split('\n')[0]).toBe('verdict failed: 1 proven, 1 failed, 0 unverified')
})

// #472: the check run and the run's summary carry the comment's table, and
// both link to the comment that holds the whole report.
test('the check run and the publish summary carry the verdict, the table and a link to the comment (#472)', async () => {
  const summaries: string[] = []
  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed, {
    artifactUrl: ARTIFACT,
    writeSummary: async (markdown) => { summaries.push(markdown) },
  })
  const comment = fake.commentRecords.at(-1)
  const commentUrl = ['https:', `//github.com/octocat/qare/pull/12#issuecomment-${comment?.id}`].join('')
  expect(summaries).toHaveLength(1)
  const summary = summaries[0] ?? ''
  expect(summary.split('\n')[0]).toBe('## QARE verdict: failed')
  expect(summary).toContain('| criterion | outcome | reason | evidence |')
  expect(summary).toContain(`| \`export-csv\` | failed |  | [1 file](<${ARTIFACT}>) in \`checks/export-csv/0/\` |`)
  expect(summary).toContain(`[the pull request comment](<${commentUrl}>)`)
  const run = (fake.checkRuns as Array<{ output: { summary: string } }>)[0]
  const rows = (text: string): string[] => text.split('\n').filter((line) => line.startsWith('| '))
  expect(rows(run?.output.summary ?? '')).toEqual(rows(summary))
  expect(run?.output.summary).toContain(`[the pull request comment](<${commentUrl}>)`)
})

test('the check run is rendered from the redacted result, like the comment', async () => {
  const token = ['ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('')
  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), {
    ...failed,
    criteria: [{ id: 'export-csv', outcome: 'failed', evidence: [], reason: `the export printed ${token}` }],
  })
  expect(JSON.stringify(fake.checkRuns)).not.toContain(token)
  expect(fake.issues.get(12)?.comments[0]).not.toContain(token)
})

// Rule 4: a posted comment links to nothing that was not uploaded. The
// evidence paths are relative to a directory the pull request cannot see.
test('the posted comment links only to the uploaded artifact', async () => {
  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed, { artifactUrl: ARTIFACT })

  const comment = fake.issues.get(12)?.comments[0] ?? ''
  // One link per criterion (#472), naming where in the artifact its files are.
  expect(comment).toContain(`[1 file](<${ARTIFACT}>) in \`checks/export-csv/0/\``)
  expect(new Set(comment.match(/\]\(<([^>]+)>\)/g))).toEqual(new Set([`](<${ARTIFACT}>)`]))
})

test('a second run updates the comment in place rather than adding another', async () => {
  const poster = new GitHubEvidencePoster(client, 12, SHA)
  await postEvidence(poster, failed)
  await postEvidence(poster, { ...failed, verdict: 'passed' })

  expect(fake.issues.get(12)?.comments).toHaveLength(1)
  expect(fake.issues.get(12)?.comments[0]).toContain('## QARE run: passed')
  expect(fake.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1)
})

test('other comments on the pull request are left alone', async () => {
  fake.commentRecords.push({ id: 1, issue: 12, body: 'looks good to me', author: 'hana' })

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed)

  expect(fake.commentRecords.find((record) => record.id === 1)?.body).toBe('looks good to me')
  expect(fake.commentRecords).toHaveLength(2)
})

// Anyone can write the marker. Updating their comment would put qare's
// verdict somewhere they can edit it afterwards.
test('a marked comment someone else wrote is never updated; qare posts its own', async () => {
  fake.commentRecords.push({ id: 1, issue: 12, body: `${EVIDENCE_MARKER}\n## QARE run: passed`, author: 'mallory' })

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed)

  expect(fake.calls.filter((call) => call.method === 'PATCH')).toHaveLength(0)
  expect(fake.commentRecords[0]?.body).toBe(`${EVIDENCE_MARKER}\n## QARE run: passed`)
  expect(fake.commentRecords[1]?.body).toContain('## QARE run: failed')
})

test('the identity the comment is written as can be named, for an App or a token', async () => {
  fake.commentRecords.push({ id: 1, issue: 12, body: `${EVIDENCE_MARKER}\nearlier run`, author: 'qare-app[bot]' })

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA, 'qare-app[bot]'), failed)

  expect(fake.calls.filter((call) => call.method === 'PATCH').map((call) => call.path)).toEqual([
    '/repos/octocat/qare/issues/comments/1',
  ])
})

test('a server error while updating is a failure, not a quiet second comment', async () => {
  fake.commentRecords.push({ id: 1, issue: 12, body: `${EVIDENCE_MARKER}\nearlier run`, failEditWith: 500 })

  await expect(postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed)).rejects.toThrow(/responded 500/)
  expect(fake.commentRecords).toHaveLength(1)
})

// A 403 on an edit is a rate limit or a permission problem, not a reason to
// leave a stale verdict up beside a new one.
test('a 403 while updating is a failure too', async () => {
  fake.commentRecords.push({ id: 1, issue: 12, body: `${EVIDENCE_MARKER}\nearlier run`, failEditWith: 403 })

  await expect(postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed)).rejects.toThrow(/responded 403/)
  expect(fake.commentRecords).toHaveLength(1)
})

test('a comment deleted since it was listed is posted afresh', async () => {
  fake.commentRecords.push({ id: 1, issue: 12, body: `${EVIDENCE_MARKER}\nearlier run`, failEditWith: 404 })

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed)

  expect(fake.commentRecords).toHaveLength(2)
})

test('a malformed head SHA or pull request number is refused before anything is posted', () => {
  expect(() => new GitHubEvidencePoster(client, 12, 'HEAD')).toThrow(GitHubClientError)
  expect(() => new GitHubEvidencePoster(client, 0, SHA)).toThrow(GitHubClientError)
})

async function resultFile(result: RunResult): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-post-'))
  const path = join(dir, 'judged-result.json')
  await writeFile(path, JSON.stringify(result), 'utf8')
  return path
}

function capture(): { lines: string[]; writer: { write: (chunk: string) => void } } {
  const lines: string[] = []
  return { lines, writer: { write: (chunk) => lines.push(chunk) } }
}

test('qare-action post-evidence posts from a judged result file', async () => {
  const out = capture()
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  try {
    const code = await main(
      [
        'post-evidence', '--result', await resultFile(failed), '--pr', '12', '--sha', SHA,
        '--artifact-url', ARTIFACT, '--repository', 'octocat/qare', '--api-root', fake.url,
        '--token-env', 'QARE_TEST_TOKEN',
      ],
      out.writer,
      capture().writer,
    )
    expect(code).toBe(0)
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
  expect(out.lines.join('')).toContain('posted verdict failed on pull request #12')
  expect(fake.checkRuns).toHaveLength(1)
})

test('qare-action post-evidence --report-summary writes the report for the run summary (#472)', async () => {
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  try {
    const dir = await mkdtemp(join(tmpdir(), 'qare-summary-'))
    const summary = join(dir, 'report-summary.md')
    const code = await main(
      [
        'post-evidence', '--result', await resultFile(failed), '--pr', '12', '--sha', SHA,
        '--artifact-url', ARTIFACT, '--report-summary', summary, '--repository', 'octocat/qare', '--api-root', fake.url,
        '--token-env', 'QARE_TEST_TOKEN',
      ],
      capture().writer,
      capture().writer,
    )
    expect(code).toBe(0)
    const written = await readFile(summary, 'utf8')
    expect(written.split('\n')[0]).toBe('## QARE verdict: failed')
    expect(written).toContain('| criterion | outcome | reason | evidence |')
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
})

test('a report summary that cannot be written is said, and the check run is still posted', async () => {
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  try {
    const out = capture()
    const code = await main(
      [
        'post-evidence', '--result', await resultFile(failed), '--pr', '12', '--sha', SHA,
        '--report-summary', join(tmpdir(), 'qare-no-such-dir', 'nested', 'report-summary.md'),
        '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN',
      ],
      out.writer,
      capture().writer,
    )
    expect(code).toBe(0)
    expect(out.lines.join('')).toContain('the report summary was not written')
    expect(fake.checkRuns).toHaveLength(1)
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
})

test('a comment that fails to post still leaves the report in the run summary, without a link to a comment', async () => {
  fake.commentRecords.push({ id: 1, issue: 12, body: `${EVIDENCE_MARKER}\nearlier run`, failEditWith: 500 })
  const summaries: string[] = []
  await expect(
    postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed, { writeSummary: async (markdown) => { summaries.push(markdown) } }),
  ).rejects.toThrow(/responded 500/)
  expect(summaries).toHaveLength(1)
  expect(summaries[0]).toContain('## QARE verdict: failed')
  expect(summaries[0]).not.toContain('the pull request comment')
})

// A workflow expression for an artifact that was never uploaded is empty.
test('an empty --artifact-url means no link, and a non-https one is refused', async () => {
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  const base = ['--pr', '12', '--sha', SHA, '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN']
  try {
    const path = await resultFile(failed)
    expect(await main(['post-evidence', '--result', path, '--artifact-url', '', ...base], capture().writer, capture().writer)).toBe(0)
    expect(fake.issues.get(12)?.comments[0]).toContain('named but not linked')

    const err = capture()
    expect(
      await main(['post-evidence', '--result', path, '--artifact-url', 'javascript:alert(1)', ...base], capture().writer, err.writer),
    ).toBe(1)
    expect(err.lines.join('')).toContain('https URL')
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
})

test('post-evidence names what is missing', async () => {
  const err = capture()
  expect(await main(['post-evidence', '--pr', '12', '--sha', SHA], capture().writer, err.writer)).toBe(1)
  expect(err.lines.join('')).toContain('--result')
})

test('qare-action post-evidence pushes the evidence screenshots with --evidence, on the named branch', async () => {
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  try {
    const dir = await evidenceDirWith({ 'checks/export-csv/1/final.png': 'png bytes' })
    const code = await main(
      [
        'post-evidence', '--result', await resultFile(WITH_SCREENSHOT), '--pr', '12', '--sha', SHA,
        '--artifact-url', ARTIFACT, '--evidence', dir, '--branch', 'qa-assets-staging',
        '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN',
      ],
      capture().writer,
      capture().writer,
    )
    expect(code).toBe(0)
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
  const comment = fake.issues.get(12)?.comments[0] ?? ''
  expect(comment).toContain('/raw/qa-assets-staging/runs/')
  expect(comment).toContain('/final.png>)')
  expect(fake.refs.get('refs/heads/qa-assets-staging')).toBeDefined()
})

// With no --evidence, nothing is pushed and the comment is the artifact-only
// comment of today.
test('post-evidence without --evidence pushes nothing', async () => {
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  try {
    const path = await resultFile(WITH_SCREENSHOT)
    const code = await main(
      ['post-evidence', '--result', path, '--pr', '12', '--sha', SHA, '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN'],
      capture().writer,
      capture().writer,
    )
    expect(code).toBe(0)
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
  expect(fake.refs.get('refs/heads/qa-assets')).toBeUndefined()
  expect(fake.issues.get(12)?.comments[0]).toContain('in `checks/export-csv/1/`')
  expect(fake.issues.get(12)?.comments[0]).not.toContain('raw/qa-assets')
})

test('a secret in a reason is redacted before the comment is posted (#52)', async () => {
  const token = ['ghp', '_', 'Qq7'.repeat(12)].join('')
  const leaky: RunResult = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'blocked',
    criteria: [{ id: 'boot', outcome: 'unverified', reason: `compose up rejected ${token}` }],
  }

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), leaky, { artifactUrl: ARTIFACT })

  const [comment] = fake.issues.get(12)?.comments ?? []
  expect(comment).toContain('compose up rejected [redacted]')
  expect(comment).not.toContain(token)
})

const WITH_SCREENSHOT: RunResult = {
  schemaVersion: RESULT_SCHEMA_VERSION,
  verdict: 'failed',
  criteria: [
    {
      id: 'export-csv',
      outcome: 'failed',
      reason: 'export wrote 0 rows',
      evidence: ['checks/export-csv/1/final.png', 'checks/export-csv/1/stdout.txt'],
    },
  ],
}

// The evidence directory the judge downloaded, holding the screenshot the
// result lists.
async function evidenceDirWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-assets-'))
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true })
    await writeFile(join(dir, name), content, 'utf8')
  }
  return dir
}

test('screenshots are pushed to qa-assets and linked from the comment; the rest names the artifact', async () => {
  const dir = await evidenceDirWith({ 'checks/export-csv/1/final.png': 'png bytes', 'checks/export-csv/1/stdout.txt': 'log' })
  const pusher = new GitHubQaAssetsPusher(client, SHA, { runId: '42', today: () => '2026-09-25' })
  const screenshotUrl = [
    'https:', '//github.com/octocat/qare/raw/qa-assets/runs/2026-09-25/', SHA, '/42/checks/export-csv/1/final.png',
  ].join('')

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), WITH_SCREENSHOT, {
    artifactUrl: ARTIFACT,
    push: pusher,
    evidenceDir: dir,
  })

  const comment = fake.issues.get(12)?.comments[0] ?? ''
  // The row links the artifact once, and the pushed screenshot beside it.
  const files = (WITH_SCREENSHOT.criteria[0]?.evidence ?? []).length
  expect(comment).toContain(`[${files} file${files === 1 ? '' : 's'}](<${ARTIFACT}>) in \`checks/export-csv/1/\`, [\`final.png\`](<${screenshotUrl}>)`)
  expect(comment).not.toContain('`checks/export-csv/1/final.png`')
  const links = comment.match(/\]\(<([^>]+)>\)/g) ?? []
  const linkOf = (url: string): string => '](<' + url + '>)'
  expect(links).toEqual([linkOf(ARTIFACT), linkOf(screenshotUrl), linkOf(ARTIFACT)])
  expect(fake.refs.get('refs/heads/qa-assets')).toBeDefined()
})

test('the branch is created on the first run and the second commit chains onto it', async () => {
  const dir = await evidenceDirWith({ 'checks/export-csv/1/final.png': 'png bytes' })
  const pusher = new GitHubQaAssetsPusher(client, SHA, { runId: '42', today: () => '2026-09-25' })

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), WITH_SCREENSHOT, { push: pusher, evidenceDir: dir })
  const first = fake.refs.get('refs/heads/qa-assets')
  expect(first).toBeDefined()

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), WITH_SCREENSHOT, { push: pusher, evidenceDir: dir })
  const second = fake.refs.get('refs/heads/qa-assets')
  expect(second).not.toBe(first)
  expect(fake.commits.get(second ?? '')?.parents).toEqual([first])
  // The two runs name the same file on the branch, so the branch grows by
  // commits, not by rewrites.
  expect(fake.commits.size).toBe(2)
})

test('a rerun of the same commit writes under its own run path', async () => {
  const dir = await evidenceDirWith({ 'checks/export-csv/1/final.png': 'png bytes' })
  const urlOfComment = (): string => {
    const comment = fake.issues.get(12)?.comments[0] ?? ''
    return comment.match(/\]\(<([^>]+)>\)/)?.[1] ?? ''
  }
  const pushWith = (runId: string): GitHubQaAssetsPusher =>
    new GitHubQaAssetsPusher(client, SHA, { runId, today: () => '2026-09-25' })

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), WITH_SCREENSHOT, { push: pushWith('41'), evidenceDir: dir })
  const firstUrl = urlOfComment()
  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), WITH_SCREENSHOT, { push: pushWith('42'), evidenceDir: dir })
  const secondUrl = urlOfComment()

  expect(firstUrl).toContain('/41/')
  expect(secondUrl).toContain('/42/')
  // The rerun writes beside, not over, the first run's path: the first
  // comment's link keeps serving the first run's screenshot.
  expect(secondUrl).not.toBe(firstUrl)
})

// #486: the publish step runs post-evidence in the image, which knows the
// workflow run only from the environment it is handed. Each attempt writes
// its screenshots under its own run id and attempt, and a later attempt of
// the same head on the same day leaves the earlier one's files as they were.
test('post-evidence files screenshots under the workflow run id and attempt in its environment, one path per attempt (#486)', async () => {
  const saved = { id: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, token: process.env.QARE_TEST_TOKEN }
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  const base = ['--pr', '12', '--sha', SHA, '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN']
  const restore = (name: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    const dir = await evidenceDirWith({ 'checks/export-csv/1/final.png': 'png bytes' })
    const result = await resultFile(WITH_SCREENSHOT)
    const pathsOnBranch = (): string[] => {
      const head = fake.refs.get('refs/heads/qa-assets') ?? ''
      return (fake.trees.get(fake.commits.get(head)?.tree ?? '') ?? []).map((entry) => entry.path).filter((path) => path.startsWith('runs/'))
    }
    process.env.GITHUB_RUN_ID = '4711'
    process.env.GITHUB_RUN_ATTEMPT = '1'
    expect(await main(['post-evidence', '--result', result, '--evidence', dir, ...base], capture().writer, capture().writer)).toBe(0)
    const first = pathsOnBranch()
    expect(first).toHaveLength(1)
    expect(first[0]).toMatch(new RegExp(`^runs/\\d{4}-\\d{2}-\\d{2}/${SHA}/4711-1/checks/export-csv/1/final\\.png$`))
    expect(first[0]).not.toContain('unidentified-run')

    process.env.GITHUB_RUN_ATTEMPT = '2'
    expect(await main(['post-evidence', '--result', result, '--evidence', dir, ...base], capture().writer, capture().writer)).toBe(0)
    const second = pathsOnBranch()
    expect(second).toHaveLength(2)
    expect(second).toContain(first[0])
    expect(second.find((path) => path !== first[0])).toContain(`/${SHA}/4711-2/checks/export-csv/1/final.png`)
    // The first attempt's file is the blob it pushed, untouched by the second.
    const head = fake.refs.get('refs/heads/qa-assets') ?? ''
    const entry = (fake.trees.get(fake.commits.get(head)?.tree ?? '') ?? []).find((kept) => kept.path === first[0])
    expect(fake.blobs.get(entry?.sha ?? '')?.toString('utf8')).toBe('png bytes')
  } finally {
    restore('GITHUB_RUN_ID', saved.id)
    restore('GITHUB_RUN_ATTEMPT', saved.attempt)
    restore('QARE_TEST_TOKEN', saved.token)
  }
})

test('a png listed but not on disk is named, never pushed and never linked', async () => {
  const dir = await evidenceDirWith({ 'checks/export-csv/1/stdout.txt': 'log' })
  const pusher = new GitHubQaAssetsPusher(client, SHA, { runId: '42', today: () => '2026-09-25' })

  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), WITH_SCREENSHOT, {
    artifactUrl: ARTIFACT,
    push: pusher,
    evidenceDir: dir,
  })

  expect(fake.refs.get('refs/heads/qa-assets')).toBeUndefined()
  const comment = fake.issues.get(12)?.comments[0] ?? ''
  expect(comment).toContain(`](<${ARTIFACT}>) in \`checks/export-csv/1/\``)
  expect(comment).not.toContain('raw/qa-assets')
})

test('a push failure fails the step and posts no comment', async () => {
  fake.status = 500
  const dir = await evidenceDirWith({ 'checks/export-csv/1/final.png': 'png bytes' })
  const pusher = new GitHubQaAssetsPusher(client, SHA)

  await expect(
    postEvidence(new GitHubEvidencePoster(client, 12, SHA), WITH_SCREENSHOT, { push: pusher, evidenceDir: dir }),
  ).rejects.toThrow(/responded 500/)
  expect(fake.issues.get(12)?.comments ?? []).toHaveLength(0)
  expect(fake.checkRuns).toHaveLength(0)
})

test('screenshotsOf takes the png paths the result lists, deduplicated and in order', () => {
  expect(
    screenshotsOf({
      schemaVersion: RESULT_SCHEMA_VERSION,
      verdict: 'failed',
      criteria: [
        { id: 'a', outcome: 'failed', evidence: ['checks/a/0/final.png', 'checks/a/0/stdout.txt', 'checks/a/0/final.png'] },
        { id: 'b', outcome: 'failed', evidence: ['checks/b/0/shot.PNG'] },
      ],
    }),
  ).toEqual(['checks/a/0/final.png', 'checks/b/0/shot.PNG'])
  expect(screenshotsOf(WITH_SCREENSHOT)).toEqual(['checks/export-csv/1/final.png'])
})

test('the run metrics record lands on the qa-assets branch under a path naming the run (#51)', async () => {
  const pusher = new GitHubQaAssetsPusher(client, SHA, { runId: '42-1', today: () => '2026-09-25' })
  const path = await pusher.pushMetrics({ schemaVersion: 'qare.metrics.v1', verdict: 'failed' })
  expect(path).toBe(`metrics/2026-09-25/${SHA}/42-1.json`)
  const head = fake.refs.get('refs/heads/qa-assets')
  expect(head).toBeDefined()
  // The record's content is on the branch, not only the link to it: the blob
  // the branch's tree names is the JSON the run recorded.
  const commit = fake.commits.get(head as string)
  const tree = fake.trees.get(commit?.tree ?? '')
  const entry = tree?.find((candidate) => candidate.path === path)
  expect(entry).toBeDefined()
  const blob = fake.blobs.get(entry?.sha ?? '')
  expect(JSON.parse((blob as Buffer).toString('utf8'))).toMatchObject({ schemaVersion: 'qare.metrics.v1', verdict: 'failed' })
})

test('a metrics push that races the branch is rebuilt and retried, not lost (#51)', async () => {
  const pusher = new GitHubQaAssetsPusher(client, SHA, { runId: '42-1', today: () => '2026-09-25' })
  await pusher.pushMetrics({ schemaVersion: 'qare.metrics.v1', verdict: 'failed' })
  const firstHead = fake.refs.get('refs/heads/qa-assets')
  // Another run's push lands between the head this push read and the update
  // it sends: GitHub refuses the update, the push reads the head afresh,
  // rebuilds on top of it and lands the record anyway.
  fake.failRefPatches = 1
  await pusher.pushMetrics({ schemaVersion: 'qare.metrics.v1', verdict: 'passed' })
  const head = fake.refs.get('refs/heads/qa-assets') as string
  expect(fake.commits.get(head)?.parents).toEqual([firstHead])
  expect(fake.calls.filter((call) => call.method === 'PATCH' && call.path.endsWith('/git/refs/heads/qa-assets'))).toHaveLength(2)
})

test('a metrics record that cannot be pushed is named, and the evidence still posts (#51)', async () => {
  process.env.QARE_METRICS_TEST_TOKEN = FAKE_TOKEN
  // The branch exists with a real head, and every ref update is refused: the
  // push retries onto it three times and then reports the failure.
  await new GitHubQaAssetsPusher(client, SHA, { runId: '42-1', today: () => '2026-09-25' }).pushMetrics({
    schemaVersion: 'qare.metrics.v1',
    verdict: 'failed',
  })
  fake.failRefPatches = 99
  const dir = await mkdtemp(join(tmpdir(), 'qare-metrics-push-'))
  try {
    const resultPath = join(dir, 'judged-result.json')
    await writeFile(resultPath, JSON.stringify(failed), 'utf8')
    const metricsPath = join(dir, 'metrics.json')
    await writeFile(metricsPath, JSON.stringify({ schemaVersion: 'qare.metrics.v1' }), 'utf8')
    const lines: string[] = []
    const code = await main(
      [
        'post-evidence',
        '--result',
        resultPath,
        '--pr',
        '12',
        '--sha',
        SHA,
        '--repository',
        'octocat/qare',
        '--api-root',
        fake.url,
        '--token-env',
        'QARE_METRICS_TEST_TOKEN',
        '--metrics',
        metricsPath,
      ],
      { write: (chunk) => lines.push(chunk) },
      { write: () => {} },
    )
    expect(code).toBe(0)
    expect(lines.join('')).toContain('metrics record not pushed')
    // The evidence comment and the check run are still posted: the numbers
    // are not worth a red run by themselves (#51).
    expect(fake.issues.get(12)?.comments[0]).toContain(EVIDENCE_MARKER)
    expect(fake.checkRuns).toHaveLength(1)
  } finally {
    await rm(dir, { recursive: true })
    delete process.env.QARE_METRICS_TEST_TOKEN
  }
})

test('uploaded screenshot URLs encode filename delimiters while preserving the committed file path', async () => {
  const path = 'checks/c1/0/pic` @a-team <b>\n.png'
  const dir = await evidenceDirWith({ [path]: 'png bytes' })
  try {
    const pusher = new GitHubQaAssetsPusher(client, SHA, { runId: '42', today: () => '2026-09-25' })
    const run: RunResult = { schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'passed', criteria: [{ id: 'c1', outcome: 'proven', evidence: [path] }] }
    const links = await pusher.push(run, dir)
    expect(links[path]).toBe(['https:', `//github.com/octocat/qare/raw/qa-assets/runs/2026-09-25/${SHA}/42/checks/c1/0/pic%60%20%40a-team%20%3Cb%3E%0A.png`].join(''))
    expect(fake.calls.find((call) => call.path.endsWith('/git/trees'))?.body).toMatchObject({ tree: [{ path: `runs/2026-09-25/${SHA}/42/${path}` }] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const blockedRun: RunResult = {
  schemaVersion: RESULT_SCHEMA_VERSION,
  verdict: 'blocked',
  criteria: [{ id: 'export-csv', outcome: 'unverified', reason: 'environment: the app did not answer', evidence: [] }],
}

test('qare-action post-evidence reports a blocked verdict as failing only when the caller asks (#380)', async () => {
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  const base = ['--pr', '12', '--sha', SHA, '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN']
  try {
    const path = await resultFile(blockedRun)
    expect(await main(['post-evidence', '--result', path, ...base], capture().writer, capture().writer)).toBe(0)
    expect(await main(['post-evidence', '--result', path, '--blocked-conclusion', 'neutral', ...base], capture().writer, capture().writer)).toBe(0)
    const out = capture()
    expect(await main(['post-evidence', '--result', path, '--blocked-conclusion', 'failure', ...base], out.writer, capture().writer)).toBe(0)
    expect(fake.checkRuns.map((run) => run.conclusion)).toEqual(['neutral', 'neutral', 'failure'])
    expect(out.lines.join('')).toContain('check run failure')

    // Anything else is a caller's typo, and a typo must not quietly gate nothing.
    const err = capture()
    expect(await main(['post-evidence', '--result', path, '--blocked-conclusion', 'red', ...base], capture().writer, err.writer)).toBe(1)
    expect(err.lines.join('')).toContain('--blocked-conclusion')
    expect(fake.checkRuns).toHaveLength(3)
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
})

test('the evidence comment lists what the planner diff left out, and says the full diff was still judged (#380)', async () => {
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  const base = ['--pr', '12', '--sha', SHA, '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN']
  try {
    const dir = await mkdtemp(join(tmpdir(), 'qare-excluded-'))
    const excluded = join(dir, 'planner-diff-excluded.json')
    await writeFile(
      excluded,
      JSON.stringify({ patterns: ['pnpm-lock.yaml', '*/pnpm-lock.yaml', 'packages/*/test/*'], paths: ['pnpm-lock.yaml', 'packages/cli/test/a.test.ts'] }),
      'utf8',
    )
    expect(await main(['post-evidence', '--result', await resultFile(failed), '--planner-diff-excluded', excluded, ...base], capture().writer, capture().writer)).toBe(0)
    const comment = fake.issues.get(12)?.comments[0] ?? ''
    expect(comment).toContain('## Planner diff')
    // Collapsed by default (#472): the pathspecs are there for whoever opens it.
    expect(comment).toMatch(/## Planner diff\n\n<details>\n<summary>The planner did not see 2 paths of this change; execute and judge read the whole diff\.<\/summary>\n\n/)
    expect(comment).toMatch(/\n<\/details>$/m)
    expect(comment).toContain('`*/pnpm-lock.yaml`')
    expect(comment).toContain('`packages/cli/test/a.test.ts`')
    expect(comment).toContain('2 paths')
    expect(comment).toMatch(/execute and judge read the whole diff/)
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
})

test('a planner diff that left nothing out adds no section, and an unreadable record fails the post', async () => {
  const none = { patterns: [], paths: [] }
  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed, { plannerDiffExcluded: none })
  expect(fake.issues.get(12)?.comments[0]).not.toContain('## Planner diff')

  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  try {
    const dir = await mkdtemp(join(tmpdir(), 'qare-excluded-'))
    const bad = join(dir, 'bad.json')
    await writeFile(bad, JSON.stringify({ patterns: 'all' }), 'utf8')
    const err = capture()
    const base = ['--pr', '12', '--sha', SHA, '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN']
    expect(await main(['post-evidence', '--result', await resultFile(failed), '--planner-diff-excluded', bad, ...base], capture().writer, err.writer)).toBe(1)
    expect(err.lines.join('')).toContain('planner diff')
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
})

test('a long list of left-out paths is cut, with the count of the rest', async () => {
  const paths = Array.from({ length: 60 }, (_, index) => `dist/chunk-${index}.js`)
  await postEvidence(new GitHubEvidencePoster(client, 12, SHA), failed, { plannerDiffExcluded: { patterns: ['dist/*'], paths } })
  const comment = fake.issues.get(12)?.comments[0] ?? ''
  expect(comment).toContain('`dist/chunk-49.js`')
  expect(comment).not.toContain('`dist/chunk-50.js`')
  expect(comment).toContain('and 10 more')
})

// #476: post-evidence runs as a step of the publish job, so a line it prints
// is read by the runner; a blocked verdict prints one warning annotation.
test('qare-action post-evidence prints one warning annotation for a blocked verdict, linking the comment (#476)', async () => {
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  const base = ['--pr', '12', '--sha', SHA, '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN']
  try {
    const out = capture()
    expect(await main(['post-evidence', '--result', await resultFile(blockedRun), ...base], out.writer, capture().writer)).toBe(0)
    const commentUrl = ['https:', `//github.com/octocat/qare/pull/12#issuecomment-${fake.commentRecords.at(-1)?.id}`].join('')
    const printed = out.lines.join('')
    const warnings = printed.split('\n').filter((line) => line.startsWith('::warning'))
    expect(warnings).toEqual([`::warning title=QARE verdict::QARE verdict: blocked, 0 proven, 0 failed, 1 unverified. The report is the pull request comment: ${commentUrl}`])
    // The reason is the run's text and never reaches a workflow command.
    expect(warnings[0]).not.toContain('environment')
    // The check run's conclusion is what it was before (#380).
    expect(fake.checkRuns.map((run) => run.conclusion)).toEqual(['neutral'])
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
})

test('a passed, failed, refused or waived verdict prints no workflow command, and its check run reads as before (#476)', async () => {
  process.env.QARE_TEST_TOKEN = FAKE_TOKEN
  const base = ['--pr', '12', '--sha', SHA, '--repository', 'octocat/qare', '--api-root', fake.url, '--token-env', 'QARE_TEST_TOKEN']
  try {
    for (const verdict of ['passed', 'failed', 'refused', 'waived'] as const) {
      const out = capture()
      expect(await main(['post-evidence', '--result', await resultFile({ ...blockedRun, verdict }), ...base], out.writer, capture().writer)).toBe(0)
      expect(out.lines.join('')).not.toMatch(/^::/m)
    }
    expect(fake.checkRuns.map((run) => run.conclusion)).toEqual(['success', 'failure', 'neutral', 'neutral'])
  } finally {
    delete process.env.QARE_TEST_TOKEN
  }
})

test('a blocked run whose comment fails to post still prints its warning, without a link (#476)', async () => {
  fake.commentRecords.push({ id: 1, issue: 12, body: `${EVIDENCE_MARKER}\nearlier run`, failEditWith: 500 })
  const printed: string[] = []
  await expect(
    postEvidence(new GitHubEvidencePoster(client, 12, SHA), blockedRun, { annotate: (line) => { printed.push(line) } }),
  ).rejects.toThrow(/responded 500/)
  expect(printed).toEqual([
    "::warning title=QARE verdict::QARE verdict: blocked, 0 proven, 0 failed, 1 unverified. The pull request comment was not posted; the report is in this job's summary.",
  ])
})
