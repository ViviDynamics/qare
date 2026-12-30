import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'
import { parse } from 'yaml'
import { jobFromPlan, loadPlan, loadProfile } from '../src/index.js'
import { createApp } from '../../../examples/sms-app/app.mjs'
import { createCatcher } from '../../../examples/sms-app/catcher.mjs'

const example = '../../../examples/sms-app/'
const base = ['http:', '//sms.qa.test:9200'].join('')
const number = '+12025550109'

test('the example sends one code to its stack provider, rejects a different code and redeems only once', async () => {
  const handle = createCatcher()
  const calls: string[] = []
  const app = createApp((url, init) => {
    calls.push(String(url))
    return handle(url, init)
  })
  const send = (path: string, fields: Record<string, string>) => app(path, 'POST', new URLSearchParams(fields).toString())
  const lease = await app('/sms/leases', 'POST', JSON.stringify({ runId: 'one', first: number, last: number, candidate: number }))
  expect(lease.status).toBe(201)
  expect((await send('/send', { number })).status).toBe(200)
  expect(calls).toEqual([base + '/leases', base + '/2010-04-01/Accounts/ACtest/Messages.json'])
  const query = new URLSearchParams({ runId: 'one', number, after: new Date(0).toISOString() })
  const list = await app('/sms/messages?' + query, 'GET')
  const { messages } = await list.json()
  expect(messages).toHaveLength(1)
  expect(messages[0].to).toBe(number)
  const code = messages[0].body.match(/\b\d{6}\b/)[0]
  const submit = (code: string) => send('/verify', { number, code })
  expect((await submit('wrong')).status).toBe(403)
  expect(await (await submit(code)).text()).toContain('Welcome to your dashboard')
  expect((await submit(code)).status).toBe(403)
  expect((await send('/verify', {})).status).toBe(403)
})

test('the example plan sends and enters the code in browser flows with a local check between them', async () => {
  const profile = await loadProfile(new URL(example + '.qa', import.meta.url).pathname)
  const plan = loadPlan(await readFile(new URL(example + 'plan.json', import.meta.url), 'utf8'))
  const { job } = jobFromPlan(plan, { id: 'demo', headRef: 'new', baseRef: 'old', repoPath: '.', evidenceDir: 'out', profile: { inline: profile } })
  expect(profile.sms?.source.kind).toBe('catcher')
  expect(profile.stubs).toMatchObject([{ hosts: ['sms.qa.test'] }])
  expect(job.criteria[0]?.checks?.map(check => check.kind)).toEqual(['flow', 'sms', 'flow'])
  expect(JSON.stringify(job.criteria[0]?.checks)).toContain('{{sms.signin.code}}')
  expect(JSON.stringify(job.criteria[0]?.checks)).toContain('{{run.sms_number}}')
  const ci = await readFile(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const steps = parse(ci).jobs['compose-boot'].steps
  const commands = steps.flatMap((s: { run?: string }) => s.run?.split('\n') ?? [])
  expect(commands).toContain('node scripts/sms-browser.mjs')
  expect(commands).toContain('node scripts/sms-boot.mjs qare-core:ci evidence-sms-app')
  const upload = steps.find((s: { with?: { name?: string } }) => s.with?.name === 'compose-boot-evidence')
  const paths = upload.with.path.trim().split(/\s+/)
  expect(paths.filter((path: string) => path.startsWith('evidence-sms-app'))).toEqual(['evidence-sms-app/sms-proof-*/**'])
})
