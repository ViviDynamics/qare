import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { main } from '../src/index.js'

const catalog = fileURLToPath(new URL('../../../examples/organizations.yaml', import.meta.url))
const select = ['export', '--org-config', catalog, '--repository', 'Example-Org/WEB']
const context = {
  GITHUB_REPOSITORY: 'example-org/web', GITHUB_REPOSITORY_ID: '12',
  GITHUB_RUN_ID: '45', GITHUB_RUN_ATTEMPT: '2', GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_SHA: 'c'.repeat(40), GITHUB_WORKFLOW_SHA: 'd'.repeat(40),
  BASE_SHA: 'a'.repeat(40), HEAD_SHA: 'b'.repeat(40),
  IMAGE_REF: 'ghcr.io/vividynamics/qare-core@sha256:' + '1'.repeat(64),
}
async function invoke(args: string[], input = '') {
  let out = ''
  let err = ''
  const code = await main(['config', ...args], { write: s => { out += s } }, { write: s => { err += s } }, {}, Readable.from([input]))
  if (code) throw new Error(err)
  return out
}
async function exported() {
  const data = JSON.parse(await invoke(select))
  vi.stubEnv('POLICY_LOCK', data.lock)
  return data
}
beforeEach(() => {
  for (const [key, value] of Object.entries(context)) vi.stubEnv(key, value)
  for (const key of ['CALLER_PLAN_BATCH_SIZE', 'CALLER_PLAN_CONCURRENCY', 'CALLER_VERIFY_BATCH_SIZE', 'CALLER_MAX_OUTPUT_TOKENS'])
    vi.stubEnv(key, '')
})
afterEach(() => vi.unstubAllEnvs())

test('offline export omits identities and siblings, ignores the ambient environment and accepts no runtime flags', async () => {
  vi.stubEnv('QARE_PLAN_BATCH_SIZE', '12345')
  const data = await exported()
  expect(data.lock).toMatch(/^qare-v1 [a-f0-9]{40} [a-f0-9]{64}$/)
  expect(data.projection).not.toMatch(/example-org|web|worker|second-org|12345/i)
  expect(data.projection).toContain('8192')
  await expect(invoke([...select, '--plan-concurrency', '2'])).rejects.toThrow()
  vi.stubEnv('GITHUB_REPOSITORY', 'second-org/web')
  await expect(invoke(['seal'], data.projection)).rejects.toThrow()
})

async function sealed() {
  const data = await exported()
  const result = JSON.parse(await invoke(['seal'], data.projection))
  vi.stubEnv('POLICY_DIGEST', result.plan.digest)
  return result
}

test('only the stage fields reach each model, with caller precedence and both limits enforced', async () => {
  vi.stubEnv('CALLER_PLAN_BATCH_SIZE', '4')
  vi.stubEnv('CALLER_MAX_OUTPUT_TOKENS', '6000')
  const data = await sealed()
  expect(data.plan.snapshot).not.toMatch(/verify|example-org|web|second-org/)
  expect(data.judge.snapshot).not.toMatch(/plan-|example-org|web|second-org/)
  expect(JSON.parse(await invoke(['verify', 'plan'], data.plan.snapshot))).toEqual({
    'plan-batch-size': 4, 'plan-concurrency': 2, 'max-output-tokens': 6000,
  })
  await expect(invoke(['verify', 'judge'], data.plan.snapshot)).rejects.toThrow()
  await expect(invoke(['verify', 'plan'], data.plan.snapshot.replace('6000', '9000'))).rejects.toThrow()
  vi.stubEnv('POLICY_DIGEST', data.judge.digest)
  expect(JSON.parse(await invoke(['verify', 'judge'], data.judge.snapshot))).toEqual({
    'verify-batch-size': 3, 'max-output-tokens': 6000,
  })
})

test.each([['PLAN_CONCURRENCY', '3'], ['MAX_OUTPUT_TOKENS', '8193'], ['VERIFY_BATCH_SIZE', ' '], ['PLAN_BATCH_SIZE', '2x']])(
  'rejects bad caller %s before stages run', async (key, value) => {
    vi.stubEnv('CALLER_' + key, value)
    await expect(sealed()).rejects.toThrow(/ceiling|positive/)
  },
)

test.each(Object.keys(context))('rejects a missing or changed %s after collection', async key => {
  const { plan } = await sealed()
  vi.stubEnv(key, key === 'GITHUB_REPOSITORY' ? 'second-org/web' : key === 'GITHUB_EVENT_NAME' ? 'push'
    : key === 'IMAGE_REF' ? context.IMAGE_REF.replaceAll('1', '0') : key.endsWith('SHA') ? 'e'.repeat(40) : '99')
  await expect(invoke(['verify', 'plan'], plan.snapshot)).rejects.toThrow()
  vi.stubEnv(key, undefined)
  await expect(invoke(['verify', 'plan'], plan.snapshot)).rejects.toThrow()
})

test('refuses absent or substituted pins, projections and snapshots', async () => {
  const { plan } = await sealed()
  const data = await exported()
  for (const input of ['', data.projection + ' ', data.projection.replace('8192', '9000')])
    await expect(invoke(['seal'], input)).rejects.toThrow()
  vi.stubEnv('POLICY_LOCK', '')
  await expect(invoke(['seal'], data.projection)).rejects.toThrow()
  await expect(invoke(['verify', 'plan'], '')).rejects.toThrow()
  vi.stubEnv('POLICY_DIGEST', undefined)
  await expect(invoke(['verify', 'plan'], plan.snapshot)).rejects.toThrow()
})
