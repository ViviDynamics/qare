import { connect, createServer, type Server, type Socket } from 'node:net'
import { httpHost, tlsServerName, type Peeked } from './cell-wire.js'
import { decideName, ipv4Number, type BoundaryPolicy } from './vm-policy.js'

/**
 * The VM boundary's name proxy (#314, ADR-0014, phase 5): on the runner,
 * outside the VM, in the resolver's own process. The firewall sends every TCP
 * connection the VM opens on ports 80 and 443 to an address the resolver let
 * through here instead, to a port of the proxy's that stands for that address
 * and port, so the proxy knows where each connection was sent without asking
 * the kernel. It reads the name the connection asks for, the `Host` header
 * of a plain request or the server name of a TLS client hello, the way a
 * cell's shim reads them (`cell-wire.ts`), and carries the bytes on only when
 * the name is declared and the boundary's resolver handed this address out
 * for it. TLS is never opened: the hello goes on as it came. Every connection
 * is recorded with its name, and a refused one refuses the run, naming it.
 *
 * What it does not read: anything after the first request head or client
 * hello. A later request on the same connection, or what travels inside the
 * TLS it carries, goes on unread, as everything to a declared host does.
 */

export type ProxiedProtocol = 'http' | 'https'

/** The two ports the proxy stands in for, and how a connection on each names its host. */
export const PROXIED_PORTS: ReadonlyArray<{ port: 80 | 443; protocol: ProxiedProtocol }> = [
  { port: 80, protocol: 'http' },
  { port: 443, protocol: 'https' },
]

/** One connection the proxy read, by address, port and the name it asked for, with how often. */
export interface ProxiedConnection {
  address: string
  port: number
  protocol: ProxiedProtocol
  /** The name the connection asked for; absent when it named none. */
  name?: string
  allowed: boolean
  /** Why a refused connection was refused, as the refusal names it. */
  reason?: string
  count: number
}

export interface ProxyRecord {
  connections: ProxiedConnection[]
  /** Connections that ended, or reached the peek's deadline, having sent nothing: no request, nothing carried. */
  silent: number
  /** The record reached its bound, and connections past it are not in it. */
  capped: boolean
}

/**
 * Where a profile may name a bare address that a connection with no name may
 * reach: `outbound.hosts` (the owner's answer of 2026-12-08) and the target
 * (the owner's answer of 2026-12-09). An address only a client's list or the
 * mail source names is reached by address alone, and still needs a name on
 * 80 and 443.
 */
const BARE_ADDRESS_SOURCES: readonly string[] = ['outbound.hosts', 'target.url', 'target.hosts']

export type ConnectionDecision = { allowed: true } | { allowed: false; reason: string }

/**
 * Whether a connection on port 80 or 443, sent to `address`, may go on for
 * the name it asked for. A name must be declared (a stub's host never is) and
 * the boundary's resolver must have handed `address` out for it, so one
 * address that serves many names opens only the declared ones. A Host header
 * may name an address: then only that address, and only one a profile
 * declares. A connection that names no host goes on only to an address
 * `outbound.hosts` or the target (`target.url`, `target.hosts`) declares as
 * itself, since a connection to a bare address sends no name (the owner's
 * answers of 2026-12-08 and 2026-12-09).
 */
export function decideConnection(input: {
  policy: Pick<BoundaryPolicy, 'allowed' | 'stubs' | 'addresses'>
  handedOut: (name: string) => readonly string[]
  address: string
  protocol: ProxiedProtocol
  name: string | undefined
}): ConnectionDecision {
  const { policy, address, name } = input
  const declared = policy.addresses.find((entry) => entry.address === address)
  if (name === undefined) {
    if (declared !== undefined && declared.from.some((from) => BARE_ADDRESS_SOURCES.some((source) => from.startsWith(`${source} `)))) return { allowed: true }
    return { allowed: false, reason: input.protocol === 'https' ? 'no server name' : 'no Host header' }
  }
  if (ipv4Number(name) !== undefined) {
    if (name !== address) return { allowed: false, reason: `asked for ${name}, which is not the address it was sent to` }
    return declared === undefined ? { allowed: false, reason: `asked for ${name}, an address no profile declares` } : { allowed: true }
  }
  const decision = decideName(policy, name)
  if (decision.kind === 'stub') return { allowed: false, reason: `asked for ${name}, a stub's host, outside the stack` }
  if (decision.kind !== 'allowed') return { allowed: false, reason: `asked for ${name}, which the allow list does not declare` }
  if (!input.handedOut(name).includes(address)) return { allowed: false, reason: `asked for ${name}, which the boundary's resolver did not resolve to this address` }
  return { allowed: true }
}

/** A refused connection as the run's refusal names it. */
export function proxiedRefusal(entry: Pick<ProxiedConnection, 'address' | 'port' | 'protocol' | 'reason'>): string {
  return `${entry.address}:${entry.port} (${entry.protocol}, ${entry.reason ?? 'refused'})`
}

export interface NameProxyOptions {
  policy: Pick<BoundaryPolicy, 'allowed' | 'stubs' | 'addresses'>
  /** The addresses the boundary's resolver has handed out for a name so far. */
  handedOut: (name: string) => readonly string[]
  /** The address the proxy's ports listen on: the runner's end of the tap. */
  host: string
  /** The ports the proxy may listen on, two for each address; a first port of 0 takes any free port. */
  ports: { first: number; last: number }
  /** Connects to the address a connection was sent to; the runner's network by default. */
  dial?: (address: string, port: number) => Socket
  /** The most distinct connections the record holds. */
  maxEntries?: number
  /** How long a connection has to send its request head or client hello. */
  peekTimeoutMs?: number
  /** Called whenever the record changes. */
  onRecord?: () => void
}

