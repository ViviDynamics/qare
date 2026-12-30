import { expect, test, vi } from 'vitest'
import { parseJob, stackImagesOf } from '../src/index.js'
import { companionImages, type CompanionRequest } from '../src/companions.js'
import type { RunDocker } from '../src/base-image.js'

const spec = { service: 'api', repository: 'acme/api', revision: 'main', image: 'ghcr.io/acme/api:{revision}' }
const requests: CompanionRequest[] = [{ ...spec, side: 'base' }, { ...spec, side: 'head', pullRequest: 27 }]
const records = requests.map((request, i) => {
  const revision = (i ? 'b' : 'a').repeat(40)
  return { ...request, revision, image: spec.image.replace('{revision}', revision), digest: 'sha256:' + revision.padEnd(64, '0') }
})

test('offline VM discovery lists the default and paired requests and omits both displaced builds and tags', async () => {
  const job = parseJob({
    repoPath: '.', id: 'vm', headRef: 'new', baseRef: 'old', evidenceDir: 'evidence', post: 'none', pairs: { api: 27 },
    profile: { inline: { companions: [spec], base: { criteria: 'all' }, app: {
      boot: { compose: 'compose.yml', service: 'web' }, seed: { command: 'true' },
      health: { http: ['http:', '//localhost:3000/up'].join(''), timeout: '5s' },
    }, stubs: [], visual: { widths: [], themes: [] }, suites: [] } },
    criteria: [{ id: 'page', text: 'page loads', checks: [{ kind: 'command', run: 'true' }] }],
  })
  for (const api of [{ image: 'do-not-use:old' }, { build: { dockerfile_inline: 'FROM do-not-use:latest' } }]) {
    const config = JSON.stringify({ services: { web: { image: 'web:1' }, api } })
    const list = await stackImagesOf(job, { runCompose: async () => ({ code: 0, stdout: config, stderr: '' }) })
    expect(list.companions).toEqual(requests)
    expect(list.images.map((entry) => entry.ref)).toEqual(['web:1'])
    expect(list.unresolved).toEqual([])
  }
})

test('the guest verifies both handed-in digests without fetching refs or pulling tags', async () => {
  const inspect: RunDocker = async (args) => {
    const row = records.find((item) => args.at(-1) === 'ghcr.io/acme/api@' + item.digest)
    expect(args.slice(0, 3)).toEqual(['image', 'inspect', '--'])
    if (!row) throw new Error('unexpected image')
    return { code: 0, stdout: JSON.stringify([{ RepoDigests: [args.at(-1)], Config: { Labels: { 'org.opencontainers.image.revision': row.revision } } }]), stderr: '' }
  }
  const resolveCompanion = vi.fn(async () => { throw new Error('unexpected network') })
  const opts = { runDocker: inspect, resolveCompanion, handedInCompanions: async () => records }
  vi.stubEnv('QARE_IMAGES_HANDED_IN', '1')
  try {
    expect(await companionImages(requests, opts)).toEqual(records)
    expect(resolveCompanion).not.toHaveBeenCalled()
    for (const patch of [{ image: 'other:tag' }, { pullRequest: 22 }, { revision: 'not-a-sha' }, { service: 'worker' }, { digest: 'bad' }]) {
      const tampered = [records[0], { ...records[1], ...patch }]
      await expect(companionImages(requests, { ...opts, handedInCompanions: async () => tampered })).rejects.toThrow(/companion/)
    }
    await expect(companionImages(requests, { ...opts, handedInCompanions: async () => [] })).rejects.toThrow(/companion/)
    await expect(companionImages(requests, { ...opts, runDocker: async () => ({ code: 1, stderr: '', stdout: '' }) })).rejects.toThrow(/acme\/api.*ghcr.io/)
    expect(resolveCompanion).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
  }
})
