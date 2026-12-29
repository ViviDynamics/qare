import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { withExampleSite } from '../../../examples/target-sets/site.mjs'
import {
  ProfileValidationError,
  bootApp,
  boundaryPolicyOfJob,
  checkCriteria,
  parseJob,
  buildReadinessReport,
  loadProfile,
  loadResult,
  pathOnTarget,
  readinessInventory,
  renderComment,
  selectTarget,
  runJob,
  stopApp,
  validateProfileConfig,
  type EgressAttempt,
  type FlowPage,
  type FlowTrace,
  type Job,
  type JobCriterion,
  type QaProfile,
} from '../src/index.js'

// Test files carry no network literals (the offline scanner), so URLs are
// joined at runtime and every probe and page is a fake.
const TARGET_URL = ['https:', '//wiki.example.test'].join('')
const HEALTH_URL = `${TARGET_URL}/health`
const PAGE_URL = `${TARGET_URL}/wiki/Ada_Lovelace`

const TARGET_CONFIG = {
  target: { url: TARGET_URL, health: { http: '/health', timeout: '1s' }, hosts: ['*.cdn.example.test'] },
}

const made: string[] = []

afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}

async function makeJob(criteria: JobCriterion[], profile: QaProfile | unknown = validateProfileConfig(TARGET_CONFIG)): Promise<Job> {
  const repoPath = await tempDir('qare-target-')
  await writeFile(join(repoPath, 'echo-args.mjs'), 'console.log(process.argv.slice(2).join(" "))\n')
  return {
    id: 'job-target',
    repoPath,
    baseRef: 'main',
    headRef: 'HEAD',
    profile: { inline: profile },
    criteria,
    evidenceDir: join(repoPath, 'evidence'),
    post: 'none',
  }
}

const UP = { probe: async () => ({ ok: true }), pollIntervalMs: 1 }
const DOWN = { probe: async () => ({ ok: false }), pollIntervalMs: 5 }
const NEVER_COMPOSE = {
  runCompose: async () => {
    throw new Error('a target run must not boot anything')
  },
}

function fakeSession(opened: string[], outbound: EgressAttempt[] | null = [], opts: { hang?: boolean } = {}) {
  return async () => {
    const page: FlowPage = {
      open: async (url) => {
        opened.push(url)
      },
      click: async () => {},
      type: async () => {},
      choose: async () => {},
      waitFor: async () => {},
      assertText: async () => {
        if (opts.hang) await new Promise(() => {})
      },
      assertElement: async () => {},
      screenshot: async (path) => writeFile(path, 'png'),
    }
    const trace: FlowTrace = { start: async () => 'trace', stop: async () => {} }
    return { page, trace, dispose: async () => {}, ...(outbound === null ? {} : { outbound: () => outbound }) }
  }
}

test('a target profile needs only the target: no compose, seed, login, stubs, visual or suites (#122)', () => {
  const profile = validateProfileConfig(TARGET_CONFIG)

  expect(profile.app).toBeUndefined()
  expect(profile.target).toEqual({
    url: TARGET_URL,
    // A path is a page on the target.
    health: { http: HEALTH_URL, timeout: '1s' },
    hosts: ['*.cdn.example.test'],
  })
  expect(profile.stubs).toEqual([])
  expect(profile.suites).toEqual([])
})

test('a loaded target profile validates again when a job passes it inline', () => {
  const profile = validateProfileConfig(TARGET_CONFIG)
  expect(validateProfileConfig(profile)).toEqual(profile)
})

test('a profile holding only QA.md and a target config loads, with no fixtures or stubs directory', async () => {
  const dir = await tempDir('qare-target-profile-')
  await writeFile(join(dir, 'QA.md'), '# QA\n')
  await writeFile(join(dir, 'config.yml'), `target:\n  url: ${TARGET_URL}\n  health: { http: /health, timeout: 30s }\n`)

  const profile = await loadProfile(dir)

  expect(profile.target?.url).toBe(TARGET_URL)
  expect(profile.target?.hosts).toEqual([])
})

