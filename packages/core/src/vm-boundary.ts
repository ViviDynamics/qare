import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RunResult } from './result.js'
import type { BoundaryPolicy } from './vm-policy.js'
import { applyBoundaryOutcome, boundaryRecordOf, networkObservations, type NetworkObservations, type FirewallRecord } from './vm-record.js'
import type { ResolverRecord } from './vm-resolver.js'

/**
 * The VM boundary of the execute job (#314, ADR-0014): what crosses it on the
 * way out. The guest writes the run's evidence directory to its output disk as
 * one tar stream, after a header block that names how long the stream is and
 * how the run exited, and the runner reads it with this module after the VM
 * has stopped, in the qare image, with no network and no docker socket. Nothing
 * the guest wrote is trusted: a stream that breaks a rule is dropped whole.
 */

/** The runner's own record of the boundary a run executed inside, in `environment.boundary`. */
export interface RunBoundary {
  /** The `execute-vm` input the run asked for. Phase 2 offers `block` only. */
  mode: 'block'
  /** `vm` when the run executed inside the VM; `none` when it never started there. */
  boundary: 'vm' | 'none'
  /**
   * What the VM could reach: `none`, no network interface at all (phases 2
   * and 3), or `allow-list`, the hosts policy.json names, held by the
   * runner's resolver and firewall by address (phase 4), and by the name a
   * connection asks for on ports 80 and 443 (phase 5).
   */
  network?: 'none' | 'allow-list'
  /** The host adds this bounded view to result.json after discarding any guest boundary. */
  observations?: NetworkObservations
  /** Each destination the VM tried that the allow list does not name, as the refusal names it (phase 4). */
  refused?: string[]
  /** Why the runner's record of what left the VM is not whole (phase 4). */
  incomplete?: string[]
  /** The monitor that ran the VM, as the guest image's VM.json names it. */
  monitor?: { name: string; version: string }
  /** The guest image, by digest. */
  image?: string
}

export const BOUNDARY_MODES = ['block'] as const
export const BOUNDARY_KINDS = ['vm', 'none'] as const
export const BOUNDARY_NETWORKS = ['none', 'allow-list'] as const

/** The first block of the output disk: `QARE-VM-OUTPUT 1`, then `exit <code>` and `bytes <length>` lines. */
export const OUTPUT_HEADER_BYTES = 4096
const OUTPUT_MAGIC = 'QARE-VM-OUTPUT 1'

export interface OutputHeader {
  exit: number
  bytes: number
}

/** Read the header the guest writes last, once the stream is whole. Undefined when there is none. */
export function readOutputHeader(block: Buffer): OutputHeader | { problem: string } | undefined {
  const text = block.subarray(0, OUTPUT_HEADER_BYTES).toString('latin1').replace(/\0+$/, '')
  if (text.trim() === '') return undefined
  const lines = text.split('\n').filter((line) => line !== '')
  if (lines[0] !== OUTPUT_MAGIC) return { problem: 'the output disk does not start with the header the guest agent writes' }
  const value = (key: string): number | undefined => {
    const line = lines.find((entry) => entry.startsWith(`${key} `))
    if (line === undefined) return undefined
    const raw = line.slice(key.length + 1)
    return /^\d{1,15}$/.test(raw) ? Number(raw) : undefined
  }
  const exit = value('exit')
  const bytes = value('bytes')
  if (exit === undefined || bytes === undefined || exit > 255) return { problem: 'the output disk header does not name the run\'s exit and the stream\'s length' }
  return { exit, bytes }
}

/** The limits a stream is held to. */
export interface StreamBounds {
  /** The most bytes of file content the stream may carry. */
  maxBytes: number
  /** The most entries (files and directories) it may carry. */
  maxEntries: number
}

export const DEFAULT_STREAM_BOUNDS: StreamBounds = { maxBytes: 2 * 1024 * 1024 * 1024, maxEntries: 200_000 }

/** The evidence directory's own name: every entry is it, or under it. */
export const EVIDENCE_ROOT = 'evidence'

/**
 * The build cache's own name on its disk (#314, phase 6): main_execute's run
 * in the guest exports its image layers, and the guest writes them as one
 * stream under this root, held to the evidence stream's rules.
 */
export const CACHE_ROOT = 'cache'

/**
 * A build cache is image layers, so it is bounded more loosely than evidence:
 * below the 10 GB a repository's Actions caches may hold in all.
 */
export const CACHE_STREAM_BOUNDS: StreamBounds = { maxBytes: 8 * 1024 * 1024 * 1024, maxEntries: 200_000 }

