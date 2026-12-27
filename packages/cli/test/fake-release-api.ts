import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * Loopback-only fake of the GitHub API the release gate reads (#483), like
 * action/test/fake-github.ts: qare's releases and its latest, the proving
 * ground's scenario listing and its results/<release>.json, and a
 * collaborator's permission. No external service is contacted.
 */

export const QARE = 'ViviDynamics/qare'
export const GROUND = 'ViviDynamics/qare-proving-ground'

/** The proving ground's page for a release's score, as the gate links it. */
export const scorePage = (release: string): string => `https://github.com/${GROUND}/blob/main/results/${release}.md`

export interface FakeScore {
  scenarios: string[]
  planted?: object
  falseProven?: Array<{ scenario: string; number: number; runs: number; of: number }>
}

export interface FakeReleaseApi {
  url: string
  releases: Array<{ tag_name: string; draft?: boolean; prerelease?: boolean }>
  latest: string | undefined
  scenarios: string[]
  scores: Map<string, FakeScore>
  permissions: Map<string, string>
  /** Each request as "<method> <path> <authorization or none>". */
  calls: string[]
  /** Accept headers sent for a results file, which the contents API answers raw only when asked. */
  rawAccepts: string[]
  close: () => Promise<void>
}

export async function startFakeReleaseApi(): Promise<FakeReleaseApi> {
  const state: Omit<FakeReleaseApi, 'url' | 'close'> = {
    releases: [],
    latest: undefined,
    scenarios: [],
    scores: new Map(),
    permissions: new Map(),
    calls: [],
    rawAccepts: [],
  }
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? ''
    state.calls.push(`${req.method ?? 'GET'} ${path} ${req.headers.authorization ?? 'none'}`)
    const send = (status: number, body: unknown, raw = false): void => {
      res.writeHead(status, { 'content-type': raw ? 'text/plain' : 'application/json' })
      res.end(raw ? String(body) : JSON.stringify(body))
    }
    if (path === `/repos/${QARE}/releases`) return send(200, state.releases.map((r) => ({ draft: false, prerelease: false, ...r })))
    if (path === `/repos/${QARE}/releases/latest`) return state.latest ? send(200, { tag_name: state.latest }) : send(404, { message: 'Not Found' })
    if (path === `/repos/${GROUND}/contents/scenarios`)
      return send(200, [...state.scenarios.map((name) => ({ name, type: 'dir' })), { name: 'README.md', type: 'file' }])
    const result = new RegExp(`^/repos/${GROUND}/contents/results/(.+)\\.json$`).exec(path)
    if (result) {
      const score = state.scores.get(result[1] ?? '')
      if (!score) return send(404, { message: 'Not Found' })
      state.rawAccepts.push(String(req.headers.accept ?? ''))
      const falseProven = score.falseProven ?? []
      const body = {
        release: result[1],
        summary: { falseProven, falseProvenRuns: falseProven.reduce((n, f) => n + f.runs, 0) },
        scenarios: score.scenarios.map((scenario) =>
          scenario === 'planted-regression' ? { scenario, release: result[1], ...score.planted } : { scenario },
        ),
      }
      return send(200, JSON.stringify(body), true)
    }
    const permission = new RegExp(`^/repos/${QARE}/collaborators/([^/]+)/permission$`).exec(path)
    if (permission) {
      const level = state.permissions.get(decodeURIComponent(permission[1] ?? ''))
      return level ? send(200, { permission: level }) : send(404, { message: 'Not Found' })
    }
    send(404, { message: 'Not Found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return Object.assign(state, {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  })
}
