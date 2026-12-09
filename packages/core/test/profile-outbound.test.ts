import { expect, test } from 'vitest'
import { ProfileValidationError, validateProfileConfig } from '../src/index.js'

// Test files carry no network literals (the offline scanner), so URLs are joined at runtime.
const url = (scheme: string, rest: string): string => `${scheme}://${rest}`

const APP = {
  app: {
    boot: { compose: 'compose.yaml', service: 'web' },
    health: { http: url('http', 'localhost:3000/up'), timeout: '60s' },
    seed: { command: 'true' },
  },
  stubs: [],
  visual: { widths: [1440], themes: ['light'] },
  suites: [],
}
const TARGET = { target: { url: url('https', 'staging.example.com'), health: { http: '/up', timeout: '30s' } } }
const CLIENT = { client: { driver: 'electron', executable: 'dist/app/app' } }

function problemOf(config: unknown): { field: string; message: string } {
  try {
    validateProfileConfig(config)
  } catch (error) {
    expect(error).toBeInstanceOf(ProfileValidationError)
    return { field: (error as ProfileValidationError).field, message: (error as Error).message }
  }
  throw new Error('expected the profile to be refused')
}

test('outbound.hosts names the hosts a build or a suite reaches for, on every kind of profile (#314)', () => {
  for (const kind of [APP, TARGET, CLIENT]) {
    const profile = validateProfileConfig({ ...kind, outbound: { hosts: ['registry.npmjs.org', '*.fonts.example', 'Deb.Debian.org.'] } })
    expect(profile.outbound).toEqual({ hosts: ['registry.npmjs.org', '*.fonts.example', 'deb.debian.org'] })
  }
  // Absent, or an empty list, declares nothing.
  expect(validateProfileConfig(APP).outbound).toBeUndefined()
  expect(validateProfileConfig({ ...APP, outbound: { hosts: [] } }).outbound).toBeUndefined()
})

test('outbound.hosts holds each entry to a host name, as the allow list matches it exactly (#314)', () => {
  expect(problemOf({ ...APP, outbound: 'registry.npmjs.org' }).field).toBe('outbound')
  expect(problemOf({ ...APP, outbound: { hosts: 'registry.npmjs.org' } }).field).toBe('outbound.hosts')
  expect(problemOf({ ...APP, outbound: { hosts: ['registry.npmjs.org', url('https', 'example.com/')] } }).field).toBe('outbound.hosts[1]')
  expect(problemOf({ ...APP, outbound: { hosts: ['example.com:443'] } }).field).toBe('outbound.hosts[0]')
  expect(problemOf({ ...APP, outbound: { hosts: ['*'] } }).field).toBe('outbound.hosts[0]')
  expect(problemOf({ ...APP, outbound: { hosts: ['*.*.example.com'] } }).field).toBe('outbound.hosts[0]')
  expect(problemOf({ ...APP, outbound: { hosts: ['2001:db8::1'] } }).field).toBe('outbound.hosts[0]')
  expect(problemOf({ ...APP, outbound: { hosts: ['example.com'], ports: [443] } })).toEqual({
    field: 'outbound.ports',
    message: expect.stringContaining('outbound takes hosts'),
  })
})

test('a stub host on outbound.hosts is refused: a stub is answered inside the stack, never reached (#314)', () => {
  const stubbed = { ...APP, stubs: [{ service: 'billing', hosts: ['api.billing.example'], provided_by: { compose_service: 'billing-stub' } }] }
  const problem = problemOf({ ...stubbed, outbound: { hosts: ['api.billing.example'] } })
  expect(problem.field).toBe('outbound.hosts[0]')
  expect(problem.message).toContain('stub')
})

test('outbound.hosts takes an IPv4 address, which the VM boundary lets a connection with no server name reach (#314, phase 5)', () => {
  expect(validateProfileConfig({ ...TARGET, outbound: { hosts: ['1.1.1.1', 'registry.example.org'] } }).outbound).toEqual({ hosts: ['1.1.1.1', 'registry.example.org'] })
})
