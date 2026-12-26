import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { criterionIdFor, integrityOf, METRICS_SCHEMA_VERSION, parseFleetConfig, RESULT_SCHEMA_VERSION, serializeLedger, type LedgerEntry, type RunResult } from '@qare/core'
import { readFleetRepository } from '../src/fleet-report.js'
import { GitHubClient } from '../src/github.js'
import { main } from '../src/index.js'
import { EVIDENCE_MARKER } from '../src/post-evidence.js'
import { FAKE_TOKEN, startFakeGithub, type FakeGithub } from './fake-github.js'

// #61: the commands a pipeline runs take their identity from the environment
// the step hands them, so switching an install between the App and a token
// is a change of secrets and of nothing else. Each command below is run the
// way the pipeline runs it: no flag names a token.

const SHA = 'b'.repeat(40)
const PAT = 'github_pat_fake_user'
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PRIVATE_KEY = pair.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()

const passed: RunResult = {
  schemaVersion: RESULT_SCHEMA_VERSION,
  verdict: 'passed',
  criteria: [{ id: 'totals', outcome: 'proven', evidence: ['checks/totals/0/stdout.txt'] }],
}

let fake: FakeGithub
let out: string[]
let err: string[]

beforeEach(async () => {
  fake = await startFakeGithub()
  fake.app = {
    id: '4242',
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    slug: 'qare',
    installationId: 77,
    installed: true,
  }
  fake.tokens.set(PAT, { login: 'jason', kind: 'user' })
  fake.issues.set(12, { number: 12, title: 'a pull request', body: '', comments: [] })
  out = []
  err = []
  // Whatever the machine running the tests carries is not this install's.
  for (const name of ['QARE_APP_ID', 'QARE_APP_PRIVATE_KEY', 'QARE_APP_TOKEN', 'QARE_APP_SLUG', 'QARE_APP_TOKEN_EXPIRES_AT', 'QARE_GITHUB_TOKEN', 'GITHUB_TOKEN']) vi.stubEnv(name, '')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await fake.close()
})

function configure(env: Record<string, string>): void {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
}

const APP = { QARE_APP_ID: '4242', QARE_APP_PRIVATE_KEY: PRIVATE_KEY, GITHUB_TOKEN: FAKE_TOKEN }
const TOKEN = { QARE_GITHUB_TOKEN: PAT, GITHUB_TOKEN: FAKE_TOKEN }
const ACTIONS = { GITHUB_TOKEN: FAKE_TOKEN }

function run(argv: string[]): Promise<number> {
  return main(
    [...argv, '--repository', 'octocat/qare', '--api-root', fake.url],
    { write: (chunk) => out.push(chunk) },
    { write: (chunk) => err.push(chunk) },
  )
}

async function resultFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-identity-'))
  const path = join(dir, 'judged-result.json')
  await writeFile(path, JSON.stringify(passed))
  return path
}

async function postEvidence(): Promise<number> {
  return run(['post-evidence', '--result', await resultFile(), '--pr', '12', '--sha', SHA])
}

const evidenceComments = () => fake.commentRecords.filter((record) => record.body.startsWith(EVIDENCE_MARKER))

const skip = () => run(['report-skip', '--pr', '12', '--sha', SHA])

test('missing criteria leave one actionable skip notice and the later verdict replaces it on the same commit', async () => {
  configure({ ...APP, QARE_PR_BODY: '' })
  fake.pullRecords.set(12, { title: 'test', body: null, headSha: SHA, merged: false, files: [], reviews: [] })
  expect(await skip()).toBe(0)
  expect(await skip()).toBe(0)
  expect(evidenceComments().map((r) => r.author)).toEqual(['qare[bot]'])
  const notice = evidenceComments()[0]?.body
  expect(notice).toContain('QARE skipped verification')
  expect(notice).toContain('## Acceptance criteria')
  expect(notice).toContain('edit')
  expect(notice).not.toMatch(/qare checked|passed/)
  expect(fake.checkRuns).toHaveLength(0)
  const edited = '## Acceptance criteria\n- The export includes taxes.'
  fake.pullRecords.set(12, { title: 'test', body: edited, headSha: SHA, merged: false, files: [], reviews: [] })
  configure({ QARE_PR_BODY: edited, GITHUB_RUN_ID: '78', GITHUB_RUN_ATTEMPT: '1' })
  expect(await postEvidence()).toBe(0)
  expect(evidenceComments()).toHaveLength(1)
  expect(evidenceComments()[0]?.body).toContain('QARE run: passed')
  expect(evidenceComments()[0]?.body).not.toContain('skipped verification')
})

