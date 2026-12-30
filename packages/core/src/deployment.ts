import { setTimeout as delay } from 'node:timers/promises'
import { parseDurationMs } from './duration.js'
import { readCapped } from './http-run.js'
import type { SingleProfileJob } from './job.js'
import { pathOnTarget, type ProfileTarget, type TargetMarkerSource } from './profile.js'
import type { RunTarget } from './result.js'
import { isTargetMarker } from './target-marker.js'

type Observed = Pick<RunTarget, 'revision' | 'dataset'>
type Markers = Observed & Pick<RunTarget, 'revisionChecked' | 'expectedRevision' | 'expectedDataset'>

const keys = ['revision', 'dataset'] as const

/** One response per path per attempt. Never store the body, headers or a transport error in evidence. */
async function readMarkers(url: string, sources: Map<keyof Observed, TargetMarkerSource>, signal: AbortSignal): Promise<Observed> {
  const found: Observed = {}
  try {
    const response = await fetch(url, { redirect: 'error', headers: { 'cache-control': 'no-cache, no-store' }, signal })
    let fields: unknown
    if (response.status === 200 && [...sources.values()].some((source) => 'field' in source)) {
      const body = await readCapped(response, 64 * 1024)
      if (!body.truncated) {
        try { fields = JSON.parse(body.bytes.toString('utf8')) } catch { /* unavailable JSON, headers may still be useful */ }
      }
    } else {
      await response.body?.cancel()
    }
    if (response.status !== 200) return found
    for (const [key, source] of sources) {
      const value = 'header' in source
        ? response.headers.get(source.header)
        : fields && typeof fields === 'object' && !Array.isArray(fields) && Object.hasOwn(fields, source.field)
          ? (fields as Record<string, unknown>)[source.field] : undefined
      if (isTargetMarker(value)) found[key] = value
    }
  } catch {
    // A rollout may not be ready yet. Retry within the same deadline.
  }
  return found
}

/** Health has succeeded. Both assertions must hold in the same poll before any criterion runs. */
export async function checkDeployment(target: ProfileTarget, job: SingleProfileJob, intervalMs = 500): Promise<{ markers: Markers; problem?: string }> {
  const oneOff = job.baseRef === 'none' && job.headRef === 'as running'
  if (target.revision && !isTargetMarker(job.headRef))
    return { markers: {}, problem: 'the job head is not a valid deployment revision' }
  const expected: Markers = {
    ...(target.revision && !oneOff ? { expectedRevision: job.headRef } : {}),
    ...(job.expectedDataset === undefined ? {} : { expectedDataset: job.expectedDataset }),
  }
  if (job.expectedDataset !== undefined && !target.dataset)
    return { markers: expected, problem: `expected dataset ${JSON.stringify(job.expectedDataset)} but the target declares no dataset source` }
  const paths = new Map<string, Map<keyof Observed, TargetMarkerSource>>()
  for (const key of keys) {
    const source = target[key]
    if (!source) continue
    const url = pathOnTarget(target.url, source.path)
    if (!url) return { markers: expected, problem: `the ${key} path leaves the target` }
    const group = paths.get(url) ?? new Map<keyof Observed, TargetMarkerSource>()
    group.set(key, source)
    paths.set(url, group)
  }
  if (!paths.size) return { markers: expected }
  const deadline = Date.now() + parseDurationMs(target.health.timeout)
  let last: Observed = {}
  while (Date.now() < deadline) {
    const signal = AbortSignal.timeout(Math.max(1, Math.min(10_000, deadline - Date.now())))
    const answers = await Promise.all([...paths].map(([url, sources]) => readMarkers(url, sources, signal)))
    const observed: Observed = Object.assign({}, ...answers)
    const markers = { ...expected, ...observed, revisionChecked: observed.revision !== undefined && expected.expectedRevision !== undefined }
    const complete = (!target.revision || observed.revision !== undefined) && (!target.dataset || observed.dataset !== undefined)
    if (complete && (!expected.expectedRevision || expected.expectedRevision === observed.revision) &&
        (!expected.expectedDataset || expected.expectedDataset === observed.dataset) && Date.now() <= deadline)
      return { markers }
    // A final timed-out request must not erase the last reported mismatch.
    // Retain observations only for diagnostics, never to satisfy another poll.
    if (observed.revision !== undefined || observed.dataset !== undefined) last = observed
    const remaining = deadline - Date.now()
    if (remaining > 0) await delay(Math.min(intervalMs, remaining))
  }
  const markers = { ...expected, ...last, revisionChecked: last.revision !== undefined && expected.expectedRevision !== undefined }
  const details = keys.filter((key) => target[key]).map((key) => {
    const wanted = key === 'revision' ? expected.expectedRevision : expected.expectedDataset
    const actual = last[key] === undefined ? 'unavailable' : JSON.stringify(last[key])
    return `${key} ${actual}` + (wanted === undefined ? '' : `, expected ${JSON.stringify(wanted)}`)
  })
  return { markers, problem: `the target did not report all required markers together within ${target.health.timeout}. Last observations: ${details.join('; ')}` }
}