test.each([
  [{ target: { url: 'wiki.example.test', health: { http: '/health', timeout: '1s' } } }, 'target.url'],
  [{ target: { url: 'ftp://wiki.example.test', health: { http: '/health', timeout: '1s' } } }, 'target.url'],
  [{ target: { url: TARGET_URL } }, 'target.health'],
  [{ target: { url: TARGET_URL, health: { http: 'health', timeout: '1s' } } }, 'target.health.http'],
  [{ target: { url: TARGET_URL, health: { http: '/health', timeout: 'soon' } } }, 'target.health.timeout'],
  [{ target: { url: TARGET_URL, health: { http: '/health', timeout: '1s' }, hosts: 'cdn' } }, 'target.hosts'],
  [{ ...TARGET_CONFIG, app: {} }, 'target'],
  [{ ...TARGET_CONFIG, stubs: [{ service: 'billing', hosts: ['x'], provided_by: { compose_service: 'y' } }] }, 'stubs'],
])('a target profile mistake names the field (%#)', (config, field) => {
  let error: unknown
  try {
    validateProfileConfig(config)
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(ProfileValidationError)
  expect((error as ProfileValidationError).field).toBe(field)
})

test('a target that answers is up without anything booting, and stopping it stops nothing', async () => {
  const profile = validateProfileConfig(TARGET_CONFIG)
  const probed: string[] = []

  const outcome = await bootApp(profile, {
    ...NEVER_COMPOSE,
    probe: async (url) => {
      probed.push(url)
      return { ok: true }
    },
  })
  await stopApp(profile, NEVER_COMPOSE)

  expect(outcome.kind).toBe('up')
  expect(probed).toEqual([HEALTH_URL])
})

test('a target that is down blocks the run naming the URL, and no criterion is failed', async () => {
  const job = await makeJob([
    { id: 'c1', text: 'the article opens', checks: [{ kind: 'command', run: 'node echo-args.mjs never' }] },
    { id: 'c2', text: 'search finds it', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '/' }] }] },
  ])

  const { result } = await runJob(job, { ...NEVER_COMPOSE, ...DOWN, flowSession: fakeSession([]) })

  expect(result.verdict).toBe('blocked')
  expect(result.criteria.every((criterion) => criterion.outcome === 'unverified')).toBe(true)
  for (const criterion of result.criteria) {
    expect((criterion as { reason: string }).reason).toContain(`target ${TARGET_URL} is not reachable`)
    expect((criterion as { reason: string }).reason).toContain(HEALTH_URL)
  }
  expect(result.target).toEqual({ url: TARGET_URL, comparison: 'none' })
})

test('a single target.url still drives the probe and both checks without a name or base comparison (#609)', async () => {
  const opened: string[] = []
  const job = await makeJob([
    {
      id: 'c1',
      text: 'the article is served',
      checks: [{ kind: 'command', run: 'node echo-args.mjs {{run.target_url}}/wiki/Ada_Lovelace' }],
    },
    {
      id: 'c2',
      text: 'the article opens in a browser',
      checks: [
        {
          kind: 'flow',
          actions: [
            { action: 'open', url: '/wiki/Ada_Lovelace' },
            { action: 'assertText', text: 'Ada Lovelace' },
          ],
        },
      ],
    },
  ])

  const probes: string[] = []
  const { result } = await runJob(job, {
    ...NEVER_COMPOSE,
    probe: async (url) => {
      probes.push(String(url))
      return { ok: true }
    },
    flowSession: fakeSession(opened, [
      { host: 'wiki.example.test', port: 443, protocol: 'https' },
      { host: 'img.cdn.example.test', port: 443, protocol: 'https' },
    ]),
  })

  expect(probes).toEqual([HEALTH_URL])
  expect(result.verdict).toBe('passed')
  expect(result.criteria.map((criterion) => criterion.outcome)).toEqual(['proven', 'proven'])
  expect(await readFile(join(job.evidenceDir, 'checks/c1/0/stdout.txt'), 'utf8')).toBe(`${PAGE_URL}\n`)
  expect(opened).toEqual([PAGE_URL])
  expect(result.target).toEqual({ url: TARGET_URL, comparison: 'none' })

  const outbound = JSON.parse(await readFile(join(job.evidenceDir, 'checks/c2/0/outbound.json'), 'utf8'))
  expect(outbound.reached.map((entry: { host: string; declared: boolean }) => [entry.host, entry.declared])).toEqual([
    ['img.cdn.example.test', true],
    ['wiki.example.test', true],
  ])
  expect(result.criteria[1]).toMatchObject({ evidence: expect.arrayContaining(['checks/c2/0/outbound.json']) })

  const written = loadResult(await readFile(join(job.evidenceDir, 'result.json'), 'utf8'))
  expect(written.target).toEqual({ url: TARGET_URL, comparison: 'none' })
  await expect(readFile(join(job.evidenceDir, 'target.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(renderComment(written)).not.toContain('Selected target')
  expect(renderComment(written)).toContain('there is no base comparison')
})

test('a flow that reaches a host the target profile does not declare refuses the run, naming the host', async () => {
  const job = await makeJob([
    { id: 'c1', text: 'the article opens', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '/' }] }] },
  ])

  const { result } = await runJob(job, {
    ...NEVER_COMPOSE,
    ...UP,
    flowSession: fakeSession([], [
      { host: 'wiki.example.test', port: 443, protocol: 'https' },
      { host: 'tracker.example.test', port: 443, protocol: 'https' },
      { host: 'tracker.example.test', port: 443, protocol: 'https' },
    ]),
  })

  expect(result.verdict).toBe('refused')
  expect(result.criteria[0]).toMatchObject({
    outcome: 'unverified',
    reason: expect.stringContaining('refused: undeclared host: tracker.example.test:443 (https)'),
  })
  // Not a missing stub: a target has no stubs, so no stub issue is filed for it.
  expect((result.criteria[0] as { reason: string }).reason).not.toContain('missing stub')
})

