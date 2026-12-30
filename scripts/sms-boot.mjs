// Exercise the real browser and both Compose services with a fresh code each time.
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { verifySignIn } from './sms-evidence.mjs'
import { jobFromPlan, loadPlan, loadProfile, loadResult, runJob, stopApp } from '../packages/core/dist/index.js'

const [image, keep] = process.argv.slice(2)
assert.ok(image, 'supply the QARE core image for stack containment')
const example = resolve('examples/sms-app')
const plan = loadPlan(await readFile(join(example, 'plan.json'), 'utf8'))
const profile = await loadProfile(join(example, '.qa'))
// Traces are siblings of the evidence and must stay outside the upload tree.
const scratch = await mkdtemp(join(tmpdir(), 'sms-proof-'))
const evidenceDir = join(scratch, 'evidence')
const { job } = jobFromPlan(plan, {
  id: 'sms', repoPath: process.cwd(), headRef: 'head', baseRef: 'base', profile: { inline: profile }, evidenceDir,
})
let run
try {
  run = await runJob(job, { egressImage: image, requireContainment: true })
  const result = loadResult(await readFile(join(evidenceDir, 'result.json'), 'utf8'))
  console.log(JSON.stringify({ verdict: result.verdict, criteria: result.criteria, containment: result.egress?.containment }))
  assert.equal(result.egress?.containment, 'contained')
  assert.equal(result.verdict, 'passed')
  assert.equal(result.criteria[0].outcome, 'proven')
  const number = await verifySignIn(evidenceDir, profile.sms.range)
  console.log('Both browser visits used the same reserved number', number)
  console.log('SMS sign-in reached the dashboard. The code was swept, the capture withheld and the text deleted.')
} finally {
  try {
    if (run?.isolation) await stopApp(profile, { isolation: run.isolation })
    if (run && keep) await cp(evidenceDir, join(resolve(keep), basename(scratch)), { recursive: true })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
