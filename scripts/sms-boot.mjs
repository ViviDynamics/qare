// Exercise the real browser and both Compose services with a fresh code each time.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { jobFromPlan, loadPlan, loadProfile, loadResult, runJob, stopApp } from '../packages/core/dist/index.js'

const [image, keep] = process.argv.slice(2)
assert.ok(image, 'supply the QARE core image for stack containment')
const example = resolve('examples/sms-app')
const plan = loadPlan(await readFile(join(example, 'plan.json'), 'utf8'))
const profile = await loadProfile(join(example, '.qa'))
const evidenceDir = await mkdtemp(join(keep ? resolve(keep) : tmpdir(), 'sms-proof-'))
const { job } = jobFromPlan(plan, {
  id: 'sms', repoPath: process.cwd(), headRef: 'head', baseRef: 'base', profile: { inline: profile }, evidenceDir,
})
const run = await runJob(job, { egressImage: image, requireContainment: true })
try {
  const result = loadResult(await readFile(join(evidenceDir, 'result.json'), 'utf8'))
  console.log(JSON.stringify({ verdict: result.verdict, criteria: result.criteria, containment: result.egress?.containment }))
  assert.equal(result.egress?.containment, 'contained')
  assert.equal(result.verdict, 'passed')
  assert.equal(result.criteria[0].outcome, 'proven')
  const checks = join(evidenceDir, 'checks/sms-signin')
  const receipt = JSON.parse(await readFile(join(checks, '1/sms.json'), 'utf8'))
  assert.equal(receipt.bodyMatched, true)
  assert.equal(receipt.codePresent, true)
  const log = await readFile(join(checks, '2/actions.log'), 'utf8')
  assert.match(log, /Welcome to your dashboard/)
  assert.match(log, /final\.png withheld/)
  assert.doesNotMatch(log, /\b\d{6}\b/)
  assert.ok(!(await readdir(join(checks, '2'))).some(file => file.endsWith('.png')))
  const cleanup = JSON.parse(await readFile(join(evidenceDir, 'sms-cleanup.json'), 'utf8'))
  assert.equal(cleanup.deleted, 1)
  console.log('SMS sign-in reached the dashboard. The code was swept, the capture withheld and the text deleted.')
} finally {
  if (run.isolation) await stopApp(profile, { isolation: run.isolation })
  if (!keep) await rm(evidenceDir, { recursive: true, force: true })
}