test('{{run.target_url}} exists only in a target run: a booted profile refuses it at plan time', async () => {
  const booted = {
    app: {
      boot: { compose: 'compose.yml', service: 'web' },
      health: { http: HEALTH_URL, timeout: '1s' },
      seed: { command: 'true' },
      login: { fixture: 'fixtures/users.yml', role: 'admin' },
    },
    stubs: [],
    visual: { widths: [], themes: [] },
    suites: [],
  }
  const job = await makeJob(
    [{ id: 'c1', text: 'x', checks: [{ kind: 'command', run: 'node echo-args.mjs {{run.target_url}}' }] }],
    booted,
  )

  const { result } = await runJob(job, { ...NEVER_COMPOSE, ...UP })

  expect(result.verdict).toBe('refused')
  expect((result.criteria[0] as { reason: string }).reason).toContain('{{run.target_url}}')
})

test('a target URL carrying credentials is redacted in the result', async () => {
  const url = ['https:', '//qa:hunter2secret@wiki.example.test'].join('')
  const job = await makeJob([], validateProfileConfig({ target: { url, health: { http: '/health', timeout: '1s' } } }))

  const { result } = await runJob(job, { ...NEVER_COMPOSE, ...UP })

  expect(result.target?.url).not.toContain('hunter2secret')
})

test('readiness calls a target profile ready: no compose file and no stubs are gaps', async () => {
  const repo = await tempDir('qare-target-ready-')
  await mkdir(join(repo, '.qa'))
  await writeFile(join(repo, '.qa', 'QA.md'), '# QA\n')
  await writeFile(join(repo, '.qa', 'config.yml'), `target:\n  url: ${TARGET_URL}\n  health: { http: /health, timeout: 30s }\n`)
  // An origin the source reaches is the deployed app's business, not a stub gap.
  await writeFile(join(repo, 'client.js'), `const api = '${['https:', '//api.vendor.example.test'].join('')}/v1'\n`)

  const inventory = await readinessInventory(repo)

  expect(inventory.gaps).toEqual([])
  expect(inventory.profile.target?.url).toBe(TARGET_URL)
  const report = buildReadinessReport(inventory)
  expect(report).toContain(`target ${TARGET_URL}: already running`)
  expect(report).toContain('## Gaps\n- none')
})

test('a result carrying a target with any comparison but none is rejected', () => {
  const text = JSON.stringify({ schemaVersion: '1', verdict: 'passed', criteria: [], target: { url: TARGET_URL, comparison: 'base' } })
  expect(() => loadResult(text)).toThrow(/target\.comparison/)
})

