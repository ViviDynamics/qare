import { mergeVerdicts } from './egress.js'
import type { CriterionResult, RunResult, RunVerdict } from './result.js'
import { ipv4Number, type BoundaryPolicy } from './vm-policy.js'
import { proxiedRefusal, type ProxiedConnection } from './vm-names.js'
import type { ResolverLookup, ResolverRecord } from './vm-resolver.js'

/**
 * The VM boundary's record (#314, ADR-0014, phase 4): what the runner saw
 * leave the VM, read after it stopped, from the resolver's record and the
 * firewall's own sets, neither of which the guest can write. It becomes
 * `boundary.json` beside the guest's evidence, and what it does to the
 * verdict follows the rule the stack's record uses: an undeclared destination
 * refuses the run, naming each; a record that is not whole cannot say what
 * left, so the run does not pass on it. It never raises a verdict.
 */

/** One connection the firewall saw a packet open, or try to. */
export interface FirewallEntry {
  address: string
  protocol: string
  /** The destination port, for TCP and UDP. */
  port?: number
  /** Packets that opened, or tried to open, a connection. */
  packets: number
}

export interface FirewallRecord {
  /** TCP connections to an address the resolver let through. */
  passed: FirewallEntry[]
  /** Everything else that tried to leave, or to reach the runner itself. */
  refused: FirewallEntry[]
  /** IPv6 packets from the VM: none is ever forwarded. */
  ipv6Packets: number
  /** Link-layer frames that were neither IPv4, IPv6 nor ARP. */
  otherFrames: number
  /** The sets that reached their bound: their record is not whole. */
  full: Array<{ set: string; size: number }>
}

const SETS = ['passed', 'refused', 'refused_other'] as const

/**
 * Read `nft --json list table inet qare_vm`. A table that does not carry the
 * three sets and the two counters the runner made is not a record, and is an
 * error: never read as one that saw nothing.
 */
export function parseFirewallRecord(text: string): FirewallRecord {
  const parsed = JSON.parse(text) as { nftables?: unknown }
  if (!Array.isArray(parsed.nftables)) throw new Error('the firewall record is not nft JSON')
  const items = parsed.nftables as Array<Record<string, unknown>>
  const sets = new Map<string, { size?: number; elem: unknown[] }>()
  const counters = new Map<string, number>()
  for (const item of items) {
    const set = item.set as { name?: unknown; size?: unknown; elem?: unknown } | undefined
    if (set !== undefined && typeof set.name === 'string')
      sets.set(set.name, { ...(typeof set.size === 'number' ? { size: set.size } : {}), elem: Array.isArray(set.elem) ? set.elem : [] })
    const counter = item.counter as { name?: unknown; packets?: unknown } | undefined
    if (counter !== undefined && typeof counter.name === 'string' && typeof counter.packets === 'number') counters.set(counter.name, counter.packets)
  }
  for (const name of SETS) if (!sets.has(name)) throw new Error(`the firewall record carries no ${name} set`)
  for (const name of ['guest_ipv6', 'guest_frames']) if (!counters.has(name)) throw new Error(`the firewall record carries no ${name} counter`)
  const entries = (name: string): FirewallEntry[] =>
    (sets.get(name)?.elem ?? []).flatMap((raw) => {
      const element = (raw as { elem?: { val?: { concat?: unknown[] }; counter?: { packets?: unknown } } }).elem
      const concat = element?.val?.concat
      if (!Array.isArray(concat) || typeof concat[0] !== 'string' || ipv4Number(concat[0]) === undefined) throw new Error(`the firewall record's ${name} set holds an element that cannot be read`)
      const protocol = typeof concat[1] === 'string' || typeof concat[1] === 'number' ? String(concat[1]) : 'unknown'
      const port = typeof concat[2] === 'number' ? concat[2] : undefined
      const packets = typeof element?.counter?.packets === 'number' ? element.counter.packets : 0
      return [{ address: concat[0], protocol, ...(port === undefined ? {} : { port }), packets }]
    })
  return {
    passed: entries('passed'),
    refused: [...entries('refused'), ...entries('refused_other')],
    ipv6Packets: counters.get('guest_ipv6') as number,
    otherFrames: counters.get('guest_frames') as number,
    full: SETS.flatMap((name) => {
      const set = sets.get(name)
      return set?.size !== undefined && set.elem.length >= set.size ? [{ set: name, size: set.size }] : []
    }),
  }
}

