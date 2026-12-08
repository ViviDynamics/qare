import { createSocket } from 'node:dgram'
import { connect } from 'node:net'
import { expect, test } from 'vitest'
import { BoundaryResolver, boundaryPolicyOf, startResolverServers, validateProfileConfig, type UpstreamAnswer } from '../src/index.js'

const policy = boundaryPolicyOf([
  {
    label: '.qa',
    profile: validateProfileConfig({
      app: { boot: { compose: 'compose.yaml', service: 'web' }, health: { http: 'http://localhost:3000/up', timeout: '60s' }, seed: { command: 'true' } },
      stubs: [{ service: 'billing', hosts: ['api.billing.example'], provided_by: { compose_service: 'billing-stub' } }],
      visual: { widths: [1440], themes: ['light'] },
      suites: [],
      outbound: { hosts: ['registry.example.org', '*.cdn.example.org', 'internal.example.org', 'gone.example.org'] },
    }),
  },
])

/** A DNS query for one name and type, as a client sends it. */
function query(name: string, type = 1, id = 0x1234): Buffer {
  const labels = name.split('.').map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, 'latin1')]))
  const header = Buffer.from([id >> 8, id & 0xff, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0])
  return Buffer.concat([header, ...labels, Buffer.from([0, type >> 8, type & 0xff, 0, 1])])
}

/** The rcode and the A records of a reply. */
function readReply(reply: Buffer): { id: number; rcode: number; addresses: string[]; ttls: number[] } {
  const count = reply.readUInt16BE(6)
  let at = 12
  while (reply[at] !== 0) at += (reply[at] as number) + 1
  at += 5
  const addresses: string[] = []
  const ttls: number[] = []
  for (let index = 0; index < count; index++) {
    // A pointer to the question's name, then type, class, ttl, length, data.
    expect(reply.readUInt16BE(at)).toBe(0xc00c)
    const length = reply.readUInt16BE(at + 10)
    ttls.push(reply.readUInt32BE(at + 6))
    addresses.push([...reply.subarray(at + 12, at + 12 + length)].join('.'))
    at += 12 + length
  }
  return { id: reply.readUInt16BE(0), rcode: reply.readUInt16BE(2) & 0x0f, addresses, ttls }
}

function harness(overrides: { allow?: (address: string) => Promise<boolean>; maxLookups?: number } = {}) {
  const asked: string[] = []
  const added: string[] = []
  const upstream = async (name: string): Promise<UpstreamAnswer> => {
    asked.push(name)
    if (name === 'registry.example.org') return { addresses: ['93.184.215.14', '93.184.215.15'], ttl: 3600 }
    if (name === 'img.cdn.example.org') return { addresses: ['104.16.0.35'], ttl: 20 }
    // DNS rebinding: an allowed name that answers with the runner's own and the metadata address.
    if (name === 'internal.example.org') return { addresses: ['169.254.169.254', '10.1.0.4', '127.0.0.1', '93.184.215.99'], ttl: 5 }
    if (name === 'gone.example.org') return { rcode: 'nxdomain' }
    return { rcode: 'servfail' }
  }
  const resolver = new BoundaryResolver({
    policy,
    upstream,
    allow: overrides.allow ?? (async (address) => (added.push(address), true)),
    ...(overrides.maxLookups === undefined ? {} : { maxLookups: overrides.maxLookups }),
  })
  return { resolver, asked, added }
}

test('an allowed name is asked of the runner, its addresses enter the firewall before the answer, and are recorded (#314)', async () => {
  const { resolver, asked, added } = harness()
  const reply = readReply((await resolver.answer(query('registry.example.org'))) as Buffer)
  expect(reply).toEqual({ id: 0x1234, rcode: 0, addresses: ['93.184.215.14', '93.184.215.15'], ttls: [60, 60] })
  expect(asked).toEqual(['registry.example.org'])
  expect(added).toEqual(['93.184.215.14', '93.184.215.15'])
  // Asked again, the addresses already let through are not added twice.
  await resolver.answer(query('Registry.Example.org'))
  expect(added).toEqual(['93.184.215.14', '93.184.215.15'])
  expect(readReply((await resolver.answer(query('img.cdn.example.org'))) as Buffer).ttls).toEqual([20])
  expect(resolver.record().lookups).toEqual([
    { name: 'registry.example.org', type: 'A', allowed: true, entry: 'registry.example.org', addresses: ['93.184.215.14', '93.184.215.15'], count: 2 },
    { name: 'img.cdn.example.org', type: 'A', allowed: true, entry: '*.cdn.example.org', addresses: ['104.16.0.35'], count: 1 },
  ])
  expect(resolver.record().complete).toBe(true)
})

