import { hostName } from './cell-wire.js'
import type { QaProfile } from './profile.js'

/**
 * The VM boundary's allow list (#314, ADR-0014, phase 4): derived from the
 * profiles a run executes, by qare's own code, before the VM boots, in the qare
 * image with no network and no docker socket. The runner's resolver and
 * firewall hold everything that leaves the VM to it, and the run's evidence
 * carries it as `policy.json`, so a reviewer sees what the run allowed.
 *
 * Its sources are the hosts a profile already names for reaching the world:
 * the target and `target.hosts`, `client.hosts`, the mail source execute
 * reads, and `outbound.hosts` for what a build or a suite fetches. A stub's
 * hosts are never on it (the stack answers them inside the VM); they are
 * listed apart, so a lookup of one that reaches the runner is named as a
 * stub's. Registries and GitHub are never on it: images are pulled on the
 * runner and handed in, and the evidence leaves on a disk.
 */

/** One entry of the list, with every place in the profiles that named it. */
export interface PolicyHost {
  /** A host name, or `*.` and a name: one label under it. */
  host: string
  from: string[]
}

export interface PolicyAddress {
  /** An IPv4 address a profile names as itself: reachable as that address alone. */
  address: string
  from: string[]
}

export interface PolicyUnreachable {
  entry: string
  from: string[]
  reason: string
}

export interface BoundaryPolicy {
  schemaVersion: '1'
  allowed: PolicyHost[]
  addresses: PolicyAddress[]
  /** Entries a profile names that the VM never reaches: a private or reserved address, or what is not a host name. */
  unreachable: PolicyUnreachable[]
  stubs: PolicyHost[]
  /** The IPv4 ranges nothing from the VM reaches, whatever a name resolves to: the firewall's `never` set. */
  never: string[]
  /** Profiles that could not be read: they add nothing, and the run in the VM says what is wrong with them. */
  unread?: string[]
  /** Why the run cannot have the VM at all: the requirement it does not meet. */
  refuse?: string
}

/**
 * What no address the VM reaches may be in: unspecified, private (RFC 1918),
 * shared (RFC 6598), loopback, link-local and the instance metadata service,
 * the platform agent address, the IETF and documentation ranges, the
 * benchmarking range the VM's own link is taken from, and multicast, reserved
 * and broadcast.
 */
export const NEVER_RANGES: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '168.63.129.16/32',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

/** The address as a number, or undefined when it is not a dotted IPv4 address. */
export function ipv4Number(address: string): number | undefined {
  if (!IPV4.test(address)) return undefined
  return address.split('.').reduce((sum, octet) => sum * 256 + Number(octet), 0)
}

/** Whether an address is one the VM never reaches. Anything that is not an IPv4 address is never reached either. */
export function isNeverAddress(address: string): boolean {
  const value = ipv4Number(address)
  if (value === undefined) return true
  return NEVER_RANGES.some((range) => {
    const [base, bits] = range.split('/') as [string, string]
    const size = 2 ** (32 - Number(bits))
    const start = ipv4Number(base) as number
    return value >= start && value < start + size
  })
}

const LOOPBACK_NAMES = new Set(['localhost', 'host.docker.internal'])

/** A name the run reaches inside the VM itself. */
function isLoopback(host: string): boolean {
  return LOOPBACK_NAMES.has(host) || host.endsWith('.localhost') || host.startsWith('127.') || host === '::1' || host === '[::1]'
}