/** One connection as boundary.json names it: the names that led to its address, and whether it was let out. */
export interface BoundaryConnection extends FirewallEntry {
  /** The allowed names whose answers handed this address out; none is a literal address. */
  names: string[]
  /** An address a profile declares as itself. */
  declared?: true
  allowed: boolean
}

export const MAX_OBSERVATIONS = 24
export const MAX_OBSERVATION_LENGTH = 280

/** Policy, allowed questions and connections the proxy carried are different facts. */
export interface NetworkObservations {
  allowed: string[]
  lookups: string[]
  proxied: string[]
  truncated: boolean
}

export function networkObservations(record: Pick<BoundaryNetworkRecord, 'allowed' | 'lookups' | 'proxied'>): NetworkObservations {
  let truncated = false
  function unique(values: string[]): string[] {
    const names = new Set<string>()
    for (const value of values) {
      if (names.has(value)) continue
      if (!value || value.length > MAX_OBSERVATION_LENGTH || names.size >= MAX_OBSERVATIONS) {
        truncated = true
        continue
      }
      names.add(value)
    }
    return [...names]
  }
  return {
    allowed: unique(record.allowed),
    lookups: unique(record.lookups.filter((entry) => entry.allowed).map((entry) => entry.type + ' ' + entry.name)),
    proxied: unique(record.proxied.filter((entry) => entry.allowed).map((entry) => entry.name ?? entry.address)),
    truncated,
  }
}

export interface BoundaryNetworkRecord {
  /** The allow list as the run held to it: names, wildcards and declared addresses. */
  allowed: string[]
  lookups: ResolverLookup[]
  connections: BoundaryConnection[]
  /**
   * Connections on ports 80 and 443 as the name proxy read them (phase 5):
   * the firewall sends every one to an allowed address there, and only those
   * the proxy carried on left the VM.
   */
  proxied: ProxiedConnection[]
  /** Connections on ports 80 and 443 that ended having sent nothing: nothing was carried. */
  silent: number
  ipv6Packets: number
  otherFrames: number
  /** Each undeclared destination, as the refusal names it. */
  refused: string[]
  /** Why the record is not whole; empty when it is. */
  incomplete: string[]
}

/**
 * The record from what the runner read: the policy the run held to, the
 * resolver's record (undefined when it could not be read) and the
 * firewall's (undefined likewise).
 */