test('a superseded skip cannot replace a result after a push or a description edit', async () => {
  configure({ ...ACTIONS, QARE_PR_BODY: 'old' })
  const pull = { title: 'new', body: 'new', headSha: SHA, merged: false, files: [], reviews: [] }
  fake.pullRecords.set(12, pull)
  fake.commentRecords.push({ id: 1, issue: 12, body: `${EVIDENCE_MARKER}\n## QARE run: passed`, author: 'github-actions[bot]' })
  expect(await skip()).toBe(0)
  fake.pullRecords.set(12, { ...pull, body: 'old', headSha: 'a'.repeat(40) })
  expect(await skip()).toBe(0)
  expect(evidenceComments()[0]?.body).toContain('QARE run: passed')
  expect(fake.checkRuns).toHaveLength(0)
})

test('a failed edit on the same commit replaces an old success, but preserves this attempt’s published verdict', async () => {
  const pull = { title: 'PR', body: 'first', headSha: SHA, merged: false, files: [], reviews: [] }
  fake.pullRecords.set(12, pull)
  configure({ ...ACTIONS, QARE_PR_BODY: 'first', GITHUB_RUN_ID: '76', GITHUB_RUN_ATTEMPT: '1' })
  expect(await postEvidence()).toBe(0)
  const report = (id: string, attempt: string) => run(['report-failure', '--run-id', id, '--attempt', attempt, '--pr', '12', '--sha', SHA])
  const failed = [{ name: 'collect', conclusion: 'failure', steps: [{ name: 'Read criteria', conclusion: 'failure' }] }]
  fake.runJobs.set('76/1', failed)
  expect(await report('76', '1')).toBe(0)
  expect(evidenceComments()[0]?.body).toContain('QARE run: passed')
  fake.pullRecords.set(12, { ...pull, body: 'edited' })
  configure({ QARE_PR_BODY: 'edited', GITHUB_RUN_ID: '77' })
  fake.runJobs.set('77/1', failed)
  expect(await report('77', '1')).toBe(0)
  expect(evidenceComments()[0]?.body).toContain('QARE run: not evaluated')
  expect(fake.checkRuns.at(-1)?.conclusion).toBe('failure')
  expect(await postEvidence()).toBe(0)
  fake.runJobs.set('77/2', failed)
  expect(await report('77', '2')).toBe(0)
  expect(evidenceComments()[0]?.body).toContain('QARE run: not evaluated')
})