test('the Wikipedia example is a target profile that loads with nothing but QA.md and config.yml', async () => {
  const dir = new URL('../../../examples/wikipedia/.qa', import.meta.url).pathname
  const profile = await loadProfile(dir)
  expect(profile.app).toBeUndefined()
  expect(profile.target?.health.http).toBe(`${profile.target?.url}/wiki/Main_Page`)
  expect(profile.target?.hosts).toContain('*.wikimedia.org')
})

test('a path on a target served under a sub-path stays below it, and a colon in it is not a scheme', () => {
  const app = ['https:', '//org.example.test/app/'].join('')
  expect(pathOnTarget(app, '/login')).toBe(`${app}login`)
  expect(pathOnTarget(app.slice(0, -1), '/login')).toBe(`${app}login`)
  expect(pathOnTarget(TARGET_URL, '/wiki/Special:Search?search=Ada')).toBe(`${TARGET_URL}/wiki/Special:Search?search=Ada`)
  // A protocol-relative path never leaves the target's origin.
  expect(pathOnTarget(TARGET_URL, '//elsewhere.test/x')).toBe(`${TARGET_URL}/elsewhere.test/x`)
  expect(validateProfileConfig({ target: { url: app, health: { http: '/up', timeout: '1s' } } }).target?.health.http).toBe(`${app}up`)
})

test('a flow that times out still has what its browser reached held against the declared hosts', async () => {
  const job = await makeJob([
    {
      id: 'c1',
      text: 'x',
      checks: [{ kind: 'flow', timeoutMs: 50, actions: [{ action: 'open', url: '/' }, { action: 'assertText', text: 'never' }] }],
    },
  ])

  const { result } = await runJob(job, {
    ...NEVER_COMPOSE,
    ...UP,
    flowSession: fakeSession([], [{ host: 'tracker.example.test', port: 443, protocol: 'https' }], { hang: true }),
  })

  expect(result.verdict).toBe('refused')
  expect((result.criteria[0] as { reason: string }).reason).toContain('undeclared host: tracker.example.test')
})

test('a flow backend that cannot report its outbound traffic leaves a target run unverified, never passed', async () => {
  const job = await makeJob([{ id: 'c1', text: 'x', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '/' }] }] }])

  const { result } = await runJob(job, { ...NEVER_COMPOSE, ...UP, flowSession: fakeSession([], null) })

  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('does not report the hosts') })
  expect(result.verdict).not.toBe('passed')
})

test('flow strings and suite commands take run values, and an unknown one refuses the run at plan time with the target noted', async () => {
  const opened: string[] = []
  const withSuite = validateProfileConfig({
    ...TARGET_CONFIG,
    suites: [{ name: 'e2e', command: 'node echo-args.mjs {{run.target_url}}', kind: 'flow' }],
  })
  const job = await makeJob(
    [
      { id: 'c1', text: 'x', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '{{run.target_url}}/wiki/Ada_Lovelace' }] }] },
      { id: 'c2', text: 'y', checks: [{ kind: 'flow', suite: 'e2e' }] },
    ],
    withSuite,
  )

  const { result } = await runJob(job, { ...NEVER_COMPOSE, ...UP, flowSession: fakeSession(opened) })

  expect(result.verdict).toBe('passed')
  expect(opened).toEqual([PAGE_URL])

  const bad = await makeJob([{ id: 'c1', text: 'x', checks: [{ kind: 'flow', actions: [{ action: 'assertText', text: '{{run.nope}}' }] }] }])
  const refused = await runJob(bad, { ...NEVER_COMPOSE, ...UP, flowSession: fakeSession([]) })
  expect(refused.result.verdict).toBe('refused')
  expect((refused.result.criteria[0] as { reason: string }).reason).toContain('actions[0].text')
  expect(refused.result.target).toEqual({ url: TARGET_URL, comparison: 'none' })
})

