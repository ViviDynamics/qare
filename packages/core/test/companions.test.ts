import { expect, test } from 'vitest'
import { parseJob, validateProfileConfig } from '../src/index.js'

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
