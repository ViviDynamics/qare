import { afterEach, expect, test } from 'vitest'
import { clientHello, dialLoopback, loopbackServer, type Socket } from './cell-sockets.js'
import { sendAndRead } from './vm-sockets.js'
import { NameProxy, boundaryPolicyOf, decideConnection, validateProfileConfig, type ProxiedConnection } from '../src/index.js'

// The VM boundary's name proxy (#314, phase 5): every TCP connection from the
// VM on ports 80 and 443 reaches it, and it lets one through only when the
// name it asks for is declared and the boundary's resolver handed out the
// address it was sent to for that name. Test files carry no network
// literals (the offline scanner), so URLs are joined at runtime.
const url = (scheme: string, rest: string): string => `${scheme}://${rest}`

const policy = boundaryPolicyOf([
  {
    label: 'site',
    profile: validateProfileConfig({ target: { url: url('https', 'app.example.com'), hosts: ['203.0.114.9'], health: { http: '/', timeout: '30s' } }, suites: [] }),
  },
  {
    label: 'app',
    profile: validateProfileConfig({
      app: { boot: { compose: 'compose.yaml', service: 'web' }, health: { http: url('http', 'localhost:3000/up'), timeout: '60s' }, seed: { command: 'true' } },
      stubs: [{ service: 'billing', hosts: ['api.billing.example'], provided_by: { compose_service: 'billing-stub' } }],
      visual: { widths: [1440], themes: ['light'] },
      suites: [],
      outbound: { hosts: ['registry.example.org', '*.cdn.example.org', '93.184.216.1'] },
    }),
  },
])

/** What the boundary's resolver handed out, by name. */
const handed: Record<string, string[]> = {
  'app.example.com': ['93.184.215.10'],
  'registry.example.org': ['93.184.215.14', '93.184.215.15'],
  'img.cdn.example.org': ['104.16.0.35'],
}
const handedOut = (name: string): string[] => handed[name] ?? []

const decide = (address: string, protocol: 'http' | 'https', name: string | undefined) => decideConnection({ policy, handedOut, address, protocol, name })

test('a declared name the resolver handed this address out for is let through (#314, phase 5)', () => {
  expect(decide('93.184.215.15', 'https', 'registry.example.org')).toEqual({ allowed: true })
  expect(decide('104.16.0.35', 'http', 'img.cdn.example.org')).toEqual({ allowed: true })
  expect(decide('93.184.215.10', 'https', 'app.example.com')).toEqual({ allowed: true })
})

test('a name the allow list does not declare is refused at an allowed address, and named (#314, phase 5)', () => {
  // The address is one a declared name resolved to: by address alone it would have passed.
  expect(decide('93.184.215.14', 'https', 'other.example.net')).toEqual({ allowed: false, reason: 'asked for other.example.net, which the allow list does not declare' })
  expect(decide('104.16.0.35', 'http', 'deep.img.cdn.example.org')).toEqual({ allowed: false, reason: 'asked for deep.img.cdn.example.org, which the allow list does not declare' })
  expect(decide('93.184.215.14', 'https', 'api.billing.example')).toEqual({ allowed: false, reason: "asked for api.billing.example, a stub's host, outside the stack" })
})

test('a declared name sent to an address the resolver never handed out for it is refused (#314, phase 5)', () => {
  // Both addresses are allowed, but registry.example.org never resolved to the app's address.
  expect(decide('93.184.215.10', 'https', 'registry.example.org')).toEqual({
    allowed: false,
    reason: "asked for registry.example.org, which the boundary's resolver did not resolve to this address",
  })
  // A declared name never looked up through the resolver resolves to nothing.
  expect(decide('104.16.0.35', 'https', 'css.cdn.example.org')).toEqual({ allowed: false, reason: "asked for css.cdn.example.org, which the boundary's resolver did not resolve to this address" })
})

test('a connection that names no host is refused, but for an address outbound.hosts declares (#314, phase 5)', () => {
  expect(decide('93.184.215.14', 'https', undefined)).toEqual({ allowed: false, reason: 'no server name' })
  expect(decide('93.184.215.14', 'http', undefined)).toEqual({ allowed: false, reason: 'no Host header' })
  // A bare address declared in outbound.hosts: a connection to it never sends a name.
  expect(decide('93.184.216.1', 'https', undefined)).toEqual({ allowed: true })
  expect(decide('93.184.216.1', 'http', undefined)).toEqual({ allowed: true })
})

