import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deployment } from './deployment-server.js'
import { expect, test } from 'vitest'
import { jobFromPlan, loadResult, parseJob, parsePlan, redactEvidenceDir, redactionRules, renderComment, runJob, selectTarget, validateProfileConfig } from '../src/index.js'

const url = ['https:', '//example.test/shop'].join('')
const health = { http: '/up', timeout: '1s' }
const revision = { path: '/version', field: 'commit' }
const dataset = { path: '/version', header: 'X-Seed' }
const base = { id: 'deploy', repoPath: '.', headRef: 'new', baseRef: 'old', evidenceDir: 'evidence', profile: { path: '.qa' } }
const expectedDataset = 'shop seed 3'
const criteria = [{ id: 'shop', text: 'the shop answers', checks: [{ kind: 'http', name: 'page', method: 'GET', path: '/site', expect: { status: 200 } }] }]

test('marker sources survive fixed, pooled and preview selection and inline reloading', () => {
  const profile = validateProfileConfig({ target: { url, health, revision, dataset } })
  expect(profile.target).toMatchObject({ url, revision, dataset })
  expect(validateProfileConfig(profile)).toEqual(profile)
  for (const choice of [
    { pool: [{ name: 'blue', url }] },
    { urlTemplate: url.replace('example.', '{{target.name}}.example.'), namePattern: '^[a-z]+$' },
  ]) {
    const shared = validateProfileConfig({ targets: { ...choice, health, revision, dataset } })
    expect(selectTarget(shared, 'blue').target).toMatchObject({ name: 'blue', revision, dataset })
  }
})

test('marker sources reject ambiguous selectors, unsafe paths and malformed names', () => {
  for (const invalid of [
    null, 'version', {}, { path: '/version' }, { ...revision, header: 'X-Revision' },
    { ...revision, field: 9 }, { ...revision, field: ' ' }, { ...dataset, header: 'X Bad' },
    { ...revision, optional: true }, { ...dataset, header: 'set-cookie' }, { ...revision, field: 'accessToken' },
    ...[url, '//other.test', '/%2e%2e/out', '/../out', '/page#x', '/bad path'].map((path) => ({ path, field: 'v' })),
  ]) {
    expect(() => validateProfileConfig({ target: { url, health, revision: invalid } })).toThrow(/target.revision/)
    expect(() => validateProfileConfig({ targets: { pool: [{ name: 'blue', url }], health, dataset: invalid } })).toThrow(/targets.dataset/)
  }
})

test('expected dataset passes through the plan and job loader only for a single profile', () => {
  const raw = { ...base, post: 'none', criteria, expectedDataset }
  expect(parseJob(raw).expectedDataset).toBe(expectedDataset)
  expect(jobFromPlan(parsePlan({ schemaVersion: '1', criteria }), { ...base, expectedDataset }).job.expectedDataset).toBe(expectedDataset)
  for (const bad of [null, 8, {}, '', '  ', 'trailing ', 'a\nb', 'x'.repeat(257)])
    expect(() => parseJob({ ...raw, expectedDataset: bad })).toThrow(/expectedDataset/)
  expect(() => parseJob({ ...raw, profiles: [] })).toThrow(/expectedDataset/)
})

type Deployment = Awaited<ReturnType<typeof deployment>>
const up = '/shop/up'
const version = '/shop/version'
const site = '/shop/site'
const poll = { pollIntervalMs: 15 }

function deployed(app: Deployment, markers: Record<string, unknown>, job = {}, other = {}) {
  const target = { url: app.url, health, ...markers }
  return parseJob({
    ...base, repoPath: app.repoPath, evidenceDir: app.evidenceDir,
    profile: { inline: { target, ...other } }, criteria, post: 'none', ...job,
  })
}

async function evidence(app: Deployment) {
  const result = loadResult(await readFile(join(app.evidenceDir, 'result.json'), 'utf8'))
  const target = JSON.parse(await readFile(join(app.evidenceDir, 'target.json'), 'utf8'))
  expect(target).toEqual(result.target)
  return { result, target, comment: renderComment(result) }
}

