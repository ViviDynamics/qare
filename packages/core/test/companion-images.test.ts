import { expect, test } from 'vitest'
import { companionRequests, companionImages, githubCommit, resolveReferences, type CompanionRequest } from '../src/companions.js'
import type { RunDocker } from '../src/base-image.js'

const first = 'a'.repeat(40)
const other = 'b'.repeat(40)
const digest = 'sha256:' + 'c'.repeat(64)
const api: CompanionRequest = {
  side: 'base', service: 'api', repository: 'acme/api', revision: 'release/two', image: 'ghcr.io/acme/api:sha-{revision}',
}
const both = [api, { ...api, side: 'head' as const }]
const runWith = (calls: string[][], label = first): RunDocker => async (args) => {
  calls.push(args)
  return { code: 0, stderr: '', stdout: JSON.stringify([{
    RepoDigests: ['ghcr.io/acme/unrelated@' + digest, 'ghcr.io/acme/api@' + digest],
    Config: { Labels: { 'org.opencontainers.image.revision': label } },
  }]) }
}

test('a pair is scoped to its named profile and never changes another app using the same service', () => {
  const { service, repository, revision, image } = api
  const profile = { companions: [{ service, repository, revision, image }] }
  const profiles = ['left', 'right'].map((key) => ({ key, profile }))
  const requests = companionRequests(profiles, { 'right/api': 27 }, true)
  expect(requests.map((r) => [r.profile, r.side, r.pullRequest])).toEqual([
    ['left', 'base', undefined], ['left', 'head', undefined], ['right', 'base', undefined], ['right', 'head', 27],
  ])
  expect(() => companionRequests(profiles, { api: 27 }, true)).toThrow(/no companion/)
})

test('default companions resolve and pull once even when a branch could move between sides', async () => {
  let count = 0
  const calls: string[][] = []
  const records = await companionImages(both, { resolveCompanion: async () => ++count === 1 ? first : other, runDocker: runWith(calls) })
  expect(count).toBe(1)
  expect(calls).toEqual([['pull', '--', 'ghcr.io/acme/api:sha-' + first], ['image', 'inspect', '--', 'ghcr.io/acme/api:sha-' + first]])
  expect(records).toEqual(['base', 'head'].map((side) => ({
    service: 'api', repository: 'acme/api', side, revision: first, image: 'ghcr.io/acme/api:sha-' + first, digest,
  })))
})

test('paired companions read a branch and PR head through distinct GitHub paths with no credentials', async () => {
  const urls: string[] = []
  const request = async (url: string, options: RequestInit) => {
    urls.push(url)
    expect(options.redirect).toBe('error')
    expect(new Headers(options.headers).has('authorization')).toBe(false)
    return Response.json(url.includes('/pulls/') ? { head: { sha: other }, merge_commit_sha: 'c'.repeat(40) } : { sha: first })
  }
  const list = await resolveReferences([api, { ...api, side: 'head', pullRequest: 23 }], (spec) => githubCommit(spec, request))
  expect(urls.map((u) => new URL(u).pathname)).toEqual(['/repos/acme/api/commits/release%2Ftwo', '/repos/acme/api/pulls/23'])
  expect(list.map((x) => [x.side, x.revision, x.image])).toEqual([
    ['base', first, 'ghcr.io/acme/api:sha-' + first],
    ['head', other, 'ghcr.io/acme/api:sha-' + other],
  ])
  expect(await resolveReferences([{ ...api, revision: first }], async () => { throw new Error('unexpected network') })).toMatchObject([{ revision: first }])
})

test('companion failures never accept unavailable revisions, failed pulls, wrong labels or unrelated digests', async () => {
  const resolveCompanion = async () => first
  const ok = runWith([])
  const missing: RunDocker = async () => ({ code: 1, stdout: '', stderr: 'failed' })
  const unknown: RunDocker = async () => ({ code: 0, stdout: JSON.stringify([{ RepoDigests: ['other@' + digest] }]), stderr: '' })
  for (const runDocker of [missing, runWith([], other), unknown]) {
    await expect(companionImages(both, { resolveCompanion, runDocker })).rejects.toThrow(
      new RegExp('acme/api.*' + first + '.*ghcr.io/acme/api:sha-' + first),
    )
  }
  await expect(companionImages(both, { resolveCompanion: async () => 'abc', runDocker: ok })).rejects.toThrow(/acme\/api.*release\/two/)
  await expect(githubCommit(api, async () => new Response(null, { status: 404 }))).rejects.toThrow(/404/)
  await expect(resolveReferences([{ ...api, repository: 'foo/../bar' }], resolveCompanion)).rejects.toThrow(/repository/)
})

test('the digest belongs to this pull even if a tag lists several manifests for the same repository', async () => {
  const second = 'sha256:' + 'e'.repeat(64)
  const pull = (message: string): RunDocker => async (args) => ({
    code: 0, stderr: '', stdout: args[0] === 'pull' ? message : JSON.stringify([{
      RepoDigests: ['ghcr.io/acme/api@' + digest, 'ghcr.io/acme/api@' + second],
    }]),
  })
  const resolveCompanion = async () => first
  const images = await companionImages(both, { resolveCompanion, runDocker: pull('Digest: ' + second) })
  expect(images.map((pin) => pin.digest)).toEqual([second, second])
  for (const message of ['', 'Digest: sha256:' + 'f'.repeat(64)])
    await expect(companionImages(both, { resolveCompanion, runDocker: pull(message) })).rejects.toThrow(/digest/)
})
