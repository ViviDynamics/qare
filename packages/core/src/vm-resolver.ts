import { createSocket, type Socket } from 'node:dgram'
import { createServer, type Server } from 'node:net'
import { hostName } from './cell-wire.js'
import type { ProxyRecord } from './vm-names.js'
import { decideName, isNeverAddress, type BoundaryPolicy } from './vm-policy.js'

/**
 * The VM boundary's resolver (#314, ADR-0014, phase 4): `qare boundary dns`,
 * run on the runner, outside the VM, from the qare image. The guest's only DNS
 * server. A name the allow list declares is asked of the runner's own
 * resolver; the IPv4 addresses in the answer that are not in the never ranges
 * are let through the firewall first, and only then handed out. Every other
 * name, a stub's host, and every type but an address is answered with no such
 * name or an empty answer and never forwarded, so a lookup cannot carry data
 * out. Every lookup is recorded, up to a bound, and the record is what the
 * runner merges into the run's verdict.
 */

/** What the runner's own resolver said of a name. */
export type UpstreamAnswer = { addresses: string[]; ttl: number } | { rcode: 'nxdomain' | 'nodata' | 'servfail' }

export interface ResolverLookup {
  /** The name asked for, lower case; a name that is not a host name is kept as it came, its unprintable bytes as `?`. */
  name: string
  type: string
  allowed: boolean
  /** A stub's host: answered inside the stack, so a lookup that reached the runner came from outside it. */
  stub?: true
  /** The allow list entry that named it. */
  entry?: string
  /** The addresses handed out for it. */
  addresses?: string[]
  /** The addresses it resolved to that the VM never reaches, never handed out. */
  withheld?: string[]
  count: number
}

export interface ResolverRecord {
  schemaVersion: '1'
  lookups: ResolverLookup[]
  /** Messages that were not one DNS query: counted, never answered. */
  malformed: number
  /** The record reached its bound, and lookups past it are not in it. */
  capped?: true
  /** What kept the record from being whole. */
  problems?: string[]
  /** The name proxy's record (phase 5): what it read on ports 80 and 443, written by the same process. */
  proxy?: ProxyRecord
  /** Whether the record holds every lookup the VM made: the run is blocked on one that does not. */
  complete: boolean
  /**
   * Whether the resolver stopped when asked, after the VM, and wrote this
   * last. A record it was still adding to when it died says `false`.
   */
  stopped?: boolean
}

export interface ResolverDeps {
  policy: Pick<BoundaryPolicy, 'allowed' | 'stubs'>
  /** Asks the runner's own resolver for a name's IPv4 addresses. */
  upstream: (name: string) => Promise<UpstreamAnswer>
  /** Lets an address through the firewall: resolves true once it is in the allowed set. */
  allow: (address: string) => Promise<boolean>
  /** The most distinct names and types the record holds. */
  maxLookups?: number
}

export const DEFAULT_MAX_LOOKUPS = 2048
/** The longest an address is cached in the guest: the firewall keeps it for the whole run in any case. */
const MAX_TTL = 60

const TYPE_NAMES: Record<number, string> = { 1: 'A', 2: 'NS', 5: 'CNAME', 6: 'SOA', 12: 'PTR', 15: 'MX', 16: 'TXT', 28: 'AAAA', 33: 'SRV', 64: 'SVCB', 65: 'HTTPS', 255: 'ANY' }

interface Question {
  id: number
  raw: string
  type: number
  question: Buffer
  recursionDesired: boolean
}

/** One query's question, its name as the labels came; undefined when the message is not a standard query with one question. */
function readQuestion(message: Buffer): Question | undefined {
  if (message.length < 12) return undefined
  const flags = message.readUInt16BE(2)
  if ((flags & 0x8000) !== 0 || (flags & 0x7800) !== 0) return undefined
  if (message.readUInt16BE(4) !== 1) return undefined
  const labels: string[] = []
  let at = 12
  for (;;) {
    const length = message[at]
    if (length === undefined || length > 63) return undefined
    if (length === 0) break
    const end = at + 1 + length
    if (end > message.length) return undefined
    labels.push(message.subarray(at + 1, end).toString('latin1'))
    at = end
  }
  if (at + 5 > message.length) return undefined
  return { id: message.readUInt16BE(0), raw: labels.join('.'), type: message.readUInt16BE(at + 1), question: Buffer.from(message.subarray(12, at + 5)), recursionDesired: (flags & 0x0100) !== 0 }
}