test('a target given as a bare address is a declared address, so a connection to it that names no host goes on (#314, the owner\'s answer of 2026-12-09)', () => {
  // target.hosts names 203.0.114.9 as itself.
  expect(decide('203.0.114.9', 'https', undefined)).toEqual({ allowed: true })
  expect(decide('203.0.114.9', 'http', undefined)).toEqual({ allowed: true })
  // target.url as a bare address, its port and path aside.
  const bare = boundaryPolicyOf([
    { label: 'ip', profile: validateProfileConfig({ target: { url: url('https', '93.184.217.2:8443/app'), health: { http: '/', timeout: '30s' } }, suites: [] }) },
  ])
  const decideBare = (address: string, protocol: 'http' | 'https') => decideConnection({ policy: bare, handedOut, address, protocol, name: undefined })
  expect(decideBare('93.184.217.2', 'https')).toEqual({ allowed: true })
  expect(decideBare('93.184.217.2', 'http')).toEqual({ allowed: true })
  // Any other address, even one a declared name resolved to, is still refused when it names no host.
  expect(decideBare('93.184.217.3', 'https')).toEqual({ allowed: false, reason: 'no server name' })
  expect(decide('93.184.215.10', 'https', undefined)).toEqual({ allowed: false, reason: 'no server name' })
  // An address only the mail source or a client names is not a target's: it still has to be on outbound.hosts.
  const mail = { allowed: [], stubs: [], addresses: [{ address: '93.184.217.4', from: ['mail.source.url (mail)', 'client.hosts (app)'] }] }
  expect(decideConnection({ policy: mail, handedOut, address: '93.184.217.4', protocol: 'https', name: undefined })).toEqual({ allowed: false, reason: 'no server name' })
})

test('a Host header naming an address is let through only to that address, when a profile declares it (#314, phase 5)', () => {
  expect(decide('93.184.216.1', 'http', '93.184.216.1')).toEqual({ allowed: true })
  expect(decide('203.0.114.9', 'http', '203.0.114.9')).toEqual({ allowed: true })
  expect(decide('93.184.215.14', 'http', '93.184.216.1')).toEqual({ allowed: false, reason: 'asked for 93.184.216.1, which is not the address it was sent to' })
  expect(decide('93.184.215.14', 'http', '93.184.215.14')).toEqual({ allowed: false, reason: 'asked for 93.184.215.14, an address no profile declares' })
})

// The proxy on real sockets, on the loopback: the "upstream" is a server here
// that answers with what it was sent, standing for the address dialled.
const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

async function harness(opts: { peekTimeoutMs?: number; maxEntries?: number; handedOut?: (name: string) => string[] } = {}) {
  const dialled: Array<{ address: string; port: number }> = []
  const upstream = await loopbackServer((socket: Socket) => {
    socket.on('error', () => {})
    socket.once('data', (chunk) => socket.end(Buffer.concat([Buffer.from('upstream saw '), chunk.subarray(0, 16)])))
  })
  closers.push(upstream.close)
  const proxy = new NameProxy({
    policy,
    handedOut: opts.handedOut ?? handedOut,
    host: '127.0.0.1',
    ports: { first: 0, last: 0 },
    dial: (address, port) => {
      dialled.push({ address, port })
      return dialLoopback(upstream.port)
    },
    ...(opts.peekTimeoutMs === undefined ? {} : { peekTimeoutMs: opts.peekTimeoutMs }),
    ...(opts.maxEntries === undefined ? {} : { maxEntries: opts.maxEntries }),
  })
  closers.push(() => proxy.close())
  return { proxy, dialled }
}

const head = (host: string | undefined): Buffer => Buffer.from(`GET / HTTP/1.1\r\n${host === undefined ? '' : `Host: ${host}\r\n`}Connection: close\r\n\r\n`)

test('the proxy reads the Host header, dials the address it was sent to on the port it stands for, and carries the bytes (#314, phase 5)', async () => {
  const { proxy, dialled } = await harness()
  const ports = await proxy.open('93.184.215.14')
  expect(ports.http).not.toBe(ports.https)
  const reply = await sendAndRead(ports.http, head('registry.example.org'))
  expect(reply.toString()).toBe('upstream saw GET / HTTP/1.1\r\n')
  expect(dialled).toEqual([{ address: '93.184.215.14', port: 80 }])
  expect(proxy.record().connections).toEqual<ProxiedConnection[]>([{ address: '93.184.215.14', port: 80, protocol: 'http', name: 'registry.example.org', allowed: true, count: 1 }])
})

