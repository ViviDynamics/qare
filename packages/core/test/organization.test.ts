import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { resolveOrganizationSettings as resolve } from '../src/organization.js'

const catalog = readFileSync(new URL('../../../examples/organizations.yaml', import.meta.url), 'utf8')
const web = { catalog, repository: 'example-org/web' }
const defaults = { 'plan-batch-size': 2, 'plan-concurrency': 2, 'verify-batch-size': 3, 'max-output-tokens': 8192 }

test.each([
  ['inherited defaults', { repository: 'Example-Org/WEB' }, defaults],
  ['repository override', { repository: 'example-org/worker' }, { ...defaults, 'plan-concurrency': 1 }],
  ['same name in another organization', { repository: 'second-org/web' }, {
    'plan-batch-size': 1, 'plan-concurrency': 1, 'verify-batch-size': 1, 'max-output-tokens': 8192,
  }],
  ['explicit project', { project: 'plan-concurrency: 1' }, { ...defaults, 'plan-concurrency': 1 }],
  ['operator environment', { project: 'verify-batch-size: 2', environment: { QARE_VERIFY_BATCH_SIZE: '1' } }, { ...defaults, 'verify-batch-size': 1 }],
] as const)('%s', (_, inputs, expected) => {
  expect(resolve({ ...web, ...inputs }).settings).toEqual(expected)
})

test.each([
  ['unlisted', { repository: 'second-org/worker' }, /unlisted/],
  ['shared ceiling', { environment: { QARE_PLAN_CONCURRENCY: '3' } }, /ceiling/],
  ['organization ceiling', { project: 'max-output-tokens: 12000' }, /ceiling/],
  ['model route', { project: 'nare-base-url: ' + ['https:', '//example.invalid/v1'].join('') }, /unknown field/],
  ['isolation', { project: 'execute-vm: off' }, /unknown field/],
  ['redaction', { project: 'redact: { values: [] }' }, /unknown field/],
  ['accessibility', { project: 'a11y: { accept: [] }' }, /unknown field/],
  ['zero', { project: 'plan-batch-size: 0' }, /integer/],
  ['null', { project: 'plan-concurrency: null' }, /integer/],
  ['boolean', { project: 'verify-batch-size: true' }, /integer/],
  ['unsafe', { environment: { QARE_MAX_OUTPUT_TOKENS: '9007199254740993' } }, /integer/],
] as const)('rejects %s', (_, inputs, problem) => {
  expect(() => resolve({ ...web, ...inputs })).toThrow(problem)
})

test('the digest and sources describe only the selected inputs, including shadowed values and both ceilings', () => {
  const a = resolve(web)
  expect(a.repository).toBe('example-org/web')
  expect(a.sources).toEqual({
    'plan-batch-size': 'shared', 'plan-concurrency': 'shared', 'verify-batch-size': 'organization', 'max-output-tokens': 'shared',
  })
  expect(a.ceilings).toEqual({ 'plan-concurrency': 2, 'max-output-tokens': 8192 })
  expect(a.digest).toMatch(/^sha256:[a-f0-9]{64}$/)
  for (const part of [a, a.settings, a.sources, a.ceilings]) expect(Object.isFrozen(part)).toBe(true)
  expect(resolve({ catalog: catalog.replace('worker:', 'other:').replace('second-org:', 'elsewhere:'), repository: 'EXAMPLE-ORG/web' })).toEqual(a)
  expect(resolve({ ...web, catalog: catalog.replace('verify-batch-size: 1', 'verify-batch-size: 7') }).digest).not.toBe(a.digest)
  expect(resolve({ ...web, catalog: catalog.replace('16384', '16385') }).digest).not.toBe(a.digest)
  const b = resolve({ ...web, project: 'plan-batch-size: 2' })
  expect(b.settings).toEqual(a.settings)
  expect(b.sources['plan-batch-size']).toBe('project')
  expect(b.digest).not.toBe(a.digest)
  expect(() => resolve({ ...web, expectedDigest: b.digest })).toThrow(/digest/)
  expect(resolve({ ...web, expectedDigest: a.digest })).toEqual(a)
})

test('built-ins, environment and typed overrides respect both policies independently', () => {
  const minimal = 'product: qare\nversion: 1\norganizations: {a: {repositories: {web: {}}}}'
  const base = { catalog: minimal, repository: 'a/web' }
  expect(resolve(base).settings).toEqual({ 'plan-batch-size': 1, 'plan-concurrency': 1, 'verify-batch-size': 1, 'max-output-tokens': 16384 })
  expect(resolve(base).sources['plan-concurrency']).toBe('builtin')
  const caps = { ...web, catalog: catalog.replace('        max-output-tokens: 8192', '        plan-concurrency: 50\n        max-output-tokens: 8192') }
  expect(() => resolve({ ...caps, overrides: { 'plan-concurrency': 3 } })).toThrow(/ceiling/)
  expect(() => resolve({ ...caps, environment: { QARE_MAX_OUTPUT_TOKENS: '8193' } })).toThrow(/ceiling/)
  expect(() => resolve({ ...base, catalog: minimal + '\npolicy: {ceilings: {max-output-tokens: 1}}' })).toThrow(/ceiling/)
  const r = resolve({ ...web, environment: { QARE_VERIFY_BATCH_SIZE: '2', QARE_PLAN_BATCH_SIZE: '4' }, overrides: { 'verify-batch-size': 4 } })
  expect(r.settings['verify-batch-size']).toBe(4)
  expect(r.sources['verify-batch-size']).toBe('override')
  expect(r.sources['plan-batch-size']).toBe('environment')
})

test.each(['', '  ', '01', '+1', '2.0', '1e2', '-1', '0', 'Infinity'])('invalid environment %j cannot be hidden by an override', (value) => {
  expect(() => resolve({ ...web, environment: { QARE_PLAN_BATCH_SIZE: value }, overrides: { 'plan-batch-size': 1 } })).toThrow(/integer/)
})

test.each([
  catalog.replace('qare', 'other'), catalog.replace('version: 1', 'version: "1"'), catalog.replace('version: 1', 'version: 2'),
  catalog.replace('worker:', 'WEB:'), catalog.replace('second-org:', 'EXAMPLE-ORG:'), catalog.replace('worker:', 'web:'),
  catalog.replace('web: {}', 'web: null'), catalog.replace('web: {}', 'web: []'),
  catalog.replace('worker:', 'worker/path:'), catalog.replace('16384', 'false'), catalog.replace('policy:', 'policy: null\nunused:'),
  catalog + '\nproduct: qare', catalog + '\n---\n{}', catalog + '\npaths: []', catalog.replace('second-org:', 'second-org:\n    secrets: {}'),
])('rejects malformed catalogs and ambiguous names %#', (bad) => {
  expect(() => resolve({ ...web, catalog: bad })).toThrow()
})

test.each(['example-org', 'example-org/web/', 'other/example-org/web', 'examplK/web', 'example-org/*', 'example-org/..', 'example-org/web\n'])('rejects invalid identity %j', repository => {
  expect(() => resolve({ catalog, repository })).toThrow()
})

test.each(['', 'null', '[]', 'plan-batch-size: "1"', 'plan-concurrency: 9007199254740993', 'plan-concurrency: 1.5',
  'plan-batch-size: 1\nplan-batch-size: 2', 'plan-batch-size: &n 1\nverify-batch-size: *n', 'product: qare', 'policy: {}',
])('rejects invalid project document %#', project => {
  expect(() => resolve({ ...web, project })).toThrow()
})