type Rcode = 0 | 2 | 3

/** A reply: the question as asked, and an A record for each address. */
function reply(query: Question, rcode: Rcode, addresses: string[] = [], ttl = 0): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(query.id, 0)
  header.writeUInt16BE(0x8080 | (query.recursionDesired ? 0x0100 : 0) | rcode, 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(addresses.length, 6)
  const records = addresses.map((address) => {
    const record = Buffer.alloc(16)
    record.writeUInt16BE(0xc00c, 0)
    record.writeUInt16BE(1, 2)
    record.writeUInt16BE(1, 4)
    record.writeUInt32BE(ttl, 6)
    record.writeUInt16BE(4, 10)
    address.split('.').forEach((octet, index) => record.writeUInt8(Number(octet), 12 + index))
    return record
  })
  return Buffer.concat([header, query.question, ...records])
}

/** A name as the record keeps it: a host name lower case, anything else with its unprintable bytes masked and cut at 253. */
function recordedName(raw: string): string {
  return hostName(raw) ?? raw.toLowerCase().replace(/[^\x20-\x7e]/g, '?').slice(0, 253)
}

export class BoundaryResolver {
  private readonly lookups = new Map<string, ResolverLookup>()
  private readonly let = new Set<string>()
  /** Every address handed out for each name, whatever the record's bound: what the name proxy checks a connection against. */
  private readonly handed = new Map<string, Set<string>>()
  private readonly problems: string[] = []
  private malformed = 0
  private capped = false
  private readonly max: number

  constructor(private readonly deps: ResolverDeps) {
    this.max = deps.maxLookups ?? DEFAULT_MAX_LOOKUPS
  }

  /** The reply to one message, or undefined for a message that is not a query. */
  async answer(message: Buffer): Promise<Buffer | undefined> {
    const query = readQuestion(message)
    if (query === undefined) {
      this.malformed += 1
      return undefined
    }
    const name = recordedName(query.raw)
    const type = TYPE_NAMES[query.type] ?? `TYPE${query.type}`
    const decision = decideName(this.deps.policy, query.raw)
    if (decision.kind !== 'allowed') {
      this.note({ name, type, allowed: false, ...(decision.kind === 'stub' ? { stub: true as const } : {}) })
      return reply(query, 3)
    }
    if (query.type !== 1) {
      this.note({ name, type, allowed: true, entry: decision.entry })
      return reply(query, 0)
    }
    let answer: UpstreamAnswer
    try {
      answer = await this.deps.upstream(name)
    } catch {
      answer = { rcode: 'servfail' }
    }
    if ('rcode' in answer) {
      this.note({ name, type, allowed: true, entry: decision.entry })
      return reply(query, answer.rcode === 'nxdomain' ? 3 : answer.rcode === 'nodata' ? 0 : 2)
    }
    const kept = [...new Set(answer.addresses)].filter((address) => !isNeverAddress(address))
    const withheld = [...new Set(answer.addresses)].filter((address) => isNeverAddress(address))
    for (const address of kept) {
      if (this.let.has(address)) continue
      let taken = false
      let why: string | undefined
      try {
        taken = await this.deps.allow(address)
      } catch (error) {
        why = error instanceof Error ? error.message : String(error)
      }
      if (!taken) {
        const problem = why === undefined ? `the firewall did not take ${address}, which ${name} resolved to` : `${address}, which ${name} resolved to, could not be let through: ${why}`
        if (!this.problems.includes(problem)) this.problems.push(problem)
        this.note({ name, type, allowed: true, entry: decision.entry, ...(withheld.length === 0 ? {} : { withheld }) })
        return reply(query, 2)
      }
      this.let.add(address)
    }
    const handed = this.handed.get(name) ?? new Set<string>()
    for (const address of kept) handed.add(address)
    this.handed.set(name, handed)
    this.note({ name, type, allowed: true, entry: decision.entry, addresses: kept, ...(withheld.length === 0 ? {} : { withheld }) })
    return reply(query, 0, kept, Math.min(Math.max(answer.ttl, 0), MAX_TTL))
  }

