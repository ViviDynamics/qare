import { expect, test } from 'vitest'
import { jobFromPlan, parseJob, parsePlan, selectTarget, validateProfileConfig } from '../src/index.js'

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
    { ...revision, optional: true }, { ...dataset, header: 'set-cookie' },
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