test('any other name, a stub host and a name that is not a host name are refused, never forwarded, and recorded (#314)', async () => {
  const { resolver, asked } = harness()
  for (const name of ['exfil.example.net', 'registry.example.org.attacker.example', 'api.billing.example'])
    expect(readReply((await resolver.answer(query(name))) as Buffer).rcode).toBe(3)
  // A name carrying data in its labels is answered no such name, as any other.
  const odd = query('c2VjcmV0 data.example.net')
  expect(readReply((await resolver.answer(odd)) as Buffer).rcode).toBe(3)
  expect(asked).toEqual([])
  expect(resolver.record().lookups).toEqual([
    { name: 'exfil.example.net', type: 'A', allowed: false, count: 1 },
    { name: 'registry.example.org.attacker.example', type: 'A', allowed: false, count: 1 },
    { name: 'api.billing.example', type: 'A', allowed: false, stub: true, count: 1 },
    { name: 'c2vjcmv0 data.example.net', type: 'A', allowed: false, count: 1 },
  ])
})

test('AAAA and every other type of an allowed name is answered empty and never forwarded (#314)', async () => {
  const { resolver, asked } = harness()
  for (const type of [28, 16, 65]) {
    const reply = readReply((await resolver.answer(query('registry.example.org', type))) as Buffer)
    expect(reply.rcode).toBe(0)
    expect(reply.addresses).toEqual([])
  }
  expect(asked).toEqual([])
  expect(resolver.record().lookups.map((lookup) => [lookup.type, lookup.allowed])).toEqual([
    ['AAAA', true],
    ['TXT', true],
    ['HTTPS', true],
  ])
  // Another type of a refused name is refused.
  expect(readReply((await resolver.answer(query('exfil.example.net', 16))) as Buffer).rcode).toBe(3)
})

test('an allowed name that resolves to a private, loopback or metadata address never hands it out (#314)', async () => {
  const { resolver, added } = harness()
  const reply = readReply((await resolver.answer(query('internal.example.org'))) as Buffer)
  expect(reply.addresses).toEqual(['93.184.215.99'])
  expect(added).toEqual(['93.184.215.99'])
  expect(resolver.record().lookups[0]).toEqual({
    name: 'internal.example.org',
    type: 'A',
    allowed: true,
    entry: 'internal.example.org',
    addresses: ['93.184.215.99'],
    withheld: ['169.254.169.254', '10.1.0.4', '127.0.0.1'],
    count: 1,
  })
})

test("the runner's own answer of no such name or failure is passed on (#314)", async () => {
  const { resolver } = harness()
  expect(readReply((await resolver.answer(query('gone.example.org'))) as Buffer).rcode).toBe(3)
  const { resolver: other } = harness()
  const failing = new BoundaryResolver({ policy, upstream: async () => ({ rcode: 'servfail' }), allow: async () => true })
  expect(readReply((await failing.answer(query('registry.example.org'))) as Buffer).rcode).toBe(2)
  expect(other.record().complete).toBe(true)
})

test('an address the firewall would not take is never handed out, and leaves the record not whole (#314)', async () => {
  const { resolver } = harness({ allow: async () => false })
  expect(readReply((await resolver.answer(query('registry.example.org'))) as Buffer).rcode).toBe(2)
  const record = resolver.record()
  expect(record.complete).toBe(false)
  expect(record.problems).toEqual(['the firewall did not take 93.184.215.14, which registry.example.org resolved to'])
})

test('past its bound the record says it is cut, and the run cannot pass on it (#314)', async () => {
  const { resolver } = harness({ maxLookups: 2 })
  for (const name of ['a.example.net', 'b.example.net', 'c.example.net']) await resolver.answer(query(name))
  const record = resolver.record()
  expect(record.lookups.map((lookup) => lookup.name)).toEqual(['a.example.net', 'b.example.net'])
  expect(record.capped).toBe(true)
  expect(record.complete).toBe(false)
})

test('a message that is not one query is counted and not answered (#314)', async () => {
  const { resolver } = harness()
  expect(await resolver.answer(Buffer.from([1, 2, 3]))).toBeUndefined()
  expect(resolver.record().malformed).toBe(1)
})

test('the resolver answers over UDP and TCP on the address it is given (#314)', async () => {
  const { resolver } = harness()
  const servers = await startResolverServers(resolver, { host: '127.0.0.1', port: 0 })
  try {
    const udp = await new Promise<Buffer>((done, fail) => {
      const socket = createSocket('udp4')
      socket.once('message', (message) => (socket.close(), done(message)))
      socket.once('error', fail)
      socket.send(query('registry.example.org'), servers.udpPort, '127.0.0.1')
    })
    expect(readReply(udp).addresses).toEqual(['93.184.215.14', '93.184.215.15'])
    const tcp = await new Promise<Buffer>((done, fail) => {
      const socket = connect(servers.tcpPort, '127.0.0.1')
      const message = query('exfil.example.net', 1, 7)
      const framed = Buffer.concat([Buffer.from([message.length >> 8, message.length & 0xff]), message])
      let got = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        got = Buffer.concat([got, chunk])
        if (got.length >= 2 && got.length >= 2 + got.readUInt16BE(0)) {
          socket.end()
          done(got.subarray(2, 2 + got.readUInt16BE(0)))
        }
      })
      socket.once('error', fail)
      socket.write(framed)
    })
    expect(readReply(tcp)).toMatchObject({ id: 7, rcode: 3 })
  } finally {
    await servers.close()
  }
})