test('a flow on a target served under a sub-path opens its pages below it', async () => {
  const app = ['https:', '//org.example.test/app'].join('')
  const opened: string[] = []
  const job = await makeJob(
    [{ id: 'c1', text: 'x', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '/login' }] }] }],
    validateProfileConfig({ target: { url: app, health: { http: '/up', timeout: '1s' } } }),
  )

  await runJob(job, { ...NEVER_COMPOSE, ...UP, flowSession: fakeSession(opened) })

  expect(opened).toEqual([`${app}/login`])
})

test('braces that are not run references pass through a suite command and flow text untouched', async () => {
  const withSuite = validateProfileConfig({
    ...TARGET_CONFIG,
    suites: [{ name: 'e2e', command: "node echo-args.mjs {{.Names}} {{run.target_url}}", kind: 'flow' }],
  })
  const job = await makeJob(
    [
      { id: 'c1', text: 'x', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '/' }, { action: 'assertText', text: 'Hello {{name}}' }] }] },
      { id: 'c2', text: 'y', checks: [{ kind: 'flow', suite: 'e2e' }] },
    ],
    withSuite,
  )

  const { result } = await runJob(job, { ...NEVER_COMPOSE, ...UP, flowSession: fakeSession([]) })

  expect(result.verdict).toBe('passed')
  // The evidence names the command that ran, not its template.
  const suite = JSON.parse(await readFile(join(job.evidenceDir, 'checks/c2/0/suite.txt'), 'utf8'))
  expect(suite.command).toBe(`node echo-args.mjs {{.Names}} ${TARGET_URL}`)
})

test('a path that climbs out of the target is refused: in a flow at plan time, in the health check at load', async () => {
  const app = ['https:', '//org.example.test/app/'].join('')
  expect(pathOnTarget(app, '/../admin')).toBeUndefined()
  expect(pathOnTarget(app, '/%2e%2e/admin')).toBeUndefined()
  expect(() => validateProfileConfig({ target: { url: app, health: { http: '/../up', timeout: '1s' } } })).toThrow(
    expect.objectContaining({ field: 'target.health.http' }),
  )

  const opened: string[] = []
  const job = await makeJob(
    [{ id: 'c1', text: 'x', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '/../admin' }] }] }],
    validateProfileConfig({ target: { url: app, health: { http: '/up', timeout: '1s' } } }),
  )
  const { result } = await runJob(job, { ...NEVER_COMPOSE, ...UP, flowSession: fakeSession(opened) })

  expect(result.verdict).toBe('refused')
  expect((result.criteria[0] as { reason: string }).reason).toContain('actions[0].url')
  expect(opened).toEqual([])
})

test('{{run.target_url}} carries no trailing slash, so a path after it never doubles one', async () => {
  const opened: string[] = []
  const job = await makeJob(
    [{ id: 'c1', text: 'x', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '{{run.target_url}}/wiki/Ada_Lovelace' }] }] }],
    validateProfileConfig({ target: { url: `${TARGET_URL}/`, health: { http: '/health', timeout: '1s' } } }),
  )

  await runJob(job, { ...NEVER_COMPOSE, ...UP, flowSession: fakeSession(opened) })

  expect(opened).toEqual([PAGE_URL])
})

const pool = {
  health: { http: '/up', timeout: '2s' },
  hosts: ['shared.example.test'],
  pool: [
    { name: 'one', url: TARGET_URL },
    { name: 'two', url: TARGET_URL.replace('wiki', 'two') + '/site', hosts: ['two-cdn.example.test'] },
  ],
}
const previews = {
  health: pool.health,
  urlTemplate: TARGET_URL.replace('wiki', 'qa-{{target.name}}'),
  namePattern: '^[a-z0-9-]{1,20}$',
}

test('a reviewed pool requires an exact name and never shares member overrides (#609)', () => {
  const profile = validateProfileConfig({ targets: pool })
  expect(() => selectTarget(profile)).toThrow(/--target-name.*one.*two/)
  expect(() => selectTarget(profile, 'third')).toThrow(/third.*one.*two/)
  expect(selectTarget(profile, 'one').target?.hosts).toEqual(pool.hosts)
  const chosen = selectTarget(profile, 'two')
  expect(chosen.targets).toBeUndefined()
  expect(chosen.target).toEqual({ name: 'two', url: pool.pool[1]!.url, hosts: ['two-cdn.example.test'], health: { http: pool.pool[1]!.url + '/up', timeout: '2s' } })
  expect(profile.target).toBeUndefined()
  const single = validateProfileConfig(TARGET_CONFIG)
  expect(selectTarget(single)).toBe(single)
  expect(() => selectTarget(single, 'one')).toThrow(/one.*no target set/)
})