test('rollout waits after health for both markers on one response before the first check', async (t) => {
  const app = await deployment(t, (res, visit) => {
    res.setHeader('x-seed', visit === 2 ? 'still seeding' : expectedDataset)
    res.end(JSON.stringify({ commit: visit === 1 ? 'old' : 'new', unrelated: 'discard this field' }))
  })
  const job = deployed(app, { revision, dataset }, { expectedDataset })
  const { result } = await runJob(job, poll)
  expect(app.requests).toEqual([up, version, version, version, site])
  expect(result.verdict).toBe('passed')
  const saved = await evidence(app)
  expect(saved.target).toEqual({
    url: app.url, comparison: 'none', revision: 'new', expectedRevision: 'new', revisionChecked: true,
    dataset: expectedDataset, expectedDataset,
  })
  for (const fact of [app.url, '`new`', '`shop seed 3`']) expect(saved.comment).toContain(fact)
  expect(JSON.stringify(saved)).not.toContain('discard this field')
  console.log({ requests: app.requests, target: saved.target, verdict: result.verdict })
})

test('revision mismatch blocks all criteria, names both revisions and runs no checks', async (t) => {
  const app = await deployment(t, (res) => res.end('{"commit":"newer"}'))
  const timeout = 300
  const start = Date.now()
  const job = deployed(app, { revision, health: { ...health, timeout: `${timeout}ms` } }, {
    criteria: [...criteria, { ...criteria[0], id: 'second' }],
  })
  const { result } = await runJob(job, { ...poll, workers: 2 })
  expect(Date.now() - start).toBeGreaterThanOrEqual(timeout - 5)
  expect(app.requests[0]).toBe(up)
  expect(app.requests.filter((path) => path === version).length).toBeGreaterThan(1)
  expect(app.requests).not.toContain(site)
  expect(result.verdict).toBe('blocked')
  expect(result.criteria).toHaveLength(2)
  for (const entry of result.criteria) expect(entry).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/newer.*expected.*"new"/) })
  const saved = await evidence(app)
  expect(saved.target).toMatchObject({ revision: 'newer', expectedRevision: 'new', revisionChecked: true })
  for (const fact of [app.url, '`newer`', '`new`']) expect(saved.comment).toContain(fact)
  console.log({ requests: app.requests, target: saved.target, verdict: result.verdict, outcomes: result.criteria })
})

test('dataset mismatch blocks on a distinct JSON endpoint even when the revision header matches', async (t) => {
  const app = await deployment(t, (res, _, path) => {
    if (path === version) res.writeHead(200, { 'X-Commit': 'new' }).end('not JSON')
    else res.end('{"seed":"other"}')
  })
  const job = deployed(app, {
    health: { ...health, timeout: '250ms' }, revision: { path: '/version', header: 'x-commit' },
    dataset: { path: '/data', field: 'seed' },
  }, { expectedDataset })
  const { result } = await runJob(job, poll)
  expect(result.verdict).toBe('blocked')
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/dataset.*other.*shop seed 3/) })
  expect(app.requests).not.toContain(site)
  expect(app.requests).toContain('/shop/data')
  const saved = await evidence(app)
  expect(saved.target).toMatchObject({ revision: 'new', dataset: 'other', expectedDataset })
  for (const fact of ['`other`', '`shop seed 3`']) expect(saved.comment).toContain(fact)
  console.log({ target: saved.target, verdict: result.verdict, outcomes: result.criteria })
})

test('unchecked revision stays explicit for existing targets with only a health probe', async (t) => {
  const app = await deployment(t, (res) => res.writeHead(404).end())
  const { result } = await runJob(deployed(app, {}), poll)
  expect(result.verdict).toBe('passed')
  expect(app.requests).toEqual([up, site])
  expect(result.target).toEqual({ url: app.url, comparison: 'none', revisionChecked: false })
  const written = loadResult(await readFile(join(app.evidenceDir, 'result.json'), 'utf8'))
  expect(written.target).toEqual(result.target)
  expect(renderComment(written)).toMatch(/revision was not checked/i)
  console.log({ requests: app.requests, target: written.target, verdict: written.verdict })
})

