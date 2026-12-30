import { expect, test } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseJob, validateProfileConfig, loadResult, redactResult, valueRules, renderComment, runJob, type BootOpts, type Job } from '../src/index.js'

const api = { service: 'api', repository: 'acme/api', revision: 'releases/v2', image: 'ghcr.io/acme/api:{revision}' }
const config = {
  app: {
    boot: { compose: 'compose.qa.yml', service: 'web' },
    health: { http: ['http:', '//localhost:3000/up'].join(''), timeout: '10s' },
    seed: { command: 'true' },
  },
  stubs: [], visual: { widths: [], themes: [] }, suites: [],
  base: { criteria: 'all' }, companions: [api],
}
const raw = {
  id: 'demo', repoPath: '.', post: 'none', headRef: 'new', baseRef: 'old', evidenceDir: 'evidence', profile: { path: '.qa' },
  criteria: [{ id: 'home', text: 'the home page loads', checks: [{ kind: 'command', run: 'true' }] }],
}

test('companion declarations survive profile and job loading without resolving refs', () => {
  const profile = validateProfileConfig(config)
  expect(profile.companions).toEqual([api])
  expect(validateProfileConfig(profile)).toEqual(profile)
  expect(parseJob({ ...raw, pairs: { api: 42 } }).pairs).toEqual({ api: 42 })
})

test('companion declarations reject ambiguous or unsafe replacements', () => {
  for (const patch of [
    { service: 'web' }, { service: '../api' }, { repository: 'api' }, { repository: 'a/..' }, { repository: 'a/b/c' },
    { revision: 'bad ref' }, { revision: '../main' }, { revision: 'main?x' }, { image: 'api:latest' },
    { image: 'ghcr.io/{revision}:main' }, { image: '--flag:{revision}' }, { image: 'repo:{revision}{revision}' },
    { pullRequest: 9 },
  ]) expect(() => validateProfileConfig({ ...config, companions: [{ ...api, ...patch }] })).toThrow(/companions/)
  expect(() => validateProfileConfig({ ...config, companions: [api, api] })).toThrow(/companions/)
  expect(() => validateProfileConfig({ ...config, app: { ...config.app, boot: { command: 'start', image: 'node:22', port: 3000 } } })).toThrow(/companions/)
  expect(() => validateProfileConfig({ target: {}, companions: [api] })).toThrow(/companions/)
  for (const pairs of [{ api: '42' }, { api: 0 }, { api: 1.5 }, { 'bad name': 1 }, [], 'api=2'])
    expect(() => parseJob({ ...raw, pairs })).toThrow(/pairs/)
})

const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const sha = (revision: string) => 'sha256:' + revision.padEnd(64, '0')

async function exercise(paired: boolean, failure?: 'pull' | 'service' | 'unknown') {
  const dir = await mkdtemp(join(tmpdir(), 'qare-companion-'))
  const baseDir = await mkdtemp(join(tmpdir(), 'qare-companion-base-'))
  const overrides: string[] = []
  const pulls: string[] = []
  const requests: string[] = []
  const profile = validateProfileConfig(config)
  const job: Job = {
    ...parseJob(raw), profile: { inline: profile }, evidenceDir: join(dir, 'out'), repoPath: dir,
    ...(paired ? { pairs: { [failure === 'unknown' ? 'missing' : 'api']: 12 } } : {}),
  }
  const runCompose: NonNullable<BootOpts['runCompose']> = async (args) => {
    if (args.includes('--wait')) {
      const files = args.filter((_, i) => args[i - 1] === '-f')
      overrides.push(files.length > 1 ? await readFile(files[1]!, 'utf8') : 'no replacement')
    }
    const services = failure === 'service' ? { web: {} } : { web: {}, api: { build: { context: '.' } } }
    return { code: 0, stdout: args.includes('config') ? JSON.stringify({ services }) : '', stderr: '' }
  }
  try {
    const { result } = await runJob(job, {
      base: { repoPath: baseDir },
      resolveCompanion: async (ref) => {
        requests.push(ref.pullRequest === undefined ? ref.revision : '#' + ref.pullRequest)
        return ref.pullRequest === undefined ? base : head
      },
      runDocker: async (args) => {
        const ref = args.at(-1)!
        if (args[0] === 'pull') pulls.push(ref)
        const commit = ref.endsWith(head) ? head : base
        const code = failure === 'pull' && commit === head && args[0] === 'pull' ? 1 : 0
        return { code, stdout: JSON.stringify([{ RepoDigests: ['ghcr.io/acme/api@' + sha(commit)] }]), stderr: '' }
      },
      runCompose, probe: async () => ({ ok: true }),
    })
    const saved = loadResult(await readFile(join(dir, 'out/result.json'), 'utf8'))
    expect(saved).toEqual(result)
    return { result, pulls, requests, overrides, comment: renderComment(saved) }
  } finally {
    await Promise.all([dir, baseDir].map((path) => rm(path, { recursive: true, force: true })))
  }
}

