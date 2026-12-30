import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { parse } from 'yaml'
import { RESULT_SCHEMA_VERSION, loadPlan, loadResult, validateProfileConfig } from '@qare/core'
import { exitCodeFor, main } from '../src/index.js'
import type { Writer } from '../src/index.js'
import { loadResult as loadOrchestratorResult, reactToResult } from '../../../examples/orchestrator.mjs'

const HEALTH_URL = ['http:', '//localhost:3000/up'].join('')

const HEALTHY_BOOT = {
  runCompose: async () => ({ code: 0, stdout: 'up out', stderr: 'up err' }),
  probe: async () => ({ ok: true }),
  pollIntervalMs: 1,
}

const NO_OUT: Writer = { write: () => {} }

function capture(): { lines: string[]; writer: Writer } {
  const lines: string[] = []
  return { lines, writer: { write: (chunk) => lines.push(chunk) } }
}

async function writeJobFile(check: string): Promise<{ jobPath: string; evidenceDir: string }> {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-cli-'))
  const evidenceDir = join(repoPath, 'evidence')
  const jobPath = join(repoPath, 'job.yml')
  const jobText =
    [
      'id: job-cli',
      `repoPath: ${repoPath}`,
      'baseRef: main',
      'headRef: HEAD~1',
      'profile:',
      '  inline:',
      '    app:',
      '      boot: { compose: compose.qa.yaml, service: admin }',
      `      health: { http: "${HEALTH_URL}", timeout: 120s }`,
      '      seed: { command: "true" }',
      '      login: { fixture: fixtures/users.yml, role: admin }',
      '    stubs: []',
      '    visual: { widths: [1440], themes: [light] }',
      '    suites: []',
      'criteria:',
      '  - id: criterion-1',
      '    text: does the thing',
      '    checks:',
      `      - { kind: command, run: "${check}" }`,
      `evidenceDir: ${evidenceDir}`,
      'post: none',
    ].join('\n') + '\n'
  await writeFile(jobPath, jobText, 'utf8')
  return { jobPath, evidenceDir }
}

test('exit codes are total over the five verdicts, with waived distinct from errors', () => {
  expect(exitCodeFor('passed')).toBe(0)
  expect(exitCodeFor('failed')).toBe(1)
  expect(exitCodeFor('blocked')).toBe(2)
  expect(exitCodeFor('refused')).toBe(3)
  expect(exitCodeFor('waived')).toBe(5)
})

test('a real qare run writes a result.json the orchestrator example reacts to as passed', async () => {
  const { jobPath, evidenceDir } = await writeJobFile('echo ok')
  const { lines, writer } = capture()
  const code = await main(['run', '--job', jobPath], writer, NO_OUT, HEALTHY_BOOT)
  expect(code).toBe(0)
  expect(lines.join('')).toContain('verdict passed; evidence')

  const text = await readFile(join(evidenceDir, 'result.json'), 'utf8')
  const result = JSON.parse(text)
  expect(result.schemaVersion).toBe(RESULT_SCHEMA_VERSION)
  expect(result.verdict).toBe('passed')
  expect(result.job).toEqual({ id: 'job-cli' })
  expect(result.criteria[0].outcome).toBe('proven')
  // qare run asks for both sides (#147), so the head's evidence sits under
  // head/. This job's directory is no repository, so no base was checked out.
  expect(result.criteria[0].evidence).toContain('head/checks/criterion-1/0/stdout.txt')
  expect(result.base.status).toBe('not-executed')

  const reaction = capture()
  const reactionCode = reactToResult(loadOrchestratorResult(text), { out: reaction.writer })
  expect(reactionCode).toBe(0)
  expect(reaction.lines.join('')).toContain('QARE_PASS:')
  expect(reaction.lines.join('')).toContain('evidence: head/checks/criterion-1/0/stdout.txt')
})