test('unchecked revision on a one-off run still records the observed values without comparing a synthetic head', async (t) => {
  const app = await deployment(t, (res) => res.writeHead(200, { 'X-Seed': 'demo' }).end('{"commit":"live"}'))
  const job = deployed(app, { revision, dataset }, { headRef: 'as running', baseRef: 'none' })
  expect((await runJob(job, poll)).result.verdict).toBe('passed')
  const saved = await evidence(app)
  expect(saved.target).toMatchObject({ revisionChecked: false, revision: 'live', dataset: 'demo' })
  expect(saved.target).not.toHaveProperty('expectedRevision')
  expect(saved.comment).toMatch(/revision was not checked/i)
  expect(saved.comment).toContain('`live`')
})

test('missing dataset source cannot satisfy an expectation and failed health never probes a marker', async (t) => {
  const app = await deployment(t, (res) => res.end('{"commit":"new"}'))
  const job = deployed(app, {}, { expectedDataset })
  const { result } = await runJob(job, poll)
  expect(result.verdict).toBe('blocked')
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/dataset.*source/) })
  expect(app.requests).toEqual([up])
  const down = deployed(app, { revision, health: { ...health, timeout: '40ms' } })
  expect((await runJob(down, { ...poll, probe: async () => ({ ok: false }) })).result.verdict).toBe('blocked')
  expect(app.requests).toEqual([up])
})

test.for(['redirect', 'unhealthy', 'oversized', 'wrong type', 'absent', 'truncated', 'stalled'])('invalid marker blocks before any checks (%s)', async (failure, t) => {
  const app = await deployment(t, (res) => {
    if (failure === 'redirect') res.writeHead(302, { Location: site }).end('{"commit":"new"}')
    if (failure === 'unhealthy') res.writeHead(503).end('{"commit":"new"}')
    if (failure === 'oversized') res.end(JSON.stringify({ commit: 'new', padding: 'x'.repeat(1024 * 1024) }))
    if (failure === 'wrong type') res.end('{"commit":["new"]}')
    if (failure === 'absent') res.end('{"unrelated":"new"}')
    if (failure === 'truncated') res.end('{"commit":"new"')
    if (failure === 'stalled') res.write('{"commit":')
  })
  const job = deployed(app, { revision, health: { ...health, timeout: '160ms' } })
  const { result } = await runJob(job, { pollIntervalMs: 25 })
  expect(result.verdict).toBe('blocked')
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/revision.*new/) })
  expect(result.target).toMatchObject({ revisionChecked: false, expectedRevision: 'new' })
  expect(result.target).not.toHaveProperty('revision')
  expect(app.requests).toContain(version)
  expect(app.requests).not.toContain(site)
})

test('marker evidence never reuses cached checks when a dataset changes at the same commit', async (t) => {
  const app = await deployment(t, (res, visit) => res.writeHead(200, { 'X-Seed': `seed-${visit}` }).end())
  const git = (...args: string[]) => execFileSync('git', args, { cwd: app.repoPath })
  git('init', '-q')
  git('-c', 'user.name=QA', '-c', 'user.email=qa@example.test', 'commit', '--allow-empty', '-qm', 'test')
  const opts = { ...poll, cacheDir: join(app.repoPath, 'cache') }
  for (const seed of ['seed-1', 'seed-2']) {
    const job = deployed(app, { dataset }, { headRef: 'HEAD', baseRef: 'HEAD', evidenceDir: join(app.repoPath, seed) })
    const { result } = await runJob(job, opts)
    expect(result.verdict).toBe('passed')
    expect(result.target).toMatchObject({ dataset: seed, revisionChecked: false })
  }
  expect(app.requests).toEqual([up, version, site, up, version, site])
})

test('marker evidence redacts both sides of mismatches in files, comments and reasons', async (t) => {
  const app = await deployment(t, (res) => res.writeHead(200, { 'X-Seed': 'hidden-1' }).end('{"commit":"hidden-2"}'))
  const job = deployed(app, { revision, dataset, health: { ...health, timeout: '200ms' } },
    { headRef: 'hidden-3', expectedDataset: 'hidden-4' }, { redact: { values: ['hidden-1', 'hidden-2', 'hidden-3', 'hidden-4'] } })
  const { result } = await runJob(job, poll)
  expect(result.verdict).toBe('blocked')
  const saved = await evidence(app)
  expect(JSON.stringify(saved)).not.toContain('hidden-')
  for (const path of ['target.json', 'result.json'])
    expect(await readFile(join(job.evidenceDir, path), 'utf8')).not.toContain('hidden-')
})