  /** The addresses handed out for a name so far, the name as a host name: lower case, no trailing dot. */
  handedOut(name: string): string[] {
    return [...(this.handed.get(name) ?? [])]
  }

  private note(lookup: Omit<ResolverLookup, 'count'>): void {
    const key = `${lookup.name}\u0000${lookup.type}`
    const known = this.lookups.get(key)
    if (known !== undefined) {
      known.count += 1
      for (const address of lookup.addresses ?? []) if (!(known.addresses ?? []).includes(address)) known.addresses = [...(known.addresses ?? []), address]
      for (const address of lookup.withheld ?? []) if (!(known.withheld ?? []).includes(address)) known.withheld = [...(known.withheld ?? []), address]
      return
    }
    if (this.lookups.size >= this.max) {
      this.capped = true
      return
    }
    this.lookups.set(key, { ...lookup, count: 1 })
  }

  record(): ResolverRecord {
    return {
      schemaVersion: '1',
      lookups: [...this.lookups.values()].map((lookup) => ({ ...lookup })),
      malformed: this.malformed,
      ...(this.capped ? { capped: true as const } : {}),
      ...(this.problems.length === 0 ? {} : { problems: [...this.problems] }),
      complete: !this.capped && this.problems.length === 0,
    }
  }
}

export interface ResolverServers {
  udpPort: number
  tcpPort: number
  close(): Promise<void>
}

/** The resolver on UDP and TCP at one address, as the guest's DNS server. */
export async function startResolverServers(resolver: BoundaryResolver, at: { host: string; port: number }, onAnswer: () => void = () => {}): Promise<ResolverServers> {
  const udp: Socket = createSocket('udp4')
  udp.on('message', (message, from) => {
    void resolver.answer(message).then((answer) => {
      if (answer !== undefined) udp.send(answer, from.port, from.address)
      onAnswer()
    })
  })
  const tcp: Server = createServer((socket) => {
    socket.setTimeout(10_000, () => socket.destroy())
    let buffered = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      if (buffered.length > 70_000) return socket.destroy()
      while (buffered.length >= 2 && buffered.length >= 2 + buffered.readUInt16BE(0)) {
        const message = buffered.subarray(2, 2 + buffered.readUInt16BE(0))
        buffered = buffered.subarray(2 + message.length)
        void resolver.answer(Buffer.from(message)).then((answer) => {
          onAnswer()
          if (answer === undefined || socket.destroyed) return
          socket.write(Buffer.concat([Buffer.from([answer.length >> 8, answer.length & 0xff]), answer]))
        })
      }
    })
    socket.on('error', () => socket.destroy())
  })
  const closeUdp = (): Promise<void> => new Promise((done) => udp.close(() => done()))
  try {
    await new Promise<void>((done, fail) => {
      udp.once('error', fail)
      udp.bind(at.port, at.host, () => (udp.off('error', fail), done()))
    })
    await new Promise<void>((done, fail) => {
      tcp.once('error', fail)
      tcp.listen(at.port, at.host, () => (tcp.off('error', fail), done()))
    })
  } catch (error) {
    // A failed start returns no handle. In particular, UDP can already be answering when TCP fails.
    await closeUdp()
    throw error
  }
  const udpPort = udp.address().port
  const address = tcp.address()
  const tcpPort = typeof address === 'object' && address !== null ? address.port : at.port
  return {
    udpPort,
    tcpPort,
    close: async () => {
      await closeUdp()
      await new Promise<void>((done) => tcp.close(() => done()))
    },
  }
}
