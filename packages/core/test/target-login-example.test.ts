import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'
import { jobFromPlan, loadPlan, loadProfile } from '../src/index.js'

const example = new URL('../../../examples/target-login/', import.meta.url)
const config = () => loadProfile(new URL('.qa', example).pathname)

test('a deployed sign-in example names the browser form, second factor and authenticated API by role', async () => {
  const profile = await config()
  expect(profile.app).toBeUndefined()
  expect(profile.target?.login).toMatchObject({
    role: 'editor', identifier: 'qa-editor', password: { ref: 'QARE_FIXTURE_PASSWORD' },
    totp: { ref: 'QARE_FIXTURE_FACTOR' }, apiToken: { ref: 'QARE_FIXTURE_TOKEN' },
  })
  const plan = loadPlan(await readFile(new URL('plan.json', example), 'utf8'))
  const { job } = jobFromPlan(plan, { id: 'demo', headRef: 'new', baseRef: 'old', repoPath: '.', evidenceDir: 'out', profile: { inline: profile } })
  expect(job.criteria[0]?.checks?.[0]).toMatchObject({
    kind: 'flow', actions: [
      { action: 'open' }, { action: 'type', value: 'qa-editor' }, { action: 'password' },
      { action: 'click' }, { action: 'totp' }, { action: 'click' }, { action: 'assertText', text: 'Your saved draft' },
    ],
  })
  expect(job.criteria[1]?.checks?.[0]).toMatchObject({ kind: 'http', credential: 'login', expect: { status: 200 } })
})

test('the hosted browser trial checks the UI, token and evidence on the example target', async () => {
  const ci = await readFile(new URL('../../.github/workflows/ci.yml', example), 'utf8')
  expect(ci).toContain('node scripts/target-login.mjs evidence-target-login')
  const trial = await readFile(new URL('../../scripts/target-login.mjs', example), 'utf8')
  expect(trial).toContain('await runJob(')
  expect(trial).toContain('Your saved draft')
  expect(trial).toContain('checkEvidence')
})
