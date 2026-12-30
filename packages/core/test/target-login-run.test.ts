import { execFileSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { parseJob, runJob, type FlowSessionFactory } from '../src/index.js'
import { deployment } from './deployment-server.js'

const login = {
  role: 'reader',
  password: { ref: 'QARE_FIXTURE_SHOP_PASSWORD' },
  totp: { ref: 'QARE_FIXTURE_SHOP_FACTOR' },
  backupCode: { ref: 'QARE_FIXTURE_SHOP_BACKUP' },
  apiToken: { ref: 'QARE_FIXTURE_SHOP_TOKEN' },
}
const fixtures = {
  [login.password.ref]: 'test-ux-on-this-shop',
  [login.totp.ref]: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
  [login.backupCode.ref]: 'test-shop-recovery',
  [login.apiToken.ref]: 'test-shop-token',
}
const secret = (action: string) => ({ action, element: { role: 'textbox', name: action } })
const open = { action: 'open', url: '/login' }
const flow = (actions: object[]) => ({ kind: 'flow', name: 'login', actions: [open, ...actions, { action: 'assertText', text: 'Orders' }] })
const account = { kind: 'http', name: 'orders', method: 'GET', path: '/orders', credential: 'login', expect: { status: 200 } }
const publicPage = { kind: 'http', name: 'site', method: 'GET', path: '/site', expect: { status: 200 } }
type App = Awaited<ReturnType<typeof deployment>>
function job(app: App, checks: object[][], extra: object = {}) {
  const target = { url: app.url, health: { http: '/up', timeout: '1s' }, login, ...extra }
  return parseJob({
    id: 'shop', profile: { inline: { target } }, repoPath: app.repoPath, headRef: 'now', baseRef: 'then', evidenceDir: app.evidenceDir,
    post: 'none', criteria: checks.map((checks, i) => ({ id: `c${i}`, text: 'Read orders', checks })),
  })
}

function browser(typed: string[], url: string): FlowSessionFactory {
  return async () => ({
    page: {
      open: async () => {}, url: async () => url,
      click: async () => {}, type: async (_, value) => { typed.push(value) }, choose: async () => {},
      waitFor: async () => {}, assertText: async () => {}, assertElement: async () => {},
      screenshot: async () => {},
    },
    trace: { start: async () => { throw new Error('unexpected recording of the fixture') }, stop: async () => {} },
    console: () => [typed.join(' ')], outbound: () => [], dispose: async () => {},
  })
}

test('execute types the password and generated factor, sends the role token and sweeps echoes across evidence', async t => {
  vi.stubEnv('QARE_TARGET_FIXTURES', JSON.stringify(fixtures))
  t.onTestFinished(() => vi.unstubAllEnvs())
  const headers: string[] = []
  const app = await deployment(t, res => {
    headers.push(res.req.headers.authorization ?? '')
    res.end(JSON.stringify(Object.values(fixtures)))
  })
  const typed: string[] = []
  const plan = job(app, [[flow([secret('password'), secret('totp')])], [account], [flow([secret('backupCode')])]])
  const { result } = await runJob(plan, { flowSession: browser(typed, app.url + '/login') })
  expect(result.criteria.map(c => c.outcome)).toEqual(['proven', 'proven', 'proven'])
  expect(headers).toEqual([`Bearer ${fixtures[login.apiToken.ref]}`])
  expect(typed[0]).toBe(fixtures[login.password.ref])
  expect(typed[1]).toMatch(/^\d{6}$/)
  expect(typed.at(-1)).toBe(fixtures[login.backupCode.ref])
  const dir = app.evidenceDir
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  const files = entries.filter(entry => entry.isFile())
  const published = (await Promise.all(files.map(entry => readFile(join(entry.parentPath, entry.name), 'utf8')))).join('\n')
  expect(published).toContain('redacted')
  expect(published).not.toContain('unexpected recording')
  for (const value of [...Object.values(fixtures), ...typed]) {
    expect(published).not.toContain(value)
    expect(JSON.stringify(plan)).not.toContain(value)
  }
})

test('missing references only block their own criteria before the first check, even when a token is present', async t => {
  vi.stubEnv(login.apiToken.ref, fixtures[login.apiToken.ref])
  t.onTestFinished(() => vi.unstubAllEnvs())
  const app = await deployment(t, res => res.end('ok'))
  const plan = job(app, [[{ ...publicPage, path: '/never' }, flow([secret('password')])], [flow([secret('totp')])], [account], [publicPage]])
  const { result } = await runJob(plan, { flowSession: browser([], app.url) })
  expect(result.criteria.map(c => c.outcome)).toEqual(['unverified', 'unverified', 'proven', 'proven'])
  expect(result.criteria[0]!.reason).toContain(login.password.ref)
  expect(result.criteria[1]!.reason).toContain(login.totp.ref)
  expect(app.requests).toEqual(['/shop/up', '/shop/orders', '/shop/site'])
})

test('unusable fixtures never send empty tokens or turn a bad second factor into a product failure', async t => {
  vi.stubEnv('QARE_TARGET_FIXTURES', JSON.stringify({ [login.apiToken.ref]: '', [login.totp.ref]: 'invalid!' }))
  t.onTestFinished(() => vi.unstubAllEnvs())
  const app = await deployment(t, res => res.end())
  const { result } = await runJob(job(app, [[account], [flow([secret('totp')])]]), { flowSession: browser([], app.url) })
  expect(result.criteria.map(c => c.outcome)).toEqual(['unverified', 'unverified'])
  expect(result.criteria[0]!.reason).toContain(login.apiToken.ref)
  expect(result.criteria[1]!.reason).toContain(login.totp.ref)
  expect(app.requests).toEqual(['/shop/up'])
})

test('a login action refuses to type after a redirect even to a permitted secondary host', async t => {
  vi.stubEnv('QARE_TARGET_FIXTURES', JSON.stringify(fixtures))
  t.onTestFinished(() => vi.unstubAllEnvs())
  const app = await deployment(t, res => res.end())
  const typed: string[] = []
  const plan = job(app, [[flow([secret('password')])], [flow([secret('totp')])], [flow([secret('backupCode')])]], { hosts: ['static.example.test'] })
  const { result } = await runJob(plan, { flowSession: browser(typed, ['https:', '//static.example.test/'].join('')) })
  expect(result.criteria.map(c => c.outcome)).toEqual(['unverified', 'unverified', 'unverified'])
  for (const criterion of result.criteria) expect(criterion.reason).toContain('selected target')
  expect(typed).toEqual([])
})

test('a target refused by a several-app job supplies no fixture values to the report', async t => {
  // Even a password that matches ordinary report text must not censor another profile.
  vi.stubEnv('QARE_TARGET_FIXTURES', JSON.stringify({ [login.password.ref]: 'hosted target' }))
  t.onTestFinished(() => vi.unstubAllEnvs())
  const app = await deployment(t, res => res.end())
  const target = { url: app.url, health: { http: '/up', timeout: '1s' }, login }
  const { result } = await runJob(parseJob({
    id: 'many', repoPath: app.repoPath, headRef: 'now', baseRef: 'then', evidenceDir: app.evidenceDir, post: 'none',
    profiles: [{ name: 'shop', profile: { inline: { target } }, criteria: [{ id: 'read', text: 'Read orders', checks: [account] }] }],
  }))
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('hosted target') })
  expect(app.requests).toEqual([])
})

test('a changed role token at the same revision requires a fresh request', async t => {
  const seen: string[] = []
  const app = await deployment(t, res => {
    seen.push(res.req.headers.authorization ?? '')
    res.end('ok')
  })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: app.repoPath })
  git('init', '-q')
  git('-c', 'user.name=QA', '-c', 'user.email=qa@example.test', 'commit', '--allow-empty', '-qm', 'test')
  t.onTestFinished(() => vi.unstubAllEnvs())
  const plan = job(app, [[account]])
  for (const token of ['one', 'two']) {
    vi.stubEnv('QARE_TARGET_FIXTURES', JSON.stringify({ [login.apiToken.ref]: token }))
    const { result } = await runJob({
      ...plan, baseRef: 'HEAD', headRef: 'HEAD', evidenceDir: join(app.repoPath, token),
    }, { cacheDir: join(app.repoPath, 'cache') })
    expect(result.verdict).toBe('passed')
  }
  expect(seen).toEqual(['Bearer one', 'Bearer two'])
})