export function boundaryRecordOf(opts: { policy: BoundaryPolicy; resolver: ResolverRecord | undefined; firewall: FirewallRecord | undefined }): BoundaryNetworkRecord {
  const { policy, resolver, firewall } = opts
  const lookups = resolver?.lookups ?? []
  const declared = new Set(policy.addresses.map((entry) => entry.address))
  const namesOf = (address: string): string[] => [...new Set(lookups.filter((lookup) => lookup.allowed && (lookup.addresses ?? []).includes(address)).map((lookup) => lookup.name))]
  const connection = (entry: FirewallEntry, allowed: boolean): BoundaryConnection => ({
    address: entry.address,
    protocol: entry.protocol,
    ...(entry.port === undefined ? {} : { port: entry.port }),
    names: namesOf(entry.address),
    ...(declared.has(entry.address) ? { declared: true as const } : {}),
    allowed,
    packets: entry.packets,
  })
  const connections = [...(firewall?.passed ?? []).map((entry) => connection(entry, true)), ...(firewall?.refused ?? []).map((entry) => connection(entry, false))]
  const refused: string[] = []
  const named = new Set<string>()
  for (const lookup of lookups) {
    if (lookup.allowed || named.has(lookup.name)) continue
    named.add(lookup.name)
    refused.push(lookup.stub === true ? `${lookup.name} (dns, a stub's host, looked up outside the stack)` : `${lookup.name} (dns)`)
  }
  for (const entry of connections) {
    if (entry.allowed) continue
    const where = entry.port === undefined ? entry.address : `${entry.address}:${entry.port}`
    const how = entry.names.length > 0 ? entry.names.join(' ') : entry.declared === true ? 'a declared address' : 'literal address'
    refused.push(`${where} (${entry.protocol}, ${how})`)
  }
  const proxied = resolver?.proxy?.connections ?? []
  for (const entry of proxied) if (!entry.allowed) refused.push(proxiedRefusal(entry))
  if ((firewall?.ipv6Packets ?? 0) > 0) refused.push(`IPv6 (${firewall?.ipv6Packets} packets)`)
  if ((firewall?.otherFrames ?? 0) > 0) refused.push(`link-layer frames that are not IP (${firewall?.otherFrames})`)
  const incomplete: string[] = []
  if (resolver === undefined) incomplete.push("the resolver's record could not be read: it stopped before the VM did")
  else {
    if (resolver.capped === true) incomplete.push("the resolver's record reached its bound")
    incomplete.push(...(resolver.problems ?? []))
    if (resolver.proxy?.capped === true) incomplete.push("the name proxy's record reached its bound")
    if (!resolver.complete && resolver.capped !== true && resolver.proxy?.capped !== true && (resolver.problems ?? []).length === 0) incomplete.push("the resolver's record says it is not whole")
    if (resolver.stopped === false)
      incomplete.push('the resolver, and the name proxy in its process, died before the VM stopped: its record ends where it died, and connections on ports 80 and 443 had nothing to reach')
  }
  if (firewall === undefined) incomplete.push("the firewall's record could not be read")
  else for (const full of firewall.full) incomplete.push(`the firewall's record of ${full.set} reached its bound of ${full.size}`)
  return {
    allowed: [...policy.allowed.map((entry) => entry.host), ...policy.addresses.map((entry) => entry.address)],
    lookups,
    connections,
    proxied,
    silent: resolver?.proxy?.silent ?? 0,
    ipv6Packets: firewall?.ipv6Packets ?? 0,
    otherFrames: firewall?.otherFrames ?? 0,
    refused,
    incomplete,
  }
}

/** The refusal's prefix, the way the run's other refusals read (`refused: undeclared host`). */
export const BOUNDARY_REFUSAL = 'refused: undeclared destination from the VM'

/**
 * What the record does to the run's result: an undeclared destination refuses
 * it, its checks keeping their outcomes; a record that is not whole turns
 * every proven criterion unverified, naming why, so a passing run is blocked
 * and a failing one stays failed. Nothing raises a verdict.
 */
export function applyBoundaryOutcome(result: RunResult, outcome: { refused: string[]; incomplete: string[] }): RunResult {
  let criteria = result.criteria
  let verdict: RunVerdict = result.verdict
  if (outcome.incomplete.length > 0) {
    const reason = `the VM boundary's record is not whole (${outcome.incomplete.join('; ')}), so the run cannot say what left the VM`
    criteria = criteria.map((criterion): CriterionResult => {
      if (criterion.outcome !== 'proven') return criterion
      const unverified: Record<string, unknown> = { ...criterion, outcome: 'unverified', reason }
      delete unverified.cached
      return unverified as unknown as CriterionResult
    })
    if (verdict !== 'refused') verdict = criteria.some((criterion) => criterion.outcome === 'failed') ? 'failed' : 'blocked'
  }
  if (outcome.refused.length > 0) verdict = mergeVerdicts([verdict, 'refused'])
  return { ...result, verdict, criteria }
}