test('the documented target examples in CI run the CLI against an orchestrator pool and a preview per pull request (#609)', async () => {
  const root = new URL('../../../', import.meta.url)
  const read = (path: string) => readFile(new URL(path, root), 'utf8')
  const spec = await read('docs/SPEC.md')
  const file = 'examples/test/target-sets.test.mjs'
  expect(spec).toContain(`node --test ${file}`)

  // Check the link from the CI job to this example, then run the documented
  // command directly. Never execute a shell command taken from Markdown.
  const ci = parse(await read('.github/workflows/ci.yml'))
  const steps = ci.jobs.verify.steps.map((step: { run?: string }) => step.run)
  const build = steps.indexOf('pnpm build')
  const suite = steps.indexOf('pnpm test')
  expect(build).toBeGreaterThanOrEqual(0)
  expect(suite).toBeGreaterThan(build)
  const script = JSON.parse(await read('package.json')).scripts.test
  expect(script).toMatch(/(?:^|&&\s+)node --test .*"examples\/test\/\*\.test\.mjs"/)
  console.info(`.github/workflows/ci.yml verify\n${steps[build]}\n${steps[suite]}\npackage.json scripts.test\n${script}`)
  const output = execFileSync(process.execPath, ['--test', file], { cwd: root, encoding: 'utf8', timeout: 15_000 })
  console.info(`node --test ${file}\n${output}`)

  for (const [example, name, host] of [
    ['pool', 'blue', 'blue.example.test'],
    ['preview', 'pr-42', 'qa-pr-42.example.test'],
  ] as const) {
    const config = await read(`examples/target-sets/${example}/.qa/config.yml`)
    const block = '```yaml\n' + config.trimEnd() + '\n```'
    expect(spec).toContain(block)
    const explanation = spec.split(block)[0]!.trimEnd().split('\n\n').at(-1)!
    console.info('docs/SPEC.md', explanation, '\n' + block)
    expect(explanation).toMatch(example === 'pool' ? /orchestrator.*pool/is : /preview.*pull request/is)
    expect(explanation).toContain(`--target-name ${name}`)
    expect(explanation).toContain(host)
    for (const path of ['/up', '/site'])
      expect(output).toContain(`${name} GET ${path} at ${host} returned 200`)
  }
}, 20_000)

test('deployment examples in the profile guide and schemas load strictly with both marker sources (#608)', async () => {
  const root = new URL('../../../docs/', import.meta.url)
  const read = (name: string) => readFile(new URL(name, root), 'utf8')
  const guide = (await read('SPEC.md')).split('### Checking the deployment')[1]
  const profile = validateProfileConfig(parse(guide?.split('```yaml\n')[1]?.split('```')[0] ?? ''))
  expect(profile.target?.revision).toEqual({ path: '/version', field: 'commit' })
  expect(profile.target?.dataset).toEqual({ path: '/version', header: 'X-Seed' })
  const schema = (await read('schemas.md')).split('### Deployment markers')[1]?.split('### ')[0]
  const target = JSON.parse(schema?.split('```json\n')[1]?.split('```')[0] ?? '{}')
  const load = (record: unknown) => loadResult(JSON.stringify({ schemaVersion: '1', verdict: 'passed', criteria: [], target: record }))
  expect(load(target).target).toEqual(target)
  for (const key of ['revision', 'expectedRevision', 'dataset', 'expectedDataset', 'revisionChecked']) {
    expect(schema).toContain('`' + key + '`')
    expect(target).toHaveProperty(key)
    expect(() => load({ ...target, [key]: 42 })).toThrow(/target\./)
  }
  console.info('docs/SPEC.md', profile.target, 'docs/schemas.md', target)
})

test('the companion example covers the default and paired shop, its build evidence and the CI boot (#610)', async () => {
  const root = new URL('../../../', import.meta.url)
  const read = (name: string) => readFile(new URL(name, root), 'utf8')
  const dir = 'examples/companion-app'
  const profile = validateProfileConfig(parse(await read(dir + '/.qa/config.yml')))
  const services = parse(await read(dir + '/compose.yaml')).services
  const example = await read(dir + '/README.md')
  expect(profile.companions).toEqual([{ service: 'api', repository: 'acme/api', revision: 'main', image: 'ghcr.io/acme/api:{revision}' }])
  expect(services.web.depends_on).toContain('api')
  expect(services.api.build).toBe('./api')
  expect(example).toContain('shop_check evidence-default')
  expect(example).toContain('shop_check evidence-paired --pairs api=13')
  expect(loadPlan(await read(dir + '/plan.json')).criteria[0]?.checks?.[0]).toMatchObject({ kind: 'http', path: '/build.json' })
  const workflow = parse(await read('.github/workflows/ci.yml'))
  expect(workflow.jobs['compose-boot'].steps.some((step: { run?: string }) => step.run?.includes('node scripts/companion-boot.mjs qare-core:ci'))).toBe(true)
  const schema = (await read('docs/schemas.md')).split('### Companion builds')[1]?.split('### ')[0]
  const companions = JSON.parse(schema?.split('```json\n')[1]?.split('```')[0] ?? '[]')
  const result = loadResult(JSON.stringify({ schemaVersion: '1', verdict: 'passed', criteria: [], companions }))
  expect(result.companions?.[0]).toMatchObject({ service: 'api', pullRequest: 13, side: 'head' })
  console.info(profile.companions, result.companions)
})
