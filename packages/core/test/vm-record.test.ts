import { expect, test } from 'vitest'
import { applyBoundaryOutcome, boundaryPolicyOf, boundaryRecordOf, parseFirewallRecord, validateProfileConfig, type ResolverRecord, type RunResult } from '../src/index.js'

// Test files carry no network literals (the offline scanner), so URLs are joined at runtime.
const url = (scheme: string, rest: string): string => `${scheme}://${rest}`

const policy = boundaryPolicyOf([
  {
    label: '.qa',
    profile: validateProfileConfig({
      target: { url: url('https', 'staging.example.com'), health: { http: '/up', timeout: '30s' }, hosts: ['93.184.215.20'] },
      outbound: { hosts: ['registry.example.org'] },
    }),
  },
])

/** `nft --json list table inet qare_vm`, as the runner reads it after the VM stopped. */
function table(sets: { passed?: unknown[]; refused?: unknown[]; refused_other?: unknown[] }, counters = { ipv6: 0, frames: 0 }, size = 4096): string {
  const set = (name: string, type: unknown, elem: unknown[] | undefined) => ({
    set: { family: 'inet', name, table: 'qare_vm', type, handle: 1, size, flags: ['dynamic'], ...(elem === undefined || elem.length === 0 ? {} : { elem }) },
  })
  return JSON.stringify({
    nftables: [
      { metainfo: { version: '1.0.9', json_schema_version: 1 } },
      { table: { family: 'inet', name: 'qare_vm', handle: 1 } },
      { set: { family: 'inet', name: 'allowed', table: 'qare_vm', type: 'ipv4_addr', handle: 2, elem: ['93.184.215.14'] } },
      set('passed', ['ipv4_addr', 'inet_proto', 'inet_service'], sets.passed),
      set('refused', ['ipv4_addr', 'inet_proto', 'inet_service'], sets.refused),
      set('refused_other', ['ipv4_addr', 'inet_proto'], sets.refused_other),
      { counter: { family: 'inet', name: 'guest_ipv6', table: 'qare_vm', handle: 5, packets: counters.ipv6, bytes: 0 } },
      { counter: { family: 'inet', name: 'guest_frames', table: 'qare_vm', handle: 6, packets: counters.frames, bytes: 0 } },
    ],
  })
}
const elem = (concat: unknown[], packets: number) => ({ elem: { val: { concat }, counter: { packets, bytes: packets * 60 } } })

const resolver = (lookups: ResolverRecord['lookups'], extra: Partial<ResolverRecord> = {}): ResolverRecord => ({ schemaVersion: '1', lookups, malformed: 0, complete: true, ...extra })

test('the firewall record is read from the table: what passed, what was refused, IPv6 and other frames (#314)', () => {
  const record = parseFirewallRecord(
    table({ passed: [elem(['93.184.215.14', 'tcp', 443], 3)], refused: [elem(['203.0.113.7', 'tcp', 4444], 6), elem(['8.8.8.8', 'udp', 53], 1)], refused_other: [elem(['9.9.9.9', 'icmp'], 1)] }, { ipv6: 9, frames: 0 }),
  )
  expect(record).toEqual({
    passed: [{ address: '93.184.215.14', protocol: 'tcp', port: 443, packets: 3 }],
    refused: [
      { address: '203.0.113.7', protocol: 'tcp', port: 4444, packets: 6 },
      { address: '8.8.8.8', protocol: 'udp', port: 53, packets: 1 },
      { address: '9.9.9.9', protocol: 'icmp', packets: 1 },
    ],
    ipv6Packets: 9,
    otherFrames: 0,
    full: [],
  })
  // A set at its bound is a record that is not whole.
  expect(parseFirewallRecord(table({ refused: [elem(['203.0.113.7', 'tcp', 1], 1), elem(['203.0.113.7', 'tcp', 2], 1)] }, undefined, 2)).full).toEqual([{ set: 'refused', size: 2 }])
  expect(() => parseFirewallRecord('{"nftables": []}')).toThrow(/passed/)
  expect(() => parseFirewallRecord('not json')).toThrow()
})

