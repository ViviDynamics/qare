import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { FakeAgentRunner, jobFromPlan, judgeExecuted, parseJob, parsePlan, planRun, runJob } from '../src/index.js'
import { checkPrTemplate } from '../src/pr-template.js'

const TEMPLATE = '## Summary\n<!-- Replace this comment with a heading and one bullet per result.\n\n## Acceptance criteria\n-->\n## Verification\n'
const FILE = '.github/pull_request_template.md'
const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

async function checkout(body?: string) {
  const root = await mkdtemp(join(tmpdir(), 'qare-template-'))
  roots.push(root)
  if (body !== undefined) {
    await mkdir(join(root, '.github'))
    await writeFile(join(root, FILE), body)
  }
  return root
}

test('a template must leave a blank PR empty and collect the sample from exactly one placeholder', async () => {
  for (const heading of ['## Acceptance criteria', '## Done when']) {
    const body = TEMPLATE.replace('## Acceptance criteria', heading).replaceAll('\n', '\r\n')
    expect(await checkPrTemplate(await checkout(body))).toMatchObject({ source: FILE, status: 'passed', blank: 0, filled: 1, heading })
  }
  for (const text of [
    '', TEMPLATE + TEMPLATE, '## Acceptance criteria\n- copied sample\n' + TEMPLATE, '## Done when\n' + TEMPLATE,
    '~~~\n' + TEMPLATE + '\n~~~', TEMPLATE.replace('-->', ''), TEMPLATE.replace('## Acceptance criteria', '## Tests'),
  ]) expect((await checkPrTemplate(await checkout(text))).status).toBe('failed')
})

test('missing, oversized and linked templates are unavailable, with no template contents in the result', async () => {
  const other = await checkout(TEMPLATE + 'secret value')
  const root = await checkout()
  expect((await checkPrTemplate(root)).status).toBe('unverified')
  await symlink(join(other, '.github'), join(root, '.github'))
  expect((await checkPrTemplate(root)).status).toBe('unverified')
  const link = await checkout()
  await mkdir(join(link, '.github'))
  await symlink(join(other, FILE), join(link, FILE))
  expect((await checkPrTemplate(link)).status).toBe('unverified')
  expect((await checkPrTemplate(await checkout(TEMPLATE + 'a'.repeat(65536)))).status).toBe('unverified')
  expect(JSON.stringify(await checkPrTemplate(other))).not.toContain('secret value')
})

const criterion = { id: 'template', text: 'The PR template collects a filled list and ignores a blank one.' }
const check = { kind: 'pr-template', name: 'PR template' }
const reply = (value: unknown) => ({ status: 'completed' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify(value) })

test('the planner can request a local check on both revisions, without a browser or a command', async () => {
  const planner = new FakeAgentRunner([reply({ schemaVersion: '1', criteria: [{ ...criterion, checks: [check] }] })])
  const plan = await planRun(planner, { criteria: [criterion], diff: 'd', noBrowser: { flavour: 'core' } })
  expect(planner.requests[0]?.prompt).toContain('"kind":"pr-template"')
  expect(planner.requests[0]?.outputSchema).toContain('"pr-template"')
  const repoPath = await checkout(TEMPLATE)
  const base = await checkout('## Done when\n- Active example\n')
  const { job } = jobFromPlan(plan, {
    repoPath, baseRef: 'base', headRef: 'head', id: 'templates', evidenceDir: join(repoPath, 'proof'),
    profile: { inline: {
      app: {
        boot: { compose: 'compose.qa.yaml', service: 'web' }, health: { http: ['http:', '//localhost:3000/up'].join(''), timeout: '120s' },
        seed: { command: 'true' }, login: { fixture: 'fixtures/users.yml', role: 'admin' },
      },
      stubs: [], visual: { widths: [], themes: [] }, suites: [], base: { criteria: 'all' },
    } },
  })
  expect(job.criteria[0]?.checks).toEqual([{ kind: 'pr-template' }])
  const { result } = await runJob(job, {
    runCompose: async () => ({ code: 0, stdout: '', stderr: '' }), probe: async () => ({ ok: true }), base: { repoPath: base },
  })
  expect(result.criteria[0]).toMatchObject({ outcome: 'proven', base: { outcome: 'failed' } })
  const verifier = new FakeAgentRunner([reply({ findings: [] })])
  const judged = await judgeExecuted(result, { texts: { template: criterion.text }, diff: 'd', verifier })
  expect(judged.result.criteria[0]?.outcome).toBe('proven')
  expect(verifier.requests[0]?.prompt).toContain('pr-template.json')
  const evidence = async (path?: string) => JSON.parse(await readFile(join(job.evidenceDir, path!), 'utf8'))
  expect(await evidence(result.criteria[0]?.evidence?.[0])).toMatchObject({ blank: 0, filled: 1 })
  expect(await evidence(result.criteria[0]?.base?.evidence?.[0])).toMatchObject({ blank: 1, status: 'failed' })
})

test('neither a plan nor a job can direct a template check to an arbitrary path', () => {
  const path = '../other'
  expect(() => parsePlan({ schemaVersion: '1', criteria: [{ ...criterion, checks: [{ ...check, path }] }] })).toThrow(/path/)
  expect(() => parseJob({
    id: 'j', repoPath: '.', baseRef: 'base', headRef: 'head', evidenceDir: 'e', profile: { path: '.qa' }, post: 'none',
    criteria: [{ ...criterion, checks: [{ kind: 'pr-template', path }] }],
  })).toThrow(/path/)
})