test('only a bounded name inside the reviewed DNS suffix can select a preview (#609)', () => {
  const profile = validateProfileConfig({ targets: previews })
  expect(selectTarget(profile, 'pr-31').target?.url).toBe(TARGET_URL.replace('wiki', 'qa-pr-31'))
  for (const name of ['a.b', 'a@evil', 'a:b', 'a/b', 'a\n', 'X', 'a'.repeat(21), '']) {
    expect(() => selectTarget(profile, name)).toThrow(/namePattern/)
  }
  const numbered = validateProfileConfig({ targets: { ...previews, namePattern: '^pr-[0-9]+$' } })
  expect(() => selectTarget(numbered, 'pr-a')).toThrow(/pr-a/)
  expect(selectTarget(numbered, 'pr-7').target?.name).toBe('pr-7')
})

test('invalid or ambiguous sets fail at profile load including unused members (#609)', () => {
  for (const targets of [
    { ...pool, pool: [] }, { ...pool, pool: [...pool.pool, pool.pool[0]] },
    { ...pool, pool: [...pool.pool, { name: 'bad', url: 'invalid' }] },
    { ...pool, health: TARGET_CONFIG.target.health.timeout }, { ...pool, health: { http: HEALTH_URL, timeout: '2s' } },
    { ...previews, ...pool }, { ...previews, namePattern: '^(a+)+$' },
    ...[TARGET_URL, previews.urlTemplate + '/{{target.name}}', TARGET_URL + '/{{target.name}}',
      TARGET_URL + ':{{target.name}}', TARGET_URL.replace('wiki.example.test', '{{target.name}}'),
      previews.urlTemplate.replace('qa-', 'user@qa-')].map((urlTemplate) => ({ ...previews, urlTemplate })),
  ]) expect(() => validateProfileConfig({ targets })).toThrow(ProfileValidationError)
  for (const other of [TARGET_CONFIG, { client: {} }, { app: {} }]) {
    expect(() => validateProfileConfig({ targets: pool, ...other })).toThrow(ProfileValidationError)
  }
})

test('readiness reports a set without choosing a default or looking for a stack (#609)', async () => {
  const repo = await tempDir('qare-target-ready-')
  await mkdir(join(repo, '.qa'))
  await writeFile(join(repo, '.qa', 'QA.md'), '# QA\n')
  await writeFile(join(repo, '.qa', 'config.yml'), JSON.stringify({ targets: pool }))
  const inventory = await readinessInventory(repo)
  expect(inventory.gaps).toEqual([])
  expect(buildReadinessReport(inventory)).toContain('--target-name')
})

const namedChecks: JobCriterion[] = [
  { id: 'page', text: 'the page opens', checks: [{ kind: 'flow', actions: [{ action: 'open', url: '/page' }, { action: 'assertText', text: 'page' }] }] },
  { id: 'address', text: 'the address is correct', checks: [{ kind: 'command', run: 'node echo-args.mjs {{run.target_url}}' }] },
]

const documentedTargets = [
  ['pool', 'green', 'green.example.test', 'static.example.test'],
  ['pool', 'blue', 'blue.example.test', 'blue-static.example.test'],
  ['preview', 'pr-42', 'qa-pr-42.example.test', 'static.example.test'],
] as const