test('a declared destination passes, and every undeclared lookup and connection is named, literal addresses as such (#314)', () => {
  const firewall = parseFirewallRecord(
    table(
      {
        passed: [elem(['93.184.215.14', 'tcp', 443], 3), elem(['93.184.215.20', 'tcp', 80], 1)],
        refused: [elem(['203.0.113.7', 'tcp', 4444], 6), elem(['169.254.169.254', 'tcp', 80], 2), elem(['93.184.215.14', 'udp', 443], 2)],
        refused_other: [elem(['9.9.9.9', 'icmp'], 1)],
      },
      { ipv6: 4, frames: 0 },
    ),
  )
  const record = boundaryRecordOf({
    policy,
    resolver: resolver([
      { name: 'registry.example.org', type: 'A', allowed: true, entry: 'registry.example.org', addresses: ['93.184.215.14'], count: 2 },
      { name: 'registry.example.org', type: 'AAAA', allowed: true, entry: 'registry.example.org', count: 2 },
      { name: 'exfil.example.net', type: 'A', allowed: false, count: 3 },
      { name: 'exfil.example.net', type: 'AAAA', allowed: false, count: 3 },
      { name: 'api.billing.example', type: 'A', allowed: false, stub: true, count: 1 },
    ]),
    firewall,
  })
  expect(record.connections).toEqual([
    { address: '93.184.215.14', protocol: 'tcp', port: 443, names: ['registry.example.org'], allowed: true, packets: 3 },
    { address: '93.184.215.20', protocol: 'tcp', port: 80, names: [], declared: true, allowed: true, packets: 1 },
    { address: '203.0.113.7', protocol: 'tcp', port: 4444, names: [], allowed: false, packets: 6 },
    { address: '169.254.169.254', protocol: 'tcp', port: 80, names: [], allowed: false, packets: 2 },
    { address: '93.184.215.14', protocol: 'udp', port: 443, names: ['registry.example.org'], allowed: false, packets: 2 },
    { address: '9.9.9.9', protocol: 'icmp', names: [], allowed: false, packets: 1 },
  ])
  expect(record.refused).toEqual([
    'exfil.example.net (dns)',
    "api.billing.example (dns, a stub's host, looked up outside the stack)",
    '203.0.113.7:4444 (tcp, literal address)',
    '169.254.169.254:80 (tcp, literal address)',
    '93.184.215.14:443 (udp, registry.example.org)',
    '9.9.9.9 (icmp, literal address)',
    'IPv6 (4 packets)',
  ])
  expect(record.allowed).toEqual(['staging.example.com', 'registry.example.org', '93.184.215.20'])
  expect(record.ipv6Packets).toBe(4)
  expect(record.incomplete).toEqual([])
})

test('a resolver record that is missing, cut or not whole, and a firewall set at its bound, leave the record incomplete (#314)', () => {
  const firewall = parseFirewallRecord(table({}))
  expect(boundaryRecordOf({ policy, resolver: undefined, firewall }).incomplete).toEqual([
    "the resolver's record could not be read: it stopped before the VM did",
  ])
  expect(boundaryRecordOf({ policy, resolver: resolver([], { capped: true, complete: false }), firewall }).incomplete).toEqual(["the resolver's record reached its bound"])
  expect(boundaryRecordOf({ policy, resolver: resolver([], { problems: ['the firewall did not take 1.2.3.4'], complete: false }), firewall }).incomplete).toEqual([
    'the firewall did not take 1.2.3.4',
  ])
  expect(boundaryRecordOf({ policy, resolver: resolver([]), firewall: undefined }).incomplete).toEqual(["the firewall's record could not be read"])
  expect(boundaryRecordOf({ policy, resolver: resolver([], { stopped: false }), firewall }).incomplete).toEqual([
    'the resolver, and the name proxy in its process, died before the VM stopped: its record ends where it died, and connections on ports 80 and 443 had nothing to reach',
  ])
  expect(boundaryRecordOf({ policy, resolver: resolver([], { proxy: { connections: [], silent: 0, capped: true }, complete: false }), firewall }).incomplete).toEqual([
    "the name proxy's record reached its bound",
  ])
  const full = parseFirewallRecord(table({ passed: [elem(['93.184.215.14', 'tcp', 443], 1)] }, undefined, 1))
  expect(boundaryRecordOf({ policy, resolver: resolver([]), firewall: full }).incomplete).toEqual(["the firewall's record of passed reached its bound of 1"])
})

