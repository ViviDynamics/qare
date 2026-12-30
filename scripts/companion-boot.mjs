// The example shop connects to two real catalogue builds in a loopback-only
// registry. GitHub revision lookup is the only simulated part of this run.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { loadPlan, loadProfile, loadResult, runJob, stopApp } from '../packages/core/dist/index.js'

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim()
const [image] = process.argv.slice(2)
assert.ok(image, 'supply the QARE core image for stack containment')
const example = resolve('examples/companion-app')
const root = await mkdtemp(join(tmpdir(), 'qare-companion-builds-'))
const base = 'a'.repeat(40)
const paired = 'b'.repeat(40)
const tags = []
let registry
try {
  // Bind only to the daemon host's loopback, including on Docker Desktop
  // where a port forwarded to the developer's machine is a different host.
  registry = docker('run', '-dt', '--rm', '--network', 'host', '-e', 'REGISTRY_HTTP_ADDR=127.0.0.1:0', 'registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373')
  let address
  for (let i = 0; i < 50 && !address; i++) {
    address = docker('logs', registry).match(/listening on (127\.0\.0\.1:\d+)/)?.[1]
    if (!address) await delay(100)
  }
  assert.ok(address, 'the loopback registry did not start')
  const catalogue = address + '/acme/api'
  for (const sha of [base, paired]) {
    const tag = catalogue + ':' + sha
    docker('build', '--load', '-q', '--build-arg', 'REVISION=' + sha, '-t', tag, join(example, 'api'))
    tags.push(tag)
    docker('push', tag)
  }
  const plan = loadPlan(await readFile(join(example, 'plan.json'), 'utf8'))
  const check = plan.criteria[0].checks[0]
  assert.equal(check.kind, 'http')
  const profile = await loadProfile(join(example, '.qa'))
  assert.equal(profile.companions.length, 1)
  profile.companions[0].image = profile.companions[0].image.replace('ghcr.io/acme/api', catalogue)
  profile.app.boot.compose = resolve(profile.app.boot.compose)
  const baseRepo = join(root, 'base')
  await cp(example, baseRepo, { recursive: true })
  for (const selected of [base, paired]) {
    const evidenceDir = join(root, selected)
    const job = {
      id: 'shop', repoPath: example, baseRef: 'old', headRef: 'new', post: 'none',
      profile: { inline: profile }, evidenceDir, ...(selected === paired ? { pairs: { api: 13 } } : {}),
      criteria: [{ id: 'page', text: 'The shop serves the selected catalogue build', checks: [{
        ...check, expect: { ...check.expect, json: [{ path: check.expect.json[0].path, equals: selected }] },
      }] }],
    }
    const run = await runJob(job, {
      base: { repoPath: baseRepo }, egressImage: image, requireContainment: true,
      resolveCompanion: async (request) => {
        assert.equal(request.repository, 'acme/api')
        assert.equal(request.revision, 'main')
        return request.pullRequest === 13 ? paired : base
      },
    })
    try {
      const result = loadResult(await readFile(join(evidenceDir, 'result.json'), 'utf8'))
      console.log(JSON.stringify({ verdict: result.verdict, base: result.base, criteria: result.criteria, companions: result.companions }))
      assert.equal(result.verdict, 'passed')
      assert.equal(result.egress.containment, 'contained')
      assert.equal(result.base.status, 'executed')
      assert.equal(result.criteria[0].outcome, 'proven')
      assert.equal(result.criteria[0].base.outcome, selected === paired ? 'failed' : 'proven')
      assert.deepEqual(result.companions.map((pin) => [pin.side, pin.revision]), [['base', base], ['head', selected]])
      assert.equal(result.companions[0].digest === result.companions[1].digest, selected === base)
    } finally {
      if (run.isolation) await stopApp(profile, { isolation: run.isolation })
    }
  }
} finally {
  const cleanup = (args) => {
    try { docker(...args) } catch (error) { console.error(error.message); process.exitCode = 1 }
  }
  if (registry) cleanup(['rm', '-f', registry])
  for (const tag of tags) cleanup(['image', 'rm', tag])
  await rm(root, { recursive: true, force: true })
}