test('default stack uses the same companion digest on both sides with no build or implicit pull', async () => {
  const { result, pulls, requests, overrides } = await exercise(false)
  expect(result.verdict).toBe('passed')
  expect(result.base?.status).toBe('executed')
  expect(pulls).toEqual(['ghcr.io/acme/api:' + base])
  expect(requests).toEqual([api.revision])
  expect(overrides).toHaveLength(2)
  for (const text of overrides) {
    expect(text).toContain('"api":')
    expect(text).toContain('ghcr.io/acme/api@' + sha(base))
    expect(text).toContain('build: !reset null')
    expect(text).toContain('pull_policy: never')
  }
})

test('paired stack records each side and boots only the head with the companion pull request', async () => {
  const { result, comment, requests, overrides } = await exercise(true)
  expect(result.verdict).toBe('passed')
  expect(requests).toEqual([api.revision, '#12'])
  expect(overrides[0]).toContain('ghcr.io/acme/api@' + sha(base))
  expect(overrides[1]).toContain('ghcr.io/acme/api@' + sha(head))
  expect(result.companions).toEqual([
    { ...api, side: 'base', revision: base, image: 'ghcr.io/acme/api:' + base, digest: sha(base) },
    { ...api, side: 'head', revision: head, image: 'ghcr.io/acme/api:' + head, digest: sha(head), pullRequest: 12 },
  ])
  for (const value of [base, head, sha(base), sha(head), api.repository, 'api', '#12']) expect(comment).toContain(value)
  for (const patch of [{ digest: 'none' }, { revision: 'branch' }, { side: 'wrong' }])
    expect(() => loadResult(JSON.stringify({ ...result, companions: [{ ...result.companions?.[0], ...patch }] }))).toThrow(/companions/)
})

test('companion evidence can be swept and reloaded without a partial commit or image tag', async () => {
  const { result } = await exercise(true)
  const swept = loadResult(JSON.stringify(redactResult(result, valueRules([head, 'acme/api']))))
  const comment = renderComment(swept)
  expect(swept.companions?.[1]).toMatchObject({ repository: '[redacted]', revision: '[redacted]', image: '[redacted]' })
  expect(comment).not.toContain(head)
  expect(comment).not.toContain(api.repository)
})

test('unavailable companion blocks the run before boot and names the exact repository, revision and image', async () => {
  const { result, overrides, comment } = await exercise(true, 'pull')
  expect(result.verdict).toBe('blocked')
  expect(result.criteria.map((c) => c.outcome)).toEqual(['unverified'])
  expect(overrides).toEqual([])
  for (const value of [api.repository, head, 'ghcr.io/acme/api:' + head]) expect(comment).toContain(value)
})

test('unknown pair and missing Compose service never run the original stack', async () => {
  for (const failure of ['service', 'unknown'] as const) {
    const { result, overrides } = await exercise(true, failure)
    expect(result.verdict).toBe('blocked')
    expect(overrides).toEqual([])
  }
})
