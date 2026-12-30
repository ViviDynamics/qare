// A read-only checkout can exercise the browser path without a Docker daemon.
// Start both apps and a shared catcher on loopback. CI separately boots Compose.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../examples/sms-app/app.mjs'
import { createCatcher } from '../examples/sms-app/catcher.mjs'
import { verifySignIn } from './sms-evidence.mjs'
import { smsServer } from '../examples/sms-app/server.mjs'
import '../.qa/checks/source.mjs'

const { jobFromPlan, loadPlan, loadProfile, mintIsolation, runJob } = await import('../packages/core/src/index.ts')
const profile = await loadProfile('examples/sms-app/.qa')
const plan = loadPlan(await readFile('examples/sms-app/plan.json', 'utf8'))
const { first, last } = profile.sms.range
const servers = []
async function listen(service) {
  const server = smsServer(service).listen(0, '127.0.0.1')
  servers.push(server)
  await once(server, 'listening')
  return server.address().port
}

const root = await mkdtemp(join(tmpdir(), 'sms-browser-'))
const reads = []
const codes = []
const both = Promise.withResolvers()
async function signIn(id, origin) {
  // Hold each listing until both leases have a delivery, so cleanup by the
  // faster run cannot make a test for the wrong owner pass by accident.
  const app = createApp(async (input, options) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/Messages.json')) {
      const code = options.body.get('Body')?.match(/\b\d{6}\b/)?.[0]
      assert.ok(code, 'The example must send a six-digit code')
      codes.push(code)
    }
    const local = origin + url.pathname + url.search
    if (url.pathname !== '/messages') return fetch(local, options)
    reads.push(url.searchParams)
    if (reads.length === 2) both.resolve()
    await both.promise
    const other = reads.find(row => row.get('runId') !== url.searchParams.get('runId'))
    assert.ok(other, 'Both runs must hold a lease before either listing completes')
    const wrong = new URL(local)
    wrong.searchParams.set('runId', other.get('runId'))
    const response = await fetch(wrong)
    await response.body.cancel()
    assert.equal(response.status, 404)
    return fetch(local, options)
  })
  const port = await listen({ app })
  const evidenceDir = join(root, id, 'evidence')
  const { job } = jobFromPlan(plan, {
    id, repoPath: process.cwd(), headRef: 'head', baseRef: 'base', profile: { inline: profile }, evidenceDir,
  })
  const isolation = { ...mintIsolation(), port }
  const { result } = await runJob(job, {
    isolation, egressImage: '',
    // The servers are already listening. Keep the real health probe, message source and browser.
    runCompose: async () => ({ code: 0, stdout: '', stderr: '' }),
  })
  assert.equal(result.verdict, 'passed', JSON.stringify(result.criteria))
  const number = await verifySignIn(evidenceDir, profile.sms.range)
  assert.ok(reads.some(row => row.get('runId') === isolation.runId && row.get('number') === number))
  console.log(id, '{{run.sms_number}}', number, 'reached the dashboard and deleted one message')
  return number
}

try {
  const port = await listen({ catcher: createCatcher() })
  const origin = 'http://127.0.0.1:' + port
  const outcomes = await Promise.allSettled(['one', 'two'].map(id => signIn(id, origin).finally(() => both.resolve())))
  for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason
  assert.equal(new Set(outcomes.map(o => o.value)).size, 2)
  assert.equal(reads.length, 2)
  assert.equal(codes.length, 2)
  // Compare both actual codes with every saved file from both jobs. Exclude
  // longer numbers such as timestamps. Never echo the matched text on failure.
  const digits = new RegExp('(?<![0-9])(' + codes.join('|') + ')(?![0-9])')
  let inspected = 0
  for (const id of ['one', 'two']) {
    const dir = join(root, id, 'evidence')
    for (const file of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue
      const data = await readFile(join(file.parentPath, file.name), 'latin1')
      assert.ok(!digits.test(data), 'A delivered code survived in the evidence')
      inspected++
    }
  }
  console.log('Checked both delivered codes against', inspected, 'evidence files. Neither remained.')
  console.log('Two concurrent runJob sign-ins in Chromium used distinct numbers in', first, 'to', last, 'and both cross-run reads returned 404.')
} finally {
  for (const server of servers) server.close()
  await rm(root, { recursive: true, force: true })
}
