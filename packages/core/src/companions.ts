import { readFile } from 'node:fs/promises'
import { defaultRunDocker, IMAGES_HANDED_IN_ENV, type RunDocker } from './base-image.js'
import { parseCompanions, type ProfileCompanion, type QaProfile } from './profile.js'

export interface CompanionRequest extends ProfileCompanion {
  side: 'base' | 'head'
  profile?: string
  pullRequest?: number
}

/** The head declarations own both sides. A job can select only a PR number, never an image. */
export function companionRequests(profiles: Array<{ key: string; profile: Pick<QaProfile, 'companions' | 'base'> }>, pairs: Record<string, number> | undefined, both: boolean): CompanionRequest[] {
  const unmatched = new Set(Object.keys(pairs ?? {}))
  const requests: CompanionRequest[] = []
  for (const { key, profile } of profiles) {
    for (const spec of profile.companions ?? []) {
      const name = key ? `${key}/${spec.service}` : spec.service
      const pullRequest = unmatched.delete(name) ? pairs?.[name] : undefined
      const declared = key ? { ...spec, profile: key } : spec
      if (both && profile.base?.criteria !== 'none') requests.push({ ...declared, side: 'base' })
      requests.push({ ...declared, side: 'head', ...(pullRequest === undefined ? {} : { pullRequest }) })
    }
  }
  if (unmatched.size) throw new Error(`no companion declared for ${[...unmatched].join(', ')}`)
  return requests
}

/** A commit and the rendered tag, then the immutable identity observed at pull time. */
export type CompanionImage = CompanionRequest & { digest: string }
export type ResolveCompanion = (request: CompanionRequest) => Promise<string>
export const COMMIT = /^[0-9a-f]{40}$/
export const DIGEST = /^sha256:[0-9a-f]{64}$/

type Read = (url: string, options: RequestInit) => Promise<Response>

/** No checkout, redirects or ambient credentials. The paired ref is the PR head, never the test merge. */
export async function githubCommit(request: CompanionRequest, read: Read = fetch): Promise<string> {
  const { repository, revision, pullRequest } = request
  const path = pullRequest === undefined ? `commits/${encodeURIComponent(revision)}` : `pulls/${pullRequest}`
  const response = await read(`https://api.github.com/repos/${repository}/${path}`, {
    signal: AbortSignal.timeout(15_000), redirect: 'error', credentials: 'omit',
  })
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`)
  const body = await response.json() as { sha?: unknown; head?: { sha?: unknown } }
  const sha = pullRequest === undefined ? body.sha : body.head?.sha
  if (typeof sha !== 'string' || !COMMIT.test(sha)) throw new Error('GitHub did not return a commit')
  return sha
}

export function companionRequest(value: unknown): CompanionRequest {
  if (!value || typeof value !== 'object') throw new Error('expected a companion request')
  const { side, pullRequest, profile, ...spec } = value as CompanionRequest
  const [parsed] = parseCompanions([spec])
  if (!parsed || (side !== 'base' && side !== 'head') ||
      (pullRequest !== undefined && (side !== 'head' || !Number.isSafeInteger(pullRequest) || pullRequest <= 0)) ||
      (profile !== undefined && (typeof profile !== 'string' || !/^[\w.-]+$/.test(profile))))
    throw new Error('invalid companion profile, side or pull request')
  return { ...parsed, side, ...(profile === undefined ? {} : { profile }), ...(pullRequest === undefined ? {} : { pullRequest }) }
}

/** Freeze a moving branch or PR once for the entire job, even across profiles. */
export async function resolveReferences(requests: CompanionRequest[], resolve: ResolveCompanion = githubCommit): Promise<CompanionRequest[]> {
  const commits = new Map<string, string>()
  const pins = []
  for (const spec of requests.map(companionRequest)) {
    const { repository, revision, pullRequest } = spec
    const key = pullRequest === undefined ? `${repository} ref ${revision}` : `${repository} PR #${pullRequest}`
    let commit = commits.get(key)
    if (commit === undefined) {
      try {
        commit = pullRequest === undefined && COMMIT.test(revision) ? revision : await resolve(spec)
        if (typeof commit !== 'string' || !COMMIT.test(commit)) throw new Error('expected a full commit')
      } catch (error) {
        throw new Error(`could not resolve companion ${key} for ${spec.service}: ${error instanceof Error ? error.message : 'no response'}`)
      }
      commits.set(key, commit)
    }
    pins.push({ ...spec, revision: commit, image: spec.image.replace('{revision}', commit) })
  }
  return pins
}

export function pinnedImage(pin: CompanionImage): string {
  return pin.image.slice(0, pin.image.lastIndexOf(':')) + '@' + pin.digest
}