test('the documented target examples reach a claimed pool slot and a pull request preview over real HTTP (#609)', async () => {
  const spec = await readFile(new URL('../../../docs/SPEC.md', import.meta.url), 'utf8')
  for (const [example, targetName, host, asset] of documentedTargets) {
    const source = new URL(`../../../examples/target-sets/${example}/.qa/`, import.meta.url)
    const config = await readFile(new URL('config.yml', source), 'utf8')
    expect(spec).toContain('```yaml\n' + config.trimEnd() + '\n```')
    await withExampleSite(config, host, async ({ config: local, url, requests }) => {
      const job = await makeJob([{
        id: 'site', text: 'The selected site answers', checks: [{
          kind: 'http', method: 'GET', path: '/site',
          expect: { status: 200, json: [{ path: 'hostname', equals: host }] },
        }],
      }])
      const dir = join(job.repoPath, '.qa')
      await cp(source, dir, { recursive: true })
      await writeFile(join(dir, 'config.yml'), local)
      const { result } = await runJob({ ...job, profile: { path: '.qa' }, targetName }, NEVER_COMPOSE)
      expect(result.verdict).toBe('passed')
      expect(result.criteria).toMatchObject([{ id: 'site', outcome: 'proven' }])
      expect(result.target).toEqual({ name: targetName, url, hosts: [host, asset], comparison: 'none' })
      expect(requests).toEqual([['GET', '/up', host, 200], ['GET', '/site', host, 200]])
      for (const [method, path, hostname, status] of requests)
        console.info(`${method} ${path} at ${hostname} returned ${status}`)
    })
  }
})

test('the original HTTPS addresses and asset hosts reach the browser and command checks (#609)', async () => {
  for (const [example, targetName, host, asset] of documentedTargets) {
    const source = new URL(`../../../examples/target-sets/${example}/.qa/`, import.meta.url)
    const job = await makeJob(namedChecks)
    await cp(source, join(job.repoPath, '.qa'), { recursive: true })
    const selected = { ...job, profile: { path: '.qa' }, targetName }
    const url = ['https:', '//', host].join('')
    const probes: string[] = []
    const opened: string[] = []
    const { result } = await runJob(selected, {
      ...NEVER_COMPOSE,
      probe: async (address) => {
        probes.push(String(address))
        return { ok: true }
      },
      flowSession: fakeSession(opened, [{ host: asset, port: 443, protocol: 'https' }]),
    })
    expect(probes).toEqual([url + '/up'])
    expect(opened).toEqual([url + '/page'])
    expect(result.verdict).toBe('passed')
    expect(result.target).toEqual({ name: targetName, url, hosts: [host, asset], comparison: 'none' })
    expect(await readFile(join(job.evidenceDir, 'checks/address/0/stdout.txt'), 'utf8')).toBe(url + '\n')
  }
})

test('the job records the same selected target in evidence and comments as in the VM policy (#609)', async () => {
  const job = parseJob({ ...await makeJob(namedChecks, { targets: pool }), targetName: 'two' })
  expect(job.targetName).toBe('two')
  const url = pool.pool[1]!.url
  const hosts = ['two.example.test', 'two-cdn.example.test']
  const policy = await boundaryPolicyOfJob(job)
  expect(policy.allowed.map((it) => it.host).sort()).toEqual([...hosts].sort())
  const opened: string[] = []
  const probed: string[] = []
  const { result } = await runJob(job, { ...NEVER_COMPOSE, flowSession: fakeSession(opened), probe: async (url) => {
    probed.push(String(url))
    return { ok: true }
  } })
  expect(probed).toEqual([url + '/up'])
  expect(opened).toEqual([url + '/page'])
  expect(result.verdict).toBe('passed')
  expect(await readFile(join(job.evidenceDir, 'checks/address/0/stdout.txt'), 'utf8')).toBe(url + '\n')
  const target = { name: 'two', url, hosts, comparison: 'none' }
  const written = loadResult(await readFile(join(job.evidenceDir, 'result.json'), 'utf8'))
  expect(written.target).toEqual(target)
  expect(JSON.parse(await readFile(join(job.evidenceDir, 'target.json'), 'utf8'))).toEqual(target)
  for (const fact of ['`two`', url, ...hosts]) expect(renderComment(written)).toContain(fact)
  expect(() => loadResult(JSON.stringify({ ...written, target: { ...target, hosts: undefined } }))).toThrow(/target.hosts/)
})