/**
 * Files the runner writes beside the guest's evidence and the guest may never
 * supply: a stream carrying one has it dropped, and the runner writes its own.
 */
export const RUNNER_OWNED = new Set([`${EVIDENCE_ROOT}/boundary.json`, `${EVIDENCE_ROOT}/policy.json`])

export interface StreamEntry {
  path: string
  type: 'file' | 'directory'
  /** Where its content starts in the stream, and how long it is. */
  offset: number
  size: number
}

export type StreamCheck = { ok: true; entries: StreamEntry[]; bytes: number } | { ok: false; rule: string }

/** A source of bytes at an offset: the output disk, or a buffer in a test. */
export interface ByteSource {
  read(offset: number, length: number): Buffer
  length: number
}

export function bufferSource(buffer: Buffer): ByteSource {
  return { read: (offset, length) => buffer.subarray(offset, offset + length), length: buffer.length }
}

const PAX_KEYS = new Set(['path', 'size', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname', 'comment'])

/**
 * Hold a tar stream to the extractor's rules without writing anything: regular
 * files and directories only, no links, devices or sparse files, no absolute
 * path, no `.` or `..` component, every path `evidence` or under it, no path
 * twice, and the bounds on bytes and entries. The first rule broken is named,
 * and the stream is refused whole.
 */
export function checkEvidenceStream(source: ByteSource, start: number, length: number, bounds: StreamBounds = DEFAULT_STREAM_BOUNDS, root: string = EVIDENCE_ROOT): StreamCheck {
  const end = start + length
  if (length % 512 !== 0) return { ok: false, rule: 'the stream is not a whole number of 512-byte blocks' }
  if (end > source.length) return { ok: false, rule: 'the stream is longer than the output disk' }
  const entries: StreamEntry[] = []
  const seen = new Set<string>()
  let bytes = 0
  let offset = start
  let pendingPath: string | undefined
  let pendingSize: number | undefined
  let ended = false
  while (offset + 512 <= end) {
    const header = source.read(offset, 512)
    offset += 512
    if (header.every((byte) => byte === 0)) {
      ended = true
      break
    }
    const checksum = parseOctal(header.subarray(148, 156))
    if (checksum === undefined || checksum !== headerChecksum(header)) return { ok: false, rule: 'a header block fails its checksum' }
    const type = String.fromCharCode(header[156] ?? 0)
    const declared = parseSize(header.subarray(124, 136))
    if (declared === undefined) return { ok: false, rule: 'a header names a size that cannot be read' }
    const size = pendingSize ?? declared
    const padded = Math.ceil(size / 512) * 512
    if (offset + padded > end) return { ok: false, rule: 'an entry runs past the end of the stream' }
    if (type === 'x' || type === 'L') {
      if (size > 1024 * 1024) return { ok: false, rule: 'an extended header is larger than 1 MiB' }
      const body = source.read(offset, size)
      offset += padded
      if (type === 'L') {
        pendingPath = body.toString('utf8').replace(/\0+$/, '')
        continue
      }
      const records = parsePax(body)
      if (typeof records === 'string') return { ok: false, rule: records }
      for (const [key, value] of records) {
        if (!PAX_KEYS.has(key)) return { ok: false, rule: `an extended header carries ${JSON.stringify(key)}, which the extractor does not accept` }
        if (key === 'path') pendingPath = value
        if (key === 'size') {
          if (!/^\d{1,15}$/.test(value)) return { ok: false, rule: 'an extended header names a size that cannot be read' }
          pendingSize = Number(value)
        }
      }
      continue
    }
    const named = pendingPath ?? ustarName(header)
    pendingPath = undefined
    pendingSize = undefined
    if (type !== '0' && type !== '\0' && type !== '5') return { ok: false, rule: `${JSON.stringify(named)} is ${entryKind(type)}, and the stream may carry only regular files and directories` }
    const path = named.replace(/\/+$/, '')
    const problem = pathProblem(path, root)
    if (problem !== undefined) return { ok: false, rule: `${JSON.stringify(named)} ${problem}` }
    if (seen.has(path)) return { ok: false, rule: `${JSON.stringify(path)} appears twice` }
    seen.add(path)
    const isDirectory = type === '5'
    if (isDirectory && size !== 0) return { ok: false, rule: `the directory ${JSON.stringify(path)} carries content` }
    entries.push({ path, type: isDirectory ? 'directory' : 'file', offset, size })
    bytes += size
    if (entries.length > bounds.maxEntries) return { ok: false, rule: `the stream carries more than ${bounds.maxEntries} entries` }
    if (bytes > bounds.maxBytes) return { ok: false, rule: `the stream carries more than ${bounds.maxBytes} bytes` }
    offset += padded
  }
  if (pendingPath !== undefined || pendingSize !== undefined) return { ok: false, rule: 'an extended header names no entry after it' }
  if (!ended) return { ok: false, rule: 'the stream has no end-of-archive block' }
  if (!seen.has(root)) return { ok: false, rule: `the stream carries no ${root} directory` }
  // A file under a path the stream names as a file would need that file to be a directory.
  const files = new Set(entries.filter((entry) => entry.type === 'file').map((entry) => entry.path))
  for (const entry of entries) {
    const parts = entry.path.split('/')
    for (let depth = 1; depth < parts.length; depth++) {
      const parent = parts.slice(0, depth).join('/')
      if (files.has(parent)) return { ok: false, rule: `${JSON.stringify(entry.path)} is under ${JSON.stringify(parent)}, which is a file` }
    }
  }
  return { ok: true, entries, bytes }
}

function pathProblem(path: string, root: string): string | undefined {
  if (path === '') return 'has no name'
  if (path.includes('\0')) return 'carries a NUL byte'
  if (path.startsWith('/')) return 'is an absolute path'
  const parts = path.split('/')
  if (parts.some((part) => part === '..')) return 'climbs out with ..'
  if (parts.some((part) => part === '.' || part === '')) return 'has an empty or . component'
  if (parts[0] !== root) return `is outside ${root}/`
  return undefined
}

function entryKind(type: string): string {
  switch (type) {
    case '1':
      return 'a hard link'
    case '2':
      return 'a symbolic link'
    case '3':
      return 'a character device'
    case '4':
      return 'a block device'
    case '6':
      return 'a FIFO'
    case 'K':
      return 'a long link name'
    case 'S':
      return 'a sparse file'
    case 'g':
      return 'a global extended header'
    default:
      return `an entry of type ${JSON.stringify(type)}`
  }
}

function ustarName(header: Buffer): string {
  const name = cString(header.subarray(0, 100))
  const magic = header.subarray(257, 263).toString('latin1')
  const prefix = magic === 'ustar\0' ? cString(header.subarray(345, 500)) : ''
  return prefix === '' ? name : `${prefix}/${name}`
}

function cString(field: Buffer): string {
  const end = field.indexOf(0)
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8')
}

function parseOctal(field: Buffer): number | undefined {
  const text = field.toString('latin1').replace(/[\0 ]+$/, '').replace(/^ +/, '')
  if (!/^[0-7]{1,12}$/.test(text)) return undefined
  return parseInt(text, 8)
}

function parseSize(field: Buffer): number | undefined {
  // Base-256, which GNU tar writes for a size past 8 GiB: the high bit of the first byte is set.
  if (((field[0] ?? 0) & 0x80) !== 0) {
    let value = (field[0] ?? 0) & 0x7f
    for (let index = 1; index < field.length; index++) value = value * 256 + (field[index] ?? 0)
    return Number.isSafeInteger(value) ? value : undefined
  }
  const text = field.toString('latin1').replace(/[\0 ]+$/, '').replace(/^ +/, '')
  if (text === '') return 0
  return parseOctal(field)
}

function headerChecksum(header: Buffer): number {
  let sum = 0
  for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 32 : (header[index] ?? 0)
  return sum
}

function parsePax(body: Buffer): Array<[string, string]> | string {
  const records: Array<[string, string]> = []
  let offset = 0
  while (offset < body.length) {
    if (body[offset] === 0) break
    const space = body.indexOf(0x20, offset)
    if (space === -1) return 'an extended header record cannot be read'
    const length = Number(body.subarray(offset, space).toString('latin1'))
    if (!Number.isInteger(length) || length <= space - offset + 1 || offset + length > body.length) return 'an extended header record cannot be read'
    const record = body.subarray(space + 1, offset + length).toString('utf8')
    if (!record.endsWith('\n')) return 'an extended header record cannot be read'
    const equals = record.indexOf('=')
    if (equals <= 0) return 'an extended header record cannot be read'
    records.push([record.slice(0, equals), record.slice(equals + 1, -1)])
    offset += length
  }
  return records
}

/**
 * Write a stream that passed its check into `evidenceDir`, which must not
 * exist yet: it is made here, and so is every directory under it, so nothing
 * already on the runner (a link the checkout carried, say) is followed. Files
 * the runner owns are left out. Modes are the runner's, never the stream's.
 */
export function extractEvidenceStream(source: ByteSource, entries: StreamEntry[], evidenceDir: string, root: string = EVIDENCE_ROOT): { written: number; dropped: string[] } {
  mkdirSync(evidenceDir, { mode: 0o755 })
  const dropped: string[] = []
  let written = 0
  const owned = root === EVIDENCE_ROOT ? RUNNER_OWNED : new Set<string>()
  const ordered = [...entries].sort((a, b) => a.path.split('/').length - b.path.split('/').length)
  for (const entry of ordered) {
    if (entry.path === root) continue
    if (owned.has(entry.path)) {
      dropped.push(entry.path)
      continue
    }
    const target = join(evidenceDir, entry.path.slice(root.length + 1))
    const parts = entry.path.split('/')
    // Parents a stream did not list are made too, each under one this call made.
    for (let depth = 2; depth < parts.length; depth++) mkdirSync(join(evidenceDir, ...parts.slice(1, depth)), { recursive: true, mode: 0o755 })
    if (entry.type === 'directory') {
      mkdirSync(target, { recursive: true, mode: 0o755 })
      continue
    }
    const fd = openSync(target, 'wx', 0o644)
    try {
      let done = 0
      while (done < entry.size) {
        const chunk = source.read(entry.offset + done, Math.min(1024 * 1024, entry.size - done))
        writeSync(fd, chunk)
        done += chunk.length
      }
    } finally {
      closeSync(fd)
    }
    written++
  }
  return { written, dropped }
}

/** The output disk, read by offset, so the stream is checked and then written without being held in memory. */
export function fileSource(path: string): ByteSource & { close(): void } {
  const fd = openSync(path, 'r')
  const length = fstatSync(fd).size
  return {
    length,
    read(offset: number, size: number): Buffer {
      const buffer = Buffer.alloc(size)
      let done = 0
      while (done < size) {
        const count = readSync(fd, buffer, done, size - done, offset + done)
        if (count === 0) break
        done += count
      }
      return buffer.subarray(0, done)
    },
    close: () => closeSync(fd),
  }
}

export type CollectOutcome =
  | { ok: true; verdict: string; guestExit: number; written: number; dropped: string[] }
  | { ok: false; reason: string; guestExit?: number }

export interface CollectOpts {
  /** The output disk the guest wrote. */
  output: string
  /** Where the evidence goes: it must not exist yet. */
  evidenceDir: string
  /** The runner's record of the boundary, written into boundary.json and result.json. */
  boundary: RunBoundary & { boundary: 'vm' }
  bounds?: StreamBounds
  /** The images the runner pulled and handed in (#314, phase 3), recorded in boundary.json only. */
  images?: BoundaryImages
  /**
   * The network boundary (phase 4): the policy the run held to and what the
   * runner's resolver and firewall recorded, each undefined when it could not
   * be read. Absent for a VM with no network interface.
   */
  network?: { policy: BoundaryPolicy; resolver: ResolverRecord | undefined; firewall: FirewallRecord | undefined }
}

/** One image the runner pulled for the guest: handed in by the digest the pull resolved, or left out, naming why. */
export interface BoundaryImage {
  ref: string
  digest?: string
  for: string[]
  handedIn: boolean
  reason?: string
}

/** What the runner handed into the VM, and what could not be known before a build ran (`qare boundary images`). */
export interface BoundaryImages {
  images: BoundaryImage[]
  unresolved: Array<{ for: string; reason: string }>
}

const VERDICTS = ['passed', 'failed', 'blocked', 'refused', 'waived']

/**
 * Collect what the guest wrote: read the header, hold the stream to the rules,
 * extract it, write the runner's boundary.json beside it, and record the
 * boundary in result.json. Any rule broken, a missing header or a result the
 * guest did not write is a reason for the run to be blocked, named.
 */
export async function collectEvidence(opts: CollectOpts): Promise<CollectOutcome> {
  if (await lstat(opts.evidenceDir).then(() => true, () => false))
    return { ok: false, reason: `the evidence directory ${opts.evidenceDir} is already there, so the guest's evidence was not laid over it` }
  const source = fileSource(opts.output)
  try {
    const header = readOutputHeader(source.read(0, OUTPUT_HEADER_BYTES))
    if (header === undefined) return { ok: false, reason: 'the guest wrote no evidence stream to its output disk' }
    if ('problem' in header) return { ok: false, reason: header.problem }
    const check = checkEvidenceStream(source, OUTPUT_HEADER_BYTES, header.bytes, opts.bounds)
    if (!check.ok) return { ok: false, reason: `the guest's evidence stream was refused whole: ${check.rule}`, guestExit: header.exit }
    const { written, dropped } = extractEvidenceStream(source, check.entries, opts.evidenceDir)
    const images = opts.images === undefined ? {} : { images: opts.images.images, unresolvedImages: opts.images.unresolved }
    // What left the VM (phase 4), from the runner's own records: the policy
    // goes beside the evidence as the run held to it, and the record decides
    // what the run's verdict can be.
    const network = opts.network === undefined ? undefined : boundaryRecordOf(opts.network)
    const boundary: RunBoundary = {
      ...opts.boundary,
      ...(network === undefined
        ? {}
        : { network: 'allow-list' as const, ...(network.refused.length === 0 ? {} : { refused: network.refused }), ...(network.incomplete.length === 0 ? {} : { incomplete: network.incomplete }) }),
    }
    if (opts.network !== undefined) await writeFile(join(opts.evidenceDir, 'policy.json'), `${JSON.stringify(opts.network.policy, null, 2)}\n`)
    await writeFile(
      join(opts.evidenceDir, 'boundary.json'),
      `${JSON.stringify(
        {
          schemaVersion: '1',
          ...boundary,
          ...images,
          ...(network === undefined
            ? {}
            : {
                allowed: network.allowed,
                lookups: network.lookups,
                connections: network.connections,
                proxied: network.proxied,
                silent: network.silent,
                ipv6Packets: network.ipv6Packets,
                otherFrames: network.otherFrames,
              }),
          guestExit: header.exit,
          complete: network === undefined || network.incomplete.length === 0,
        },
        null,
        2,
      )}\n`,
    )
    const resultPath = join(opts.evidenceDir, 'result.json')
    let result: unknown
    try {
      result = JSON.parse(await readFile(resultPath, 'utf8'))
    } catch {
      return { ok: false, reason: `the run in the VM exited ${header.exit} and wrote no readable result.json`, guestExit: header.exit }
    }
    if (result === null || typeof result !== 'object' || Array.isArray(result) || !VERDICTS.includes(String((result as { verdict?: unknown }).verdict)))
      return { ok: false, reason: `the run in the VM exited ${header.exit} and its result.json names no verdict`, guestExit: header.exit }
    let record = result as { verdict: string; environment?: Record<string, unknown>; criteria?: unknown }
    if (record.environment !== undefined && (record.environment === null || typeof record.environment !== 'object' || Array.isArray(record.environment)))
      return { ok: false, reason: 'the result.json the run in the VM wrote has an environment that is not a JSON object', guestExit: header.exit }
    if (network !== undefined) {
      if (!Array.isArray(record.criteria)) return { ok: false, reason: 'the result.json the run in the VM wrote has no criteria to hold to the boundary\'s record', guestExit: header.exit }
      record = applyBoundaryOutcome(record as unknown as RunResult, network) as unknown as typeof record
    }
    if (record.environment !== undefined) record.environment.boundary = network === undefined ? boundary : { ...boundary, observations: networkObservations(network) }
    await writeFile(resultPath, `${JSON.stringify(record, null, 2)}\n`)
    return { ok: true, verdict: record.verdict, guestExit: header.exit, written, dropped }
  } finally {
    source.close()
  }
}

export type CacheCollectOutcome = { ok: true; written: number; bytes: number } | { ok: false; reason: string }

/**
 * Collect the build cache main_execute's run wrote inside the VM (#314, phase
 * 6): read the header the guest wrote last on its cache disk, hold the stream
 * under `cache/` to the evidence stream's rules, and extract it into `into`,
 * which must not be there yet. Nothing in it touches a verdict: a stream that
 * breaks a rule, or none at all, saves no cache, named.
 */
export async function collectCacheStream(opts: { output: string; into: string; bounds?: StreamBounds }): Promise<CacheCollectOutcome> {
  if (await lstat(opts.into).then(() => true, () => false))
    return { ok: false, reason: `the build cache directory ${opts.into} is already there, so the guest's cache was not laid over it` }
  const source = fileSource(opts.output)
  try {
    const header = readOutputHeader(source.read(0, OUTPUT_HEADER_BYTES))
    if (header === undefined) return { ok: false, reason: 'the guest wrote no build cache stream to its cache disk' }
    if ('problem' in header) return { ok: false, reason: header.problem.replace('output disk', 'cache disk') }
    const check = checkEvidenceStream(source, OUTPUT_HEADER_BYTES, header.bytes, opts.bounds ?? CACHE_STREAM_BOUNDS, CACHE_ROOT)
    if (!check.ok) return { ok: false, reason: `the guest's build cache stream was refused whole: ${check.rule}` }
    const { written } = extractEvidenceStream(source, check.entries, opts.into, CACHE_ROOT)
    return { ok: true, written, bytes: check.bytes }
  } finally {
    source.close()
  }
}
