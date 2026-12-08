import { expect, test } from 'vitest'
import { NEVER_RANGES, boundaryPolicyOf, decideName, isNeverAddress, validateProfileConfig } from '../src/index.js'

// Test files carry no network literals (the offline scanner), so URLs are joined at runtime.
const url = (scheme: string, rest: string): string => `${scheme}://${rest}`

const app = (extra: Record<string, unknown> = {}) =>
  validateProfileConfig({
    app: {
      boot: { compose: 'compose.yaml', service: 'web' },
      health: { http: url('http', 'localhost:3000/up'), timeout: '60s' },
      seed: { command: 'true' },
    },
    stubs: [{ service: 'billing', hosts: ['api.billing.example', '*.cdn.billing.example'], provided_by: { compose_service: 'billing-stub' } }],
    visual: { widths: [1440], themes: ['light'] },
    suites: [],
    ...extra,
  })

test('the allow list is derived from the profile: target, target.hosts, client.hosts, mail and outbound.hosts (#314)', () => {
  const target = validateProfileConfig({
    target: { url: url('https', 'Staging.Example.com:8443/app'), health: { http: '/up', timeout: '30s' }, hosts: ['*.assets.example.com', 'api.example.com'] },
    mail: { source: { kind: 'inbox', url: url('https', 'inbox.example.net/api') } },
    outbound: { hosts: ['registry.npmjs.org'] },
  })
  const client = validateProfileConfig({ client: { driver: 'electron', executable: 'dist/app', hosts: ['updates.example.org'] } })
  const policy = boundaryPolicyOf([
    { label: 'web', profile: target },
    { label: 'desktop', profile: client },
  ])
  expect(policy.allowed).toEqual([
    { host: 'staging.example.com', from: ['target.url (web)'] },
    { host: '*.assets.example.com', from: ['target.hosts (web)'] },
    { host: 'api.example.com', from: ['target.hosts (web)'] },
    { host: 'inbox.example.net', from: ['mail.source.url (web)'] },
    { host: 'registry.npmjs.org', from: ['outbound.hosts (web)'] },
    { host: 'updates.example.org', from: ['client.hosts (desktop)'] },
  ])
  expect(policy.stubs).toEqual([])
  expect(policy.refuse).toBeUndefined()
  expect(policy.never).toEqual(NEVER_RANGES)
})

test('a stub host is never on the list, and is named so a lookup of it can be named as a stub (#314)', () => {
  const policy = boundaryPolicyOf([{ label: '.qa', profile: app({ outbound: { hosts: ['example.com'] } }) }])
  expect(policy.allowed).toEqual([{ host: 'example.com', from: ['outbound.hosts (.qa)'] }])
  expect(policy.stubs).toEqual([
    { host: 'api.billing.example', from: ['stubs (.qa)'] },
    { host: '*.cdn.billing.example', from: ['stubs (.qa)'] },
  ])
})

test('a loopback target and a mail catcher in the stack add nothing: they are inside the VM (#314)', () => {
  const target = validateProfileConfig({
    target: { url: url('http', 'localhost:8080'), health: { http: '/up', timeout: '30s' } },
    mail: { source: { kind: 'mailpit', url: url('http', '127.0.0.1:{{run.app_port}}/mail') } },
  })
  expect(boundaryPolicyOf([{ label: '.qa', profile: target }]).allowed).toEqual([])
})

test('a declared IPv4 literal is allowed as itself, and one the VM may never reach is named, not allowed (#314)', () => {
  const target = validateProfileConfig({
    target: { url: url('http', '203.0.113.10'), health: { http: '/up', timeout: '30s' }, hosts: ['93.184.215.14', '10.0.0.5'] },
  })
  const policy = boundaryPolicyOf([{ label: '.qa', profile: target }])
  expect(policy.allowed).toEqual([])
  expect(policy.addresses).toEqual([{ address: '93.184.215.14', from: ['target.hosts (.qa)'] }])
  expect(policy.unreachable).toEqual([
    { entry: '203.0.113.10', from: ['target.url (.qa)'], reason: 'a reserved or private address, which the VM never reaches' },
    { entry: '10.0.0.5', from: ['target.hosts (.qa)'], reason: 'a reserved or private address, which the VM never reaches' },
  ])
})

test('an emulator profile is refused under block, naming execute-vm: off (#314)', () => {
  const android = validateProfileConfig({ client: { driver: 'electron', executable: 'dist/app' }, requires: { devices: ['android'] } })
  expect(boundaryPolicyOf([{ label: 'examples/phone/.qa', profile: android }]).refuse).toBe(
    'the profile examples/phone/.qa needs an attached android device (requires.devices), which the VM does not offer; execute-vm: off runs it on the runner',
  )
  const virt = validateProfileConfig({ client: { driver: 'electron', executable: 'dist/app' }, requires: { virtualisation: true } })
  expect(boundaryPolicyOf([{ label: '.qa', profile: app() }, { label: 'desktop', profile: virt }]).refuse).toBe(
    'the profile desktop needs an emulator (requires.virtualisation: true), which the VM does not offer; execute-vm: off runs it on the runner',
  )
})

test('a name is decided exactly as declared: one label under a wildcard, a stub before an allowed entry (#314)', () => {
  const policy = boundaryPolicyOf([{ label: '.qa', profile: app({ outbound: { hosts: ['*.billing.example', 'example.com'] } }) }])
  expect(decideName(policy, 'example.com')).toEqual({ kind: 'allowed', entry: 'example.com' })
  expect(decideName(policy, 'EXAMPLE.com.')).toEqual({ kind: 'allowed', entry: 'example.com' })
  expect(decideName(policy, 'www.example.com')).toEqual({ kind: 'refused' })
  expect(decideName(policy, 'example.com.attacker.example')).toEqual({ kind: 'refused' })
  expect(decideName(policy, 'pay.billing.example')).toEqual({ kind: 'allowed', entry: '*.billing.example' })
  expect(decideName(policy, 'a.pay.billing.example')).toEqual({ kind: 'refused' })
  expect(decideName(policy, 'billing.example')).toEqual({ kind: 'refused' })
  // The stub's own host, though a wildcard on the list covers it.
  expect(decideName(policy, 'api.billing.example')).toEqual({ kind: 'stub', entry: 'api.billing.example' })
  expect(decideName(policy, 'img.cdn.billing.example')).toEqual({ kind: 'stub', entry: '*.cdn.billing.example' })
  expect(decideName(policy, '')).toEqual({ kind: 'refused' })
})

test('the never ranges hold private, loopback, link-local, metadata, benchmark and multicast addresses (#314)', () => {
  for (const address of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.53', '168.63.129.16', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.250.1', '198.19.0.1', '224.0.0.251', '255.255.255.255', '192.0.2.1', '198.51.100.1', '203.0.113.7'])
    expect(isNeverAddress(address), address).toBe(true)
  for (const address of ['93.184.215.14', '1.1.1.1', '172.32.0.1', '168.63.129.17', '8.8.8.8'])
    expect(isNeverAddress(address), address).toBe(false)
  // Anything that is not an IPv4 address is never reached either.
  expect(isNeverAddress('::1')).toBe(true)
  expect(isNeverAddress('1.2.3')).toBe(true)
  expect(isNeverAddress('1.2.3.256')).toBe(true)
})