/** The host of a URL a profile writes, its run values (`{{run.app_port}}`) standing for a port. */
function urlHost(url: string): string | undefined {
  try {
    return new URL(url.replace(/\{\{run\.[A-Za-z_][A-Za-z0-9_]*\}\}/g, '1')).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

const EMULATOR = 'which the VM does not offer; execute-vm: off runs it on the runner'

/**
 * The allow list for the profiles a run executes, each with the label the
 * evidence names it by (its directory, or its name in a plan over several).
 */
export function boundaryPolicyOf(profiles: Array<{ label: string; profile: QaProfile }>, unread: string[] = []): BoundaryPolicy {
  const allowed = new Map<string, PolicyHost>()
  const addresses = new Map<string, PolicyAddress>()
  const unreachable = new Map<string, PolicyUnreachable>()
  const stubs = new Map<string, PolicyHost>()
  let refuse: string | undefined
  const put = <T extends { from: string[] }>(into: Map<string, T>, key: string, make: () => T, from: string): void => {
    const known = into.get(key)
    if (known === undefined) into.set(key, make())
    else if (!known.from.includes(from)) known.from.push(from)
  }
  const declare = (written: string | undefined, source: string, label: string): void => {
    if (written === undefined) return
    const from = `${source} (${label})`
    const raw = written.trim().toLowerCase().replace(/^\[|\]$/g, '')
    if (raw === '' || isLoopback(raw)) return
    if (ipv4Number(raw) !== undefined) {
      if (isNeverAddress(raw)) put(unreachable, raw, () => ({ entry: raw, from: [from], reason: 'a reserved or private address, which the VM never reaches' }), from)
      else put(addresses, raw, () => ({ address: raw, from: [from] }), from)
      return
    }
    const wildcard = raw.startsWith('*.')
    const name = hostName(wildcard ? raw.slice(2) : raw)
    if (name === undefined) {
      put(unreachable, raw, () => ({ entry: raw, from: [from], reason: 'not a host name the allow list can match' }), from)
      return
    }
    const host = wildcard ? `*.${name}` : name
    put(allowed, host, () => ({ host, from: [from] }), from)
  }
  for (const { label, profile } of profiles) {
    if (refuse === undefined) {
      const device = profile.requires?.devices?.[0]
      if (device !== undefined) refuse = `the profile ${label} needs an attached ${device} device (requires.devices), ${EMULATOR}`
      else if (profile.requires?.virtualisation === true) refuse = `the profile ${label} needs an emulator (requires.virtualisation: true), ${EMULATOR}`
    }
    if (profile.target !== undefined) {
      declare(urlHost(profile.target.url), 'target.url', label)
      for (const host of profile.target.hosts ?? []) declare(host, 'target.hosts', label)
    }
    for (const host of profile.client?.hosts ?? []) declare(host, 'client.hosts', label)
    if (profile.mail?.source !== undefined) declare(urlHost(profile.mail.source.url), 'mail.source.url', label)
    if (profile.mail?.inbox !== undefined) declare(urlHost(profile.mail.inbox), 'mail.inbox', label)
    for (const host of profile.outbound?.hosts ?? []) declare(host, 'outbound.hosts', label)
    for (const stub of profile.stubs) for (const host of stub.hosts) put(stubs, host, () => ({ host, from: [`stubs (${label})`] }), `stubs (${label})`)
  }
  // A stub's host is answered inside the stack, so it never joins the list,
  // whichever profile of a several-profile run named it.
  for (const host of stubs.keys()) allowed.delete(host)
  return {
    schemaVersion: '1',
    allowed: [...allowed.values()],
    addresses: [...addresses.values()],
    unreachable: [...unreachable.values()],
    stubs: [...stubs.values()],
    never: [...NEVER_RANGES],
    ...(unread.length === 0 ? {} : { unread }),
    ...(refuse === undefined ? {} : { refuse }),
  }
}

export type NameDecision = { kind: 'allowed'; entry: string } | { kind: 'stub'; entry: string } | { kind: 'refused' }

/** Whether `name` is `entry`: the same name, or one label under a `*.` entry. */
function covers(entry: string, name: string): boolean {
  if (!entry.startsWith('*.')) return entry === name
  const suffix = entry.slice(1)
  if (!name.endsWith(suffix)) return false
  const label = name.slice(0, name.length - suffix.length)
  return label !== '' && !label.includes('.')
}

/**
 * How the resolver answers a name: a stub's host first (named, never
 * forwarded), then the allow list, exactly as declared; anything else is
 * refused.
 */
export function decideName(policy: Pick<BoundaryPolicy, 'allowed' | 'stubs'>, raw: string): NameDecision {
  const name = hostName(raw)
  if (name === undefined) return { kind: 'refused' }
  const stub = policy.stubs.find((entry) => covers(entry.host, name))
  if (stub !== undefined) return { kind: 'stub', entry: stub.host }
  const allowed = policy.allowed.find((entry) => covers(entry.host, name))
  if (allowed !== undefined) return { kind: 'allowed', entry: allowed.host }
  return { kind: 'refused' }
}

/** A policy as `qare boundary policy` wrote it, held to its shape: one that cannot be read is an error, never an empty list. */
export function parseBoundaryPolicy(text: string): BoundaryPolicy {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('the boundary policy is not JSON')
  }
  const value = parsed as Partial<BoundaryPolicy>
  const hosts = (list: unknown): boolean =>
    Array.isArray(list) && list.every((entry) => typeof entry === 'object' && entry !== null && typeof (entry as PolicyHost).host === 'string' && Array.isArray((entry as PolicyHost).from))
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    value.schemaVersion !== '1' ||
    !hosts(value.allowed) ||
    !hosts(value.stubs) ||
    !Array.isArray(value.addresses) ||
    !value.addresses.every((entry) => typeof entry?.address === 'string' && ipv4Number(entry.address) !== undefined) ||
    !Array.isArray(value.never) ||
    !value.never.every((range) => typeof range === 'string')
  )
    throw new Error('the boundary policy is not the record qare boundary policy writes')
  return { ...value, unreachable: Array.isArray(value.unreachable) ? value.unreachable : [] } as BoundaryPolicy
}