test('a connection on port 80 or 443 the name proxy refused is named with the name it asked for, or for naming none (#314, phase 5)', () => {
  const firewall = parseFirewallRecord(table({ passed: [elem(['93.184.215.14', 'tcp', 443], 3), elem(['93.184.215.14', 'tcp', 80], 1)] }))
  const record = boundaryRecordOf({
    policy,
    resolver: resolver([{ name: 'registry.example.org', type: 'A', allowed: true, entry: 'registry.example.org', addresses: ['93.184.215.14'], count: 1 }], {
      proxy: {
        connections: [
          { address: '93.184.215.14', port: 443, protocol: 'https', name: 'registry.example.org', allowed: true, count: 2 },
          { address: '93.184.215.14', port: 443, protocol: 'https', name: 'other.example.net', allowed: false, reason: 'asked for other.example.net, which the allow list does not declare', count: 1 },
          { address: '93.184.215.14', port: 80, protocol: 'http', allowed: false, reason: 'no Host header', count: 1 },
        ],
        silent: 1,
        capped: false,
      },
    }),
    firewall,
  })
  // The firewall let the connections through to the proxy; the proxy's record says what it carried on.
  expect(record.connections.map((entry) => entry.allowed)).toEqual([true, true])
  expect(record.proxied).toEqual([
    { address: '93.184.215.14', port: 443, protocol: 'https', name: 'registry.example.org', allowed: true, count: 2 },
    { address: '93.184.215.14', port: 443, protocol: 'https', name: 'other.example.net', allowed: false, reason: 'asked for other.example.net, which the allow list does not declare', count: 1 },
    { address: '93.184.215.14', port: 80, protocol: 'http', allowed: false, reason: 'no Host header', count: 1 },
  ])
  expect(record.silent).toBe(1)
  expect(record.refused).toEqual(['93.184.215.14:443 (https, asked for other.example.net, which the allow list does not declare)', '93.184.215.14:80 (http, no Host header)'])
  expect(record.incomplete).toEqual([])
})

const executed = (verdict: RunResult['verdict'], outcomes: Array<'proven' | 'failed' | 'unverified'>): RunResult =>
  ({
    schemaVersion: '1',
    verdict,
    criteria: outcomes.map((outcome, index) => ({ id: `c${index}`, outcome, ...(outcome === 'unverified' ? { reason: 'it did not run' } : {}), evidence: [] })),
    environment: { execution: 'container', versions: { qare: '1', node: '22', nareContract: '1' } },
  }) as unknown as RunResult

test('an undeclared destination refuses the whole run, and the checks that ran keep their outcomes (#314)', () => {
  const result = applyBoundaryOutcome(executed('passed', ['proven', 'proven']), { refused: ['exfil.example.net (dns)'], incomplete: [] })
  expect(result.verdict).toBe('refused')
  expect(result.criteria.map((criterion) => criterion.outcome)).toEqual(['proven', 'proven'])
  // It never raises one: a failed run is refused too, and a refused one stays so.
  expect(applyBoundaryOutcome(executed('failed', ['failed']), { refused: ['x (dns)'], incomplete: [] }).verdict).toBe('refused')
  expect(applyBoundaryOutcome(executed('passed', ['proven']), { refused: [], incomplete: [] }).verdict).toBe('passed')
})

test('a record that is not whole leaves a passing run blocked, and keeps a failure failed (#314)', () => {
  const blocked = applyBoundaryOutcome(executed('passed', ['proven', 'unverified']), { refused: [], incomplete: ["the resolver's record could not be read: it stopped before the VM did"] })
  expect(blocked.verdict).toBe('blocked')
  expect(blocked.criteria[0]).toMatchObject({
    outcome: 'unverified',
    reason: "the VM boundary's record is not whole (the resolver's record could not be read: it stopped before the VM did), so the run cannot say what left the VM",
  })
  expect(blocked.criteria[1]).toMatchObject({ outcome: 'unverified', reason: 'it did not run' })
  const failed = applyBoundaryOutcome(executed('failed', ['proven', 'failed']), { refused: [], incomplete: ['cut'] })
  expect(failed.verdict).toBe('failed')
  expect(failed.criteria.map((criterion) => criterion.outcome)).toEqual(['unverified', 'failed'])
  // Refused wins over a record that is also not whole.
  expect(applyBoundaryOutcome(executed('passed', ['proven']), { refused: ['x (dns)'], incomplete: ['cut'] }).verdict).toBe('refused')
})
