import { expect, test } from 'vitest'
import { parseJob, parsePlan, selectTarget, validateProfileConfig } from '../src/index.js'

const url = ['https:', '//example.test/shop'].join('')
const health = { http: '/up', timeout: '1s' }
const login = {
  role: 'editor', identifier: 'editor',
  password: { ref: 'QARE_FIXTURE_EDITOR_PASSWORD' },
  apiToken: { ref: 'QARE_FIXTURE_EDITOR_TOKEN' },
  totp: { ref: 'QARE_FIXTURE_EDITOR_FACTOR', digits: 8, period: 60, algorithm: 'SHA256' },
  backupCode: { ref: 'QARE_FIXTURE_EDITOR_RECOVERY' },
}
const target = { url, health, login }

test('target references survive loading and selection without turning into values', () => {
  const profile = validateProfileConfig({ target })
  expect(profile.target?.login).toEqual(login)
  expect(validateProfileConfig(profile)).toEqual(profile)
  const targets = { health, login }
  for (const choices of [
    { pool: [{ name: 'blue', url }] },
    { urlTemplate: url.replace('example.', '{{target.name}}.example.'), namePattern: '^[a-z]+$' },
  ]) {
    const shared = validateProfileConfig({ targets: { ...targets, ...choices } })
    expect(selectTarget(shared, 'blue').target?.login).toEqual(login)
    expect(validateProfileConfig(shared)).toEqual(shared)
  }
  expect(validateProfileConfig({ target: { ...target, login: { role: 'viewer', apiToken: login.apiToken } } }).target?.login).toEqual({ role: 'viewer', apiToken: login.apiToken })
})

test('target login refuses literal values, ambient names and unknown fields without printing values', () => {
  for (const entry of [
    null, 'literal', {}, { role: 'editor' }, { ...login, role: '' }, { ...login, account: {} },
    { ...login, fixture: 'old.yml' }, { ...login, password: 'literal' }, { ...login, password: { ref: 'GITHUB_TOKEN' } },
    { ...login, password: { ref: 'QARE_FIXTURE_X\n' } }, { ...login, apiToken: { ref: 'NARE_MODEL_KEY' } },
    { ...login, totp: { secret: 'literal' } }, { ...login, totp: { ...login.totp, digits: 5 } },
    { ...login, totp: { ...login.totp, period: 0 } }, { ...login, totp: { ...login.totp, algorithm: 'MD5' } },
    { ...login, backupCode: { ...login.backupCode, value: 'literal' } }, { ...login, totp: undefined },
    { ...login, apiHeader: 'Host' }, { ...login, apiHeader: 'X Key' },
  ]) {
    const load = () => validateProfileConfig({ target: { ...target, login: entry } })
    expect(load).toThrow(/target.login/)
    expect(load).not.toThrow(/literal/)
    expect(() => validateProfileConfig({ targets: { pool: [{ name: 'blue', url }], health, login: entry } })).toThrow(/targets.login/)
  }
})

test('only execute may resolve a fixture, and a refused request names the step before any work', () => {
  for (const step of ['plan', 'judge', 'publish', 'explore']) {
    const password = { ...login.password, step }
    expect(() => validateProfileConfig({ target: { ...target, login: { ...login, password } } })).toThrow(new RegExp(step))
    for (const check of [
      { kind: 'flow', name: 'confirm', step, actions: [{ action: 'totp', element: { role: 'textbox', name: 'Code' } }] },
      { kind: 'a11y', name: 'recover', step, actions: [{ action: 'backupCode', element: { role: 'textbox', name: 'Code' } }] },
      { kind: 'flow', name: 'sign in', actions: [{ action: 'password', element: { role: 'textbox', name: 'Password' }, step }] },
      { kind: 'http', name: 'account', method: 'GET', path: '/account', credential: 'login', step, expect: { status: 200 } },
    ]) {
      const criteria = [{ id: 'account', text: 'Open settings', checks: [check] }]
      expect(() => parsePlan({ schemaVersion: '1', criteria })).toThrow(new RegExp(step))
      expect(() => parseJob({ id: 'test', profile: { inline: { target } }, baseRef: 'main', headRef: 'test', repoPath: '.', evidenceDir: 'out', post: 'none', criteria })).toThrow(new RegExp(step))
    }
  }
})