test('strict result loading rejects malformed markers and still reads legacy targets', () => {
  const legacy = { url, comparison: 'none' }
  const read = (extra: object) => loadResult(JSON.stringify({ schemaVersion: '1', verdict: 'passed', criteria: [], target: { ...legacy, ...extra } }))
  expect(read({}).target).toEqual(legacy)
  for (const field of ['revision', 'expectedRevision', 'dataset', 'expectedDataset'])
    for (const invalid of [false, 0, ' ', null, ['new'], 'line\nbreak'])
      expect(() => read({ revisionChecked: false, [field]: invalid })).toThrow(/target\./)
  expect(() => read({ revisionChecked: true, revision: 'old', expectedRevision: 'new' })).toThrow(/target.revision/)
  expect(() => read({ revisionChecked: false, dataset: 'demo', expectedDataset: 'qa' })).toThrow(/target.dataset/)
  for (const malformed of [
    { revisionChecked: 'true' }, { revisionChecked: true }, { revision: 'x', expectedRevision: 'x', revisionChecked: false },
    { revisionChecked: true, revision: 'x' }, { revision: 'x' },
  ]) expect(() => read(malformed)).toThrow(/target\./)
})

test('rollout never combines partial observations from different attempts in a pass or in evidence', async (t) => {
  const app = await deployment(t, (res, visit) => {
    if (visit % 2) res.end('{"commit":"new"}')
    else res.writeHead(200, { 'X-Seed': expectedDataset }).end('{}')
  })
  const job = deployed(app, { revision, dataset, health: { ...health, timeout: '300ms' } }, { expectedDataset })
  const { result } = await runJob(job, poll)
  expect(result.verdict).toBe('blocked')
  expect(app.requests.filter((path) => path === version).length).toBeGreaterThan(1)
  expect(app.requests).not.toContain(site)
  const saved = await evidence(app)
  expect([saved.target.revision, saved.target.dataset].filter(Boolean)).toHaveLength(1)
})

test('marker evidence accepts later redaction without losing strict result loading', async (t) => {
  const app = await deployment(t, (res) => res.writeHead(200, { 'X-Seed': 'tenant-4' }).end('{"commit":"build-9"}'))
  const job = deployed(app, { revision, dataset }, { headRef: 'build-9', expectedDataset: 'tenant-4' })
  expect((await runJob(job, poll)).result.verdict).toBe('passed')
  await redactEvidenceDir(app.evidenceDir, redactionRules({ values: ['tenant-4', 'build-9'] }))
  const saved = await evidence(app)
  expect(saved.target.revisionChecked).toBe(true)
  expect(JSON.stringify(saved)).not.toMatch(/tenant-4|build-9/)
})

test('rollout retries inside a short health timeout even with the default poll interval', async (t) => {
  const app = await deployment(t, (res, visit) => res.end(JSON.stringify({ commit: visit === 1 ? 'old' : 'new' })))
  const job = deployed(app, { revision, health: { ...health, timeout: '400ms' } })
  expect((await runJob(job)).result.verdict).toBe('passed')
  expect(app.requests).toEqual([up, version, version, site])
})

test('marker evidence keeps quoted identifiers redacted in a blocked reason and comment', async (t) => {
  const marker = 'seed"internal'
  const app = await deployment(t, (res) => res.end(JSON.stringify({ commit: marker })))
  const job = deployed(app, { revision, health: { ...health, timeout: '160ms' } },
    {}, { redact: { values: [marker] } })
  const { result } = await runJob(job, poll)
  expect(result.verdict).toBe('blocked')
  const saved = await evidence(app)
  expect(JSON.stringify(saved)).not.toContain('internal')
  expect(saved.comment).not.toContain('Checked against the running target')
})