test.each([
  ['description', 'edited', SHA],
  ['head', 'superseded', 'a'.repeat(40)],
] as const)('replaying a previous %s writes neither verdict nor failure for the current PR', async (_field, body, headSha) => {
  configure({ ...ACTIONS, QARE_PR_BODY: 'superseded', GITHUB_RUN_ID: '76', GITHUB_RUN_ATTEMPT: '1' })
  fake.pullRecords.set(12, { title: 'PR', body, headSha, merged: false, files: [], reviews: [] })
  fake.runJobs.set('76/1', [{ name: 'plan', conclusion: 'failure', steps: [] }])
  const path = await resultFile()
  const summary = path + '.md'
  expect(await run(['post-evidence', '--result', path, '--pr', '12', '--sha', SHA, '--report-summary', summary])).toBe(0)
  expect(await readFile(summary, 'utf8')).toMatch(/^## QARE run superseded\n\n.*No verdict published\./)
  expect(await run(['report-failure', '--run-id', '76', '--pr', '12', '--sha', SHA])).toBe(0)
  expect(evidenceComments()).toEqual([])
  expect(fake.calls.filter((call) => call.method !== 'GET')).toEqual([])
})

for (const [name, env, login, checksAuthor] of [
  ['the App', APP, 'qare[bot]', 'Bearer ghs_fake_installation_1'],
  ['a personal access token', TOKEN, 'jason', `Bearer ${FAKE_TOKEN}`],
  ['the Actions token', ACTIONS, 'github-actions[bot]', `Bearer ${FAKE_TOKEN}`],
] as const) {
  test(`post-evidence as ${name}: one comment under that login, updated in place, and a check run`, async () => {
    configure(env)
    expect(await postEvidence()).toBe(0)
    expect(await postEvidence()).toBe(0)
    expect(err.join('')).toBe('')
    // The second run found the first run's comment by its author, the
    // identity's own login, and updated it instead of adding another.
    expect(evidenceComments().map((record) => record.author)).toEqual([login])
    expect(fake.checkRuns).toHaveLength(2)
    expect(fake.calls.find((call) => call.path.endsWith('/check-runs'))?.authorization).toBe(checksAuthor)
  })
}

test('a marked comment someone else wrote is never taken for the identity\'s own', async () => {
  configure(APP)
  fake.commentRecords.push({ id: 1, issue: 12, body: `${EVIDENCE_MARKER}\nforged`, author: 'mallory' })
  expect(await postEvidence()).toBe(0)
  expect(evidenceComments().map((record) => record.author)).toEqual(['mallory', 'qare[bot]'])
  expect(fake.commentRecords[0]?.body).toBe(`${EVIDENCE_MARKER}\nforged`)
})

test('report-failure leaves a verdict the App posted for this commit in place', async () => {
  configure(APP)
  expect(await postEvidence()).toBe(0)
  fake.runJobs.set('77/1', [{ name: 'judge', conclusion: 'failure', steps: [{ name: 'Upload judge artifacts', conclusion: 'failure' }] }])
  expect(await run(['report-failure', '--run-id', '77', '--attempt', '1', '--pr', '12', '--sha', SHA, '--recorded-verdict', 'passed'])).toBe(0)
  expect(out.join('')).toContain('left it in place')
  expect(evidenceComments()).toHaveLength(1)
})

// The constraint the spec names: a pull request opened with the default
// Actions token triggers no workflows, so a proposal opened with it would
// arrive with no checks.
const NEW = 'ingest never writes the ledger itself'

async function proposalFile(): Promise<string> {
  const entries: LedgerEntry[] = []
  const proposed: LedgerEntry = {
    criterion: criterionIdFor(NEW),
    status: 'proposed',
    source: [['https:', '//example.test/issues/37'].join('')],
    proof: 'command',
    note: NEW,
  }
  fake.blobs.set('blob-base', Buffer.from(serializeLedger(entries)))
  fake.trees.set('tree-base', [{ path: '.qa/ledger.json', mode: '100644', type: 'blob', sha: 'blob-base' }])
  fake.commits.set('commit-1', { tree: 'tree-base', parents: [] })
  fake.refs.set('refs/heads/main', 'commit-1')
  const dir = await mkdtemp(join(tmpdir(), 'qare-identity-'))
  const path = join(dir, 'ingest-proposal.json')
  await writeFile(
    path,
    JSON.stringify({
      ledgerPath: '.qa/ledger.json',
      baseFingerprint: integrityOf(entries),
      ledgerText: serializeLedger([proposed]),
      branch: 'qare-ledger-proposal-abcdef12',
      title: 'Propose 1 ledger criteria',
      body: 'Proposes 1 criteria for the criteria ledger.',
    }),
  )
  return path
}

test('ingest-deliver refuses to open a proposal with the Actions token, and writes nothing', async () => {
  configure(ACTIONS)
  expect(await run(['ingest-deliver', '--proposal', await proposalFile(), '--base', 'main'])).toBe(1)
  expect(err.join('')).toMatch(/triggers no workflows/)
  expect(err.join('')).toMatch(/QARE_APP_ID/)
  expect(err.join('')).toMatch(/QARE_GITHUB_TOKEN/)
  expect(fake.pulls).toEqual([])
  expect(fake.refs.has('refs/heads/qare-ledger-proposal-abcdef12')).toBe(false)
  expect(fake.calls.filter((call) => call.method !== 'GET')).toEqual([])
})

test('the Actions token under another name is refused the same way', async () => {
  // `GH_TOKEN: ${{ github.token }}` and `--token-env GH_TOKEN` name the same
  // token: what it is decides, not what it is called.
  configure({ GH_ALIAS: FAKE_TOKEN })
  expect(await run(['ingest-deliver', '--proposal', await proposalFile(), '--base', 'main', '--token-env', 'GH_ALIAS'])).toBe(1)
  expect(err.join('')).toMatch(/triggers no workflows/)
  expect(fake.pulls).toEqual([])
  expect(fake.calls.filter((call) => call.method !== 'GET')).toEqual([])
  // And as the personal token the pipeline would post with.
  configure({ QARE_GITHUB_TOKEN: FAKE_TOKEN })
  expect(await run(['ingest-deliver', '--proposal', await proposalFile(), '--base', 'main'])).toBe(1)
  expect(fake.calls.filter((call) => call.method !== 'GET')).toEqual([])
})

for (const [name, env, token] of [
  ['the App', APP, 'ghs_fake_installation_1'],
  ['a personal access token', TOKEN, PAT],
] as const) {
  test(`ingest-deliver opens the proposal as ${name}, so the repository's workflows run on it`, async () => {
    configure(env)
    expect(await run(['ingest-deliver', '--proposal', await proposalFile(), '--base', 'main'])).toBe(0)
    expect(err.join('')).toBe('')
    expect(fake.pulls).toHaveLength(1)
    // The branch and the pull request are both the identity's: neither is
    // the Actions token's, whose pushes and pull requests start no workflow.
    const writes = fake.calls.filter((call) => call.method !== 'GET' && call.path.startsWith('/repos/'))
    expect(writes.length).toBeGreaterThan(0)
    for (const call of writes) expect(call.authorization, `${call.method} ${call.path}`).toBe(`Bearer ${token}`)
  })
}

// #305: the pipeline mints the App's token in a step of its own and hands
// the posting steps the token and the slug. The commands post as the App
// with no private key anywhere in their environment.
const MINTED_TOKEN = 'ghs_minted_by_the_runner'
const MINTED = { QARE_APP_TOKEN: MINTED_TOKEN, QARE_APP_SLUG: 'qare', GITHUB_TOKEN: FAKE_TOKEN }

test('post-evidence with a minted token posts as the App, finds its comment again, and signs nothing', async () => {
  fake.tokens.set(MINTED_TOKEN, { login: 'qare[bot]', kind: 'installation' })
  configure(MINTED)
  expect(await postEvidence()).toBe(0)
  expect(await postEvidence()).toBe(0)
  expect(err.join('')).toBe('')
  expect(evidenceComments().map((record) => record.author)).toEqual(['qare[bot]'])
  expect(fake.checkRuns).toHaveLength(2)
  expect(fake.minted).toEqual([])
  for (const call of fake.calls) expect(call.authorization, `${call.method} ${call.path}`).toBe(`Bearer ${MINTED_TOKEN}`)
})

// The report job reads the run's own jobs, which is the run's own business:
// the calling job grants its token actions: read for exactly this, so the
// App is never asked to hold a permission it posts nothing with.
test('report-failure reads the run\'s jobs with the Actions token, and posts as the identity', async () => {
  fake.tokens.set(MINTED_TOKEN, { login: 'qare[bot]', kind: 'installation' })
  configure(MINTED)
  fake.runJobs.set('77/1', [{ name: 'plan', conclusion: 'failure', steps: [{ name: 'Plan the QA run', conclusion: 'failure' }] }])
  expect(await run(['report-failure', '--run-id', '77', '--attempt', '1', '--pr', '12', '--sha', SHA])).toBe(0)
  const jobs = fake.calls.filter((call) => call.path.includes('/actions/runs/'))
  expect(jobs.length).toBeGreaterThan(0)
  for (const call of jobs) expect(call.authorization).toBe(`Bearer ${FAKE_TOKEN}`)
  const writes = fake.calls.filter((call) => call.method !== 'GET')
  expect(writes.length).toBeGreaterThan(0)
  for (const call of writes) expect(call.authorization, `${call.method} ${call.path}`).toBe(`Bearer ${MINTED_TOKEN}`)
})

test('report-failure asks again as the identity when the run\'s own token may not read the run\'s jobs', async () => {
  // A calling job that did not grant actions: read, beside an identity that can read them.
  fake.tokens.set(FAKE_TOKEN, { login: 'github-actions[bot]', kind: 'actions', noActions: true })
  configure(TOKEN)
  fake.runJobs.set('77/1', [{ name: 'plan', conclusion: 'failure', steps: [{ name: 'Plan the QA run', conclusion: 'failure' }] }])
  expect(await run(['report-failure', '--run-id', '77', '--attempt', '1', '--pr', '12', '--sha', SHA])).toBe(0)
  const jobs = fake.calls.filter((call) => call.path.includes('/actions/runs/'))
  expect(jobs.map((call) => call.authorization)).toEqual([`Bearer ${FAKE_TOKEN}`, `Bearer ${PAT}`])
})

test('a skipped PR gets a reason and a reviewable draft without a check run, decision record or ledger entry', async () => {
  // Give the production readers a real ledger and an earlier decision. An
  // empty response or an unreadable metrics branch must not pass this test.
  const repository = 'octocat/qare'
  const client = new GitHubClient({ repository, apiRoot: fake.url, token: FAKE_TOKEN })
  const ledger = serializeLedger([{ criterion: 'export', status: 'active', proof: 'flow', source: ['suite:export'] }])
  const recordedAt = '2026-12-02T09:00:00.000Z'
  const decision = JSON.stringify({
    schemaVersion: METRICS_SCHEMA_VERSION, runId: 'pr-11', recordedAt, startedAt: recordedAt, finishedAt: recordedAt,
    wallMs: 1, verdict: 'passed', criteria: { selected: [], counts: { proven: 1 } }, context: { pr: 11 },
  })
  const metricPath = 'metrics/2026-12-02/aaa/pr-11.json'
  for (const [branch, path, bytes] of [['main', '.qa/ledger.json', ledger], ['qa-assets', metricPath, decision]] as const) {
    fake.blobs.set(branch + '-blob', Buffer.from(bytes))
    fake.trees.set(branch + '-tree', [{ path, mode: '100644', type: 'blob', sha: branch + '-blob' }])
    fake.commits.set(branch + '-commit', { tree: branch + '-tree', parents: [] })
    fake.refs.set('refs/heads/' + branch, branch + '-commit')
  }
  const config = parseFleetConfig({ repositories: [repository] }).repositories[0]!
  const read = () => readFleetRepository(client, config, {
    now: new Date('2026-12-03T12:00:00.000Z'), runs: 10, window: { since: '2026-12-01', until: '2026-12-03' },
  })
  const before = await read()
  expect(before.ledger).toMatchObject({ size: 1 })
  expect(before.runs).toMatchObject([{ runId: 'pr-11' }])
  expect(before.rate).toMatchObject({ pullRequests: 1, criteria: 1, decided: 1 })

  const body = 'Closes #47\n@someone private title'
  configure({ ...ACTIONS, QARE_PR_BODY: body })
  fake.pullRecords.set(12, {
    title: 'private', body, headSha: SHA, merged: false, reviews: [],
    files: ['app/controllers/sessions_controller.rb', 'notes/@someone/secret.md'],
  })
  expect(await skip()).toBe(0)
  const after = await read()
  expect(after.ledger).toEqual(before.ledger)
  expect((await client.getContents('.qa/ledger.json', 'main'))?.toString()).toBe(ledger)
  expect(after.runs).toEqual(before.runs)
  expect(after.rate).toEqual(before.rate)
  expect((await client.getContents(metricPath, 'qa-assets'))?.toString()).toBe(decision)
  expect(fake.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
    .toEqual([['POST', '/repos/octocat/qare/issues/12/comments']])
  const notice = evidenceComments()[0]?.body
  expect(notice).toContain('linked issue')
  expect(notice).toContain('Draft for review')
  expect(notice).toContain('invalid credentials')
  expect(notice).toContain('no verdict')
  expect(notice).not.toMatch(/@someone|private|secret|controller|qare checked/)
  expect(fake.checkRuns).toHaveLength(0)
  expect(fake.pullRecords.get(12)?.body).toBe(body)
})

test('skip suggestions distinguish an empty description from a dependency change with no criteria', async () => {
  configure({ ...ACTIONS, QARE_PR_BODY: '' })
  fake.pullRecords.set(12, { title: 'test', body: null, headSha: SHA, merged: false, files: ['Gemfile.lock'], reviews: [] })
  expect(await skip()).toBe(0)
  expect(evidenceComments()[0]?.body).toContain('description is empty')
  expect(evidenceComments()[0]?.body).toContain('lockfile')
  expect(evidenceComments()[0]?.body).toContain('## Acceptance criteria')
  expect(fake.checkRuns).toHaveLength(0)
})