export function companionName(pin: CompanionRequest): string {
  return `${pin.side} companion ${pin.service} from ${pin.repository} at ${pin.revision} (${pin.image})`
}

function normalRepository(name: string): string {
  return name.replace(/^docker\.io\//, '').replace(/^library\//, '')
}

/** A local tag is never a fallback for a failed pull. Read only the digest for the requested repository. */
async function pull(pin: CompanionRequest, run: RunDocker): Promise<string> {
  const ref = pin.image
  const pulled = await run(['pull', '--', ref], 300_000)
  if (pulled.code !== 0) throw new Error(`docker pull exited ${pulled.code}`)
  const digest = /^Digest:\s*(sha256:[0-9a-f]{64})\s*$/m.exec(pulled.stdout)?.[1]
  return inspect(pin, ref, run, digest)
}

async function inspect(pin: CompanionRequest, ref: string, run: RunDocker, expected?: string): Promise<string> {
  const result = await run(['image', 'inspect', '--', ref], 60_000)
  if (result.code !== 0) throw new Error('docker image inspect failed')
  const [info] = JSON.parse(result.stdout) as Array<{ RepoDigests?: string[]; Config?: { Labels?: Record<string, string> } }>
  const label = info?.Config?.Labels?.['org.opencontainers.image.revision']
  if (label !== undefined && label.toLowerCase() !== pin.revision) throw new Error('the revision label disagrees with the commit')
  const repo = normalRepository(pin.image.slice(0, pin.image.lastIndexOf(':')))
  const candidates = new Set<string>()
  for (const name of info?.RepoDigests ?? []) {
    const [repository, digest] = name.split('@')
    if (repository && digest && normalRepository(repository) === repo && DIGEST.test(digest)) candidates.add(digest)
  }
  // Several registry manifests can name one local image. The pull's digest,
  // when present, must also belong to this image and repository.
  const digest = expected ?? (candidates.size === 1 ? [...candidates][0] : undefined)
  if (!digest || !candidates.has(digest)) throw new Error('the image has no unambiguous matching repository digest')
  return digest
}

/** Match the runner's record back to the job. Never resolve a moving ref or contact a registry inside the VM. */
async function guestImages(requests: CompanionRequest[], run: RunDocker, read: () => Promise<unknown>): Promise<CompanionImage[]> {
  const rows = await read().catch(() => undefined)
  if (!Array.isArray(rows) || rows.length !== requests.length) throw new Error('the VM did not receive the requested companion images')
  const pins = await resolveReferences(requests, async (spec) => {
    const index = requests.findIndex((req) => req.side === spec.side && req.service === spec.service && req.profile === spec.profile)
    return (rows[index] as CompanionImage | undefined)?.revision ?? ''
  })
  const records: CompanionImage[] = []
  for (const [i, pin] of pins.entries()) {
    const row = rows[i] as CompanionImage | undefined
    if (!row || row.service !== pin.service || row.repository !== pin.repository || row.side !== pin.side ||
        row.pullRequest !== pin.pullRequest || row.profile !== pin.profile || row.revision !== pin.revision ||
        row.image !== pin.image || typeof row.digest !== 'string' || !DIGEST.test(row.digest))
      throw new Error(`the VM received a different image for ${companionName(pin)}`)
    const record = { ...pin, digest: row.digest }
    const actual = await inspect(pin, pinnedImage(record), run, record.digest).catch(() => undefined)
    if (actual !== record.digest) throw new Error(`the VM could not verify ${companionName(pin)} at ${record.digest}`)
    records.push(record)
  }
  return records
}

export async function companionImages(requests: CompanionRequest[], opts: {
  resolveCompanion?: ResolveCompanion
  runDocker?: RunDocker
  handedInCompanions?: () => Promise<unknown>
}): Promise<CompanionImage[]> {
  if (process.env[IMAGES_HANDED_IN_ENV] === '1') {
    const read = opts.handedInCompanions ?? (async () => JSON.parse(await readFile('/opt/qare-companions.json', 'utf8')) as unknown)
    return guestImages(requests, opts.runDocker ?? defaultRunDocker, read)
  }
  const images = new Map<string, string>()
  const pins = await resolveReferences(requests, opts.resolveCompanion)
  const records = []
  for (const pin of pins) {
    let digest = images.get(pin.image)
    if (!digest) {
      try {
        digest = await pull(pin, opts.runDocker ?? defaultRunDocker)
      } catch (error) {
        throw new Error(`could not pull or verify ${companionName(pin)}: ${error instanceof Error ? error.message : 'no response'}`)
      }
      images.set(pin.image, digest)
    }
    records.push({ ...pin, digest })
  }
  return records
}