test('the proxy reads the TLS server name without opening TLS, and refuses another name at the same address, naming it (#314, phase 5)', async () => {
  const { proxy, dialled } = await harness()
  const ports = await proxy.open('93.184.215.14')
  const allowed = await sendAndRead(ports.https, await clientHello('registry.example.org'))
  expect(allowed.subarray(0, 13).toString()).toBe('upstream saw ')
  // The first byte the upstream saw is the hello's own: nothing was opened or rewritten.
  expect(allowed[13]).toBe(0x16)
  const refused = await sendAndRead(ports.https, await clientHello('other.example.net'))
  expect(refused.length).toBe(0)
  const unnamed = await sendAndRead(ports.https, await clientHello(undefined))
  expect(unnamed.length).toBe(0)
  expect(dialled).toEqual([{ address: '93.184.215.14', port: 443 }])
  expect(proxy.record().connections).toEqual<ProxiedConnection[]>([
    { address: '93.184.215.14', port: 443, protocol: 'https', name: 'registry.example.org', allowed: true, count: 1 },
    { address: '93.184.215.14', port: 443, protocol: 'https', name: 'other.example.net', allowed: false, reason: 'asked for other.example.net, which the allow list does not declare', count: 1 },
    { address: '93.184.215.14', port: 443, protocol: 'https', allowed: false, reason: 'no server name', count: 1 },
  ])
  expect(proxy.refusals()).toEqual(['93.184.215.14:443 (https, asked for other.example.net, which the allow list does not declare)', '93.184.215.14:443 (https, no server name)'])
})

test('a request with no Host header, and bytes that are not TLS on 443, name no host and are refused (#314, phase 5)', async () => {
  const { proxy, dialled } = await harness()
  const ports = await proxy.open('93.184.215.14')
  expect((await sendAndRead(ports.http, head(undefined))).length).toBe(0)
  expect((await sendAndRead(ports.https, Buffer.from('GET / HTTP/1.1\r\n\r\n'))).length).toBe(0)
  expect(dialled).toEqual([])
  expect(proxy.refusals()).toEqual(['93.184.215.14:80 (http, no Host header)', '93.184.215.14:443 (https, no server name)'])
})

test('a TLS connection with no server name to an address outbound.hosts declares is carried (#314, phase 5)', async () => {
  const { proxy, dialled } = await harness()
  const ports = await proxy.open('93.184.216.1')
  expect((await sendAndRead(ports.https, await clientHello(undefined)))[13]).toBe(0x16)
  expect(dialled).toEqual([{ address: '93.184.216.1', port: 443 }])
  expect(proxy.record().connections).toEqual([{ address: '93.184.216.1', port: 443, protocol: 'https', allowed: true, count: 1 }])
})

test('a TLS connection with no server name to a target given as a bare address is carried, and to an address no profile names as itself is not (#314)', async () => {
  const { proxy, dialled } = await harness()
  const target = await proxy.open('203.0.114.9')
  expect((await sendAndRead(target.https, await clientHello(undefined)))[13]).toBe(0x16)
  const resolved = await proxy.open('93.184.215.10')
  expect((await sendAndRead(resolved.https, await clientHello(undefined))).length).toBe(0)
  expect(dialled).toEqual([{ address: '203.0.114.9', port: 443 }])
  expect(proxy.refusals()).toEqual(['93.184.215.10:443 (https, no server name)'])
})

test('a connection that closes having sent nothing is no request, and is counted apart (#314, phase 5)', async () => {
  const { proxy, dialled } = await harness({ peekTimeoutMs: 200 })
  const ports = await proxy.open('93.184.215.14')
  expect((await sendAndRead(ports.https, Buffer.alloc(0))).length).toBe(0)
  // One that holds the connection open and says nothing is closed at the peek's deadline, the same way.
  expect((await sendAndRead(ports.http, undefined, 1000)).length).toBe(0)
  expect(dialled).toEqual([])
  expect(proxy.record()).toMatchObject({ connections: [], silent: 2, capped: false })
})

test('the same address is opened once, on ports of its own, and the record holds to its bound (#314, phase 5)', async () => {
  const { proxy } = await harness({ maxEntries: 1 })
  const first = await proxy.open('93.184.215.14')
  expect(await proxy.open('93.184.215.14')).toEqual(first)
  const other = await proxy.open('93.184.215.15')
  expect(new Set([first.http, first.https, other.http, other.https]).size).toBe(4)
  await sendAndRead(first.https, await clientHello('a.example.net'))
  await sendAndRead(first.https, await clientHello('a.example.net'))
  await sendAndRead(first.https, await clientHello('b.example.net'))
  const record = proxy.record()
  expect(record.connections).toEqual([expect.objectContaining({ name: 'a.example.net', count: 2 })])
  expect(record.capped).toBe(true)
})

test('a port range with no free port leaves the address unopened, naming why (#314, phase 5)', async () => {
  const taken = await loopbackServer(() => {})
  closers.push(taken.close)
  const proxy = new NameProxy({ policy, handedOut, host: '127.0.0.1', ports: { first: taken.port, last: taken.port } })
  closers.push(() => proxy.close())
  await expect(proxy.open('93.184.215.14')).rejects.toThrow(`no free port for the name proxy between ${taken.port} and ${taken.port}`)
})