export const DEFAULT_PROXY_ENTRIES = 4096
const PEEK_TIMEOUT_MS = 10_000
const DIAL_TIMEOUT_MS = 15_000

export class NameProxy {
  private readonly opened = new Map<string, Promise<{ http: number; https: number }>>()
  private readonly servers: Server[] = []
  private readonly sockets = new Set<Socket>()
  private readonly entries = new Map<string, ProxiedConnection>()
  private silent = 0
  private capped = false
  private next: number
  private closed = false

  constructor(private readonly opts: NameProxyOptions) {
    this.next = opts.ports.first
  }

  /**
   * Listen for `address`: one port standing for its port 80, one for its 443.
   * The same address is opened once. Throws when no port in the range is free.
   */
  open(address: string): Promise<{ http: number; https: number }> {
    const known = this.opened.get(address)
    if (known !== undefined) return known
    const opening = (async () => {
      const [http, https] = [await this.listenFor(address, PROXIED_PORTS[0]!), await this.listenFor(address, PROXIED_PORTS[1]!)]
      return { http, https }
    })()
    this.opened.set(address, opening)
    opening.catch(() => this.opened.delete(address))
    return opening
  }

  private async listenFor(address: string, target: { port: 80 | 443; protocol: ProxiedProtocol }): Promise<number> {
    if (this.closed) throw new Error('the name proxy has stopped')
    for (;;) {
      const port = this.next
      if (this.opts.ports.first !== 0 && port > this.opts.ports.last)
        throw new Error(`no free port for the name proxy between ${this.opts.ports.first} and ${this.opts.ports.last}`)
      if (this.opts.ports.first !== 0) this.next += 1
      const server = createServer((socket) => this.serve(socket, address, target))
      const bound = await new Promise<number | undefined>((done) => {
        server.once('error', () => done(undefined))
        server.listen(port, this.opts.host, () => {
          const at = server.address()
          done(typeof at === 'object' && at !== null ? at.port : undefined)
        })
      })
      if (bound !== undefined) {
        this.servers.push(server)
        return bound
      }
      if (this.opts.ports.first === 0) throw new Error('no free port for the name proxy')
    }
  }

  private track(socket: Socket): Socket {
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => {})
    return socket
  }

  private serve(socket: Socket, address: string, target: { port: 80 | 443; protocol: ProxiedProtocol }): void {
    this.track(socket)
    const peek: (bytes: Buffer) => Peeked = target.protocol === 'https' ? tlsServerName : httpHost
    let buffered = Buffer.alloc(0)
    let settled = false
    const settle = (name: string | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('data', onData)
      socket.pause()
      if (buffered.length === 0 && name === undefined) {
        // Nothing was asked for and nothing goes on: a connection that only
        // opened, as a check that a port answers does.
        this.silent += 1
        this.opts.onRecord?.()
        return void socket.destroy()
      }
      const decision = decideConnection({ policy: this.opts.policy, handedOut: this.opts.handedOut, address, protocol: target.protocol, name })
      this.note({ address, port: target.port, protocol: target.protocol, ...(name === undefined ? {} : { name }), allowed: decision.allowed, ...(decision.allowed ? {} : { reason: decision.reason }) })
      if (!decision.allowed) return void socket.destroy()
      this.carry(socket, address, target.port, buffered)
    }
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk])
      const peeked = peek(buffered)
      if (peeked.state === 'read') settle(peeked.name)
    }
    const timer = setTimeout(() => settle(undefined), this.opts.peekTimeoutMs ?? PEEK_TIMEOUT_MS)
    socket.on('data', onData)
    socket.on('end', () => settle(undefined))
    socket.on('close', () => settle(undefined))
  }

  private carry(socket: Socket, address: string, port: number, first: Buffer): void {
    const upstream = this.track((this.opts.dial ?? ((host: string, at: number) => connect({ host, port: at })))(address, port))
    const timer = setTimeout(() => (upstream.destroy(), socket.destroy()), DIAL_TIMEOUT_MS)
    upstream.once('error', () => (clearTimeout(timer), socket.destroy()))
    upstream.once('connect', () => {
      clearTimeout(timer)
      if (socket.destroyed) return void upstream.destroy()
      upstream.write(first)
      socket.pipe(upstream)
      upstream.pipe(socket)
      socket.on('close', () => upstream.destroy())
      upstream.on('close', () => socket.destroy())
      socket.resume()
    })
  }

  private note(entry: Omit<ProxiedConnection, 'count'>): void {
    const key = [entry.address, entry.port, entry.name ?? '', entry.allowed ? 'allowed' : 'refused'].join('\u0000')
    const known = this.entries.get(key)
    if (known !== undefined) known.count += 1
    else if (this.entries.size >= (this.opts.maxEntries ?? DEFAULT_PROXY_ENTRIES)) this.capped = true
    else this.entries.set(key, { ...entry, count: 1 })
    this.opts.onRecord?.()
  }

  record(): ProxyRecord {
    return { connections: [...this.entries.values()].map((entry) => ({ ...entry })), silent: this.silent, capped: this.capped }
  }

  /** Each refused connection, as the run's refusal names it. */
  refusals(): string[] {
    return [...this.entries.values()].filter((entry) => !entry.allowed).map(proxiedRefusal)
  }

  async close(): Promise<void> {
    this.closed = true
    for (const socket of this.sockets) socket.destroy()
    await Promise.all(this.servers.map((server) => new Promise<void>((done) => server.close(() => done()))))
  }
}
