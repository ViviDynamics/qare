// Exercise a running website, with no stack boot or seed step in QARE.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { editorApp } from '../examples/target-login/app.mjs'
import { jobFromPlan, loadPlan, loadProfile, runJob, totpCode } from '../packages/core/dist/index.js'

const example = resolve('examples/target-login')
const evidenceDir = resolve(process.argv[2] ?? 'evidence-target-login')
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

async function checkEvidence() {
  const files = await readdir(evidenceDir, { recursive: true, withFileTypes: true })
  for (const entry of files.filter(f => f.isFile())) {
    const bytes = await readFile(join(entry.parentPath, entry.name))
    for (const value of [password, secret, token, confirmed]) {
      assert.ok(!bytes.includes(value), `login data in ${entry.name}`)
    }
    assert.doesNotMatch(entry.name, /\.(zip|webm|png)$/)
  }
  const read = path => readFile(join(evidenceDir, 'checks', path), 'utf8')
  assert.match(await read('editor/0/actions.log'), /Your saved draft/)
  const http = JSON.parse(await read('api/0/http.json'))
  assert.equal(http.response.status, 200)
  assert.match(http.request.adds, /editor/)
}

await mkdir(evidenceDir)
app.listen(0, '127.0.0.1')
try {
  await once(app, 'listening')
  const profile = await loadProfile(join(example, '.qa'))
  const bind = address => address.replace(':8137', ':' + app.address().port)
  profile.target.url = bind(profile.target.url)
  profile.target.health.http = bind(profile.target.health.http)
  const url = profile.target.url
  assert.equal((await fetch(url + '/api/draft')).status, 401)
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
  await checkEvidence()
  console.log('The signed-in editor saw the saved draft. The authenticated API returned 200. Evidence checked.')
} finally {
  app.close()
  app.closeAllConnections()
}
