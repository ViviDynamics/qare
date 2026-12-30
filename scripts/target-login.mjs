// Exercise a running website, with no stack boot or seed step in QARE.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { editorApp } from '../examples/target-login/app.mjs'

// In the profile's script command the checkout is read-only and has no build.
// Use the web image's browser with this checkout's source. The hosted job also
// exercises the compiled package and retains the full evidence directory.
const output = process.argv[2]
if (!output) await import('../.qa/checks/source.mjs')
const { parse } = output
  ? createRequire(new URL('../packages/core/package.json', import.meta.url))('yaml')
  : await import('yaml')
const { jobFromPlan, loadPlan, loadProfile, runJob, totpCode, validateProfileConfig } = output
  ? await import('../packages/core/dist/index.js')
  : await import('../packages/core/src/index.ts')
const example = resolve('examples/target-login')
const password = randomBytes(18).toString('hex')
const secret = Array.from(randomBytes(32), b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[b % 32]).join('')
const token = randomBytes(18).toString('hex')
const factor = { digits: 6, period: 30, algorithm: 'SHA1' }
let confirmed
const app = editorApp({
  password, token,
  acceptCode(code) {
    const now = Date.now()
    // Allow a form submitted just as the time window turns over.
    if (![now, now - 30_000].some(at => totpCode(secret, factor, at) === code)) return false
    confirmed = code
    return true
  },
})

async function documentedExample(file, heading) {
  const guide = await readFile(file, 'utf8')
  const section = guide.split(`\n### ${heading}\n`)[1]?.split(/\n#{1,3} /, 1)[0]
  const yaml = section?.match(/^```yaml\n([\s\S]*?)^```$/m)?.[1]
  assert.ok(yaml, `Missing YAML example in ${file} under ${heading}`)
  return parse(yaml)
}

async function checkExamples(profile) {
  const spec = await documentedExample('docs/SPEC.md', 'Signing in to a deployed target')
  const login = validateProfileConfig(spec).target?.login
  assert.deepEqual(login, profile.target.login, 'SPEC login differs from the editor profile')
  const caller = await documentedExample('docs/pipeline.md', 'Signing in on a target')
  assert.equal(caller.with['target-fixtures'], '${{ vars.QARE_TARGET_FIXTURES }}')
  const workflow = parse(await readFile('.github/workflows/ci.yml', 'utf8'))
  const command = 'node scripts/target-login.mjs evidence-target-login'
  const steps = workflow.jobs['compose-boot'].steps
  assert.ok(steps.some(step => step.run?.split('\n').includes(command)), 'Compose CI must run the editor trial')
  console.log('docs/SPEC.md target.login', JSON.stringify(login))
  console.log('docs/pipeline.md target-fixtures', caller.with['target-fixtures'])
  console.log('.github/workflows/ci.yml compose-boot configured command', command)
}

async function checkEvidence(signedOut) {
  const files = await readdir(evidenceDir, { recursive: true, withFileTypes: true })
  const recorded = files.filter(f => f.isFile())
  let loginValuesFound = 0
  const screenshotsOrRecordings = recorded.filter(f => /\.(zip|webm|png)$/.test(f.name)).length
  for (const entry of recorded) {
    const bytes = await readFile(join(entry.parentPath, entry.name))
    for (const value of [password, secret, token, confirmed]) {
      if (bytes.includes(value)) loginValuesFound++
    }
  }
  assert.equal(loginValuesFound, 0, 'login data in the evidence directory')
  assert.equal(screenshotsOrRecordings, 0, 'unexpected visual evidence after the second factor')
  const read = path => readFile(join(evidenceDir, 'checks', path), 'utf8')
  const actions = await read('editor/0/actions.log')
  assert.match(actions, /password .*typed into testId=password/)
  assert.match(actions, /totp code .*typed into role=textbox name=Verification code/)
  assert.match(actions, /Your saved draft/)
  assert.match(actions, /final\.png withheld/)
  const snapshot = JSON.parse(await read('editor/0/assert-6.json'))
  assert.equal(snapshot.assertedText, 'Your saved draft')
  assert.ok(snapshot.snapshot.children.some(node => node.role === 'heading' && node.name === snapshot.assertedText))
  const http = JSON.parse(await read('api/0/http.json'))
  assert.equal(http.response.status, 200)
  assert.match(http.request.adds, /editor/)
  assert.equal(http.request.headers.authorization, '[redacted]')
  console.log('checks/editor/0/actions.log\n' + actions.trim())
  console.log('checks/editor/0/assert-6.json', JSON.stringify(snapshot.snapshot.children))
  console.log('checks/api/0/http.json', JSON.stringify({ signedOut, request: http.request, signedIn: http.response.status }))
  console.log('Evidence sweep', JSON.stringify({ files: recorded.length, loginValuesFound, screenshotsOrRecordings }))
}

const evidenceDir = output ? resolve(output) : await mkdtemp(join(tmpdir(), 'qare-editor-'))
try {
  if (output) await mkdir(evidenceDir)
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  const profile = await loadProfile(join(example, '.qa'))
  await checkExamples(profile)
  const bind = address => address.replace(':8137', ':' + app.address().port)
  profile.target.url = bind(profile.target.url)
  profile.target.health.http = bind(profile.target.health.http)
  const url = profile.target.url
  const signedOut = (await fetch(url + '/api/draft')).status
  assert.equal(signedOut, 401)
  assert.equal((await fetch(url + '/login', { method: 'POST', body: 'name=qa-editor&password=wrong' })).status, 401)
  assert.equal((await fetch(url + '/confirm', { method: 'POST', body: 'code=123456' })).status, 401)
  const plan = loadPlan(await readFile(join(example, 'plan.json'), 'utf8'))
  const { job } = jobFromPlan(plan, {
    id: 'target-login', repoPath: process.cwd(), headRef: 'new', baseRef: 'old', profile: { inline: profile }, evidenceDir,
  })
  process.env.QARE_TARGET_FIXTURES = JSON.stringify({
    QARE_FIXTURE_PASSWORD: password, QARE_FIXTURE_FACTOR: secret, QARE_FIXTURE_TOKEN: token,
  })
  const { result } = await runJob(job)
  for (const c of result.criteria) assert.equal(c.outcome, 'proven', `${c.id} ${c.outcome} ${c.reason}`)
  assert.equal(result.criteria.length, 2)
  assert.ok(confirmed, 'the editor never supplied a valid second factor')
  await checkEvidence(signedOut)
  console.log('The signed-in editor saw the saved draft. The authenticated API returned 200. Evidence checked.')
} finally {
  app.close()
  app.closeAllConnections()
  if (!output) await rm(evidenceDir, { recursive: true, force: true })
}