test('a missing or unknown choice refuses a job and VM policy before any probe (#609)', async () => {
  let probes = 0
  const raw = await makeJob(namedChecks, { targets: pool })
  for (const targetName of [undefined, 'elsewhere']) {
    const job = parseJob({ ...raw, targetName })
    const { result } = await runJob(job, { ...NEVER_COMPOSE, probe: async () => { probes++; return { ok: true } } })
    const message = targetName ? /"elsewhere" is outside pool \[one, two\]/ : /--target-name.*pool \[one, two\]/
    expect(result.verdict).toBe('refused')
    expect(result.criteria).toHaveLength(2)
    for (const criterion of result.criteria) expect(criterion).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(message) })
    expect(await boundaryPolicyOfJob(job)).toMatchObject({ refuse: expect.stringMatching(message), allowed: [] })
  }
  expect(probes).toBe(0)
  expect(() => parseJob({ ...raw, targetName: 7 })).toThrow(/targetName/)
  expect(() => parseJob({ ...raw, profiles: [], targetName: 'one' })).toThrow(/targetName/)
})

test('a one-off check selects before consulting a planner and retains the preview even if planning fails (#609)', async () => {
  const repoPath = await tempDir('qare-preview-')
  const profileDir = join(repoPath, '.qa')
  await mkdir(profileDir)
  await writeFile(join(profileDir, 'QA.md'), '# QA\n')
  await writeFile(join(profileDir, 'config.yml'), JSON.stringify({ targets: previews }))
  let calls = 0
  const opts = { repoPath, profileDir, evidenceDir: join(repoPath, 'evidence'), criteria: ['a page'], run: UP,
    planner: { run: async () => { calls++; throw new Error('offline') } }, verifier: 'none' as const }
  await expect(checkCriteria(opts)).rejects.toThrow(/--target-name/)
  await expect(checkCriteria({ ...opts, targetName: 'other.host' })).rejects.toThrow(/other.host/)
  expect(calls).toBe(0)
  const { executed } = await checkCriteria({ ...opts, targetName: 'pr-4' })
  expect(calls).toBeGreaterThan(0)
  expect(executed.target).toMatchObject({ name: 'pr-4', hosts: ['qa-pr-4.example.test'], url: TARGET_URL.replace('wiki', 'qa-pr-4') })
})

test('a target set in a grouped job gives the group a refusal without a default (#609)', async () => {
  const job = await makeJob(namedChecks, { targets: pool })
  if ('profiles' in job) throw new Error('expected a single test profile')
  const { profile, criteria, ...base } = job
  const { result } = await runJob({ ...base, profiles: [{ name: 'pooled', profile, criteria }] }, NEVER_COMPOSE)
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('single') })
})

test('a selected name and hosts pass through the same evidence sweep as the URL (#609)', async () => {
  const job = parseJob({ ...await makeJob(namedChecks, { targets: previews, redact: { values: ['hidden-47'] } }), targetName: 'hidden-47' })
  const { result } = await runJob(job, { ...UP, ...NEVER_COMPOSE, flowSession: fakeSession([]) })
  expect(result.target?.name).toBeDefined()
  expect(renderComment(result)).not.toContain('hidden-47')
  for (const file of ['target.json', 'result.json', 'values.json'])
    expect(await readFile(join(job.evidenceDir, file), 'utf8')).not.toContain('hidden-47')
})

test('a misspelled or invalid override cannot silently inherit shared hosts (#609)', () => {
  for (const bad of [{ hosts: null }, { host: [] }, { hosts: ['*'] }, { hosts: ['host/path'] }]) {
    const entry = { name: 'blue', url: TARGET_URL, ...bad }
    expect(() => validateProfileConfig({ targets: { ...pool, pool: [entry] } })).toThrow(/hosts?/)
  }
  const profile = validateProfileConfig({ targets: { ...pool, pool: [{ ...pool.pool[0], hosts: [] }] } })
  expect(selectTarget(profile, 'one').target?.hosts).toEqual([])
})

test('a preview label the URL parser cannot use still names the rejected selection and set (#609)', async () => {
  const targets = { ...previews, urlTemplate: previews.urlTemplate.replace('qa-', '') }
  const job = parseJob({ ...await makeJob(namedChecks, { targets }), targetName: 'xn--a' })
  const policy = await boundaryPolicyOfJob(job)
  expect(policy).toMatchObject({ allowed: [], refuse: expect.stringMatching(/xn--a.*namePattern/) })
  const { result } = await runJob(job, NEVER_COMPOSE)
  expect(result.verdict).toBe('refused')
})
