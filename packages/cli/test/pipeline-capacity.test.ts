import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { parse } from 'yaml'
import { evaluate } from '../../core/test/actions-expression.js'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'packages/cli/dist/index.js')
const repo = 'Example-Org/web'
const image = 'ghcr.io/vividynamics/qare-core@sha256:' + '4'.repeat(64)
const caller = '.github/workflows/qare.yml'
const lock = '.github/qare-policy.lock'
interface Step {
  id: string
  name: string
  if?: string
  env: Record<string, string>
  run: string
  with: { name: string; path: string }
}
const jobs: Record<string, { steps: Step[]; outputs: Record<string, string> }> =
  parse(readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8')).jobs
const step = (job: string, name: string) => jobs[job]!.steps.find(s => s.name === name)!
const capacity = (job: string) => jobs[job]!.steps.find(s => s.id === 'capacity')!
const inputs = { 'max-output-tokens': '', 'plan-batch-size': '4', 'plan-concurrency': '', 'verify-batch-size': '' }
let cwd: string
let env: Record<string, string>
let base: string
let head: string
let pin: string

function git(...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}
function commit() {
  git('add', '.github')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture')
  return git('rev-parse', 'HEAD')
}
function proposal(body: string) {
  writeFileSync(join(cwd, caller), body)
  writeFileSync(join(cwd, lock), 'untrusted substitute\n')
  head = commit()
  git('checkout', '-q', base)
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qare-capacity-'))
  git('init', '-q')
  mkdirSync(join(cwd, '.github/workflows'), { recursive: true })
  const { projection, lock: reviewed } = JSON.parse(execFileSync(process.execPath, [
    cli, 'config', 'export', '--repository', repo, '--org-config', join(root, 'examples/organizations.yaml'),
  ], { encoding: 'utf8' }))
  pin = reviewed
  writeFileSync(join(cwd, lock), pin + '\n')
  writeFileSync(join(cwd, 'projection'), projection)
  expect(pin.split(' ')[1]).toBe(git('hash-object', 'projection'))
  writeFileSync(join(cwd, caller), "      qare-ref: '2026.12.1'\n")
  base = commit()
  proposal("      qare-ref: '2026.12.2'\n")
  env = {
    PATH: cwd + ':' + process.env.PATH, CLI: cli, RUNNER_TEMP: cwd,
    GITHUB_API_URL: 'offline-api', GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: '45',
    GITHUB_RUN_ID: '101', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: base, GITHUB_WORKFLOW_SHA: base,
    GITHUB_WORKFLOW_REF: repo + '/' + caller + '@refs/heads/main', GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_OUTPUT: join(cwd, 'outputs'), GITHUB_STEP_SUMMARY: join(cwd, 'summary'),
    EXPECTED: 'offline-api/repos/' + repo + '/git/blobs/' + pin.split(' ')[1],
  }
  writeFileSync(join(cwd, 'curl'), '#!/bin/bash\nset -eu\ntest "${!#}" = "$EXPECTED"\ncat projection\n', { mode: 0o700 })
  // Stand in for Docker and the artifact service only. Run the real pinned
  // workflow shell and built CLI, forwarding exactly the requested variables.
  writeFileSync(join(cwd, 'docker'), `#!/bin/bash
set -eu
[[ "$*" == *"--network none"* ]]
args=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    -v) cd "\${2%:/sealed}"; shift ;;
    -e)
      case "$2" in
        HOME=*) args+=("$2") ;;
        GITHUB_*TOKEN*|*SECRET*|*KEY*|GH_TOKEN) exit 3 ;;
        *) args+=("$2=\${!2}") ;;
      esac
      shift ;;
    qare) shift; exec env -i PATH="$PATH" "\${args[@]}" node "$CLI" "$@" ;;
  esac
  shift
done
exit 1
`, { mode: 0o700 })
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))

function render(source: string, extra: Record<string, unknown>) {
  const github = { sha: base, run_id: '101', run_attempt: '1', token: 'only-for-curl',
    event: env.GITHUB_EVENT_NAME === 'pull_request' ? { pull_request: { base: { sha: base }, head: { sha: head } } } : {} }
  return source.replace(/\$\{\{.*?\}\}/g, expr => evaluate(expr, {
    github, inputs, secrets: { GITHUB_TOKEN: 'only-for-curl' }, runner: { temp: cwd },
    steps: { image: { outputs: { digest: image } } }, ...extra,
  }))
}
function run(s: Step, extra = {}) {
  writeFileSync(env.GITHUB_OUTPUT!, '')
  const vars = Object.fromEntries(Object.entries(s.env).map(([key, value]) => [key, render(value, extra)]))
  const result = spawnSync('bash', ['-c', s.run], { cwd, env: { ...env, ...vars }, encoding: 'utf8' })
  if (result.status) throw new Error(result.stderr || 'step refused')
  return Object.fromEntries(readFileSync(env.GITHUB_OUTPUT!, 'utf8').trim().split('\n')
    .map(line => [line.split('=')[0], line.slice(line.indexOf('=') + 1)]))
}
function deliver(source: string, target: string, outputs: Record<string, string>) {
  const phase = target === 'plan' ? 'plan' : 'judge'
  const upload = step(source, 'Upload the ' + phase + ' settings')
  const download = step(target, 'Download only the ' + phase + ' settings')
  const context = { steps: { capacity: { outputs } }, needs: { [source]: { outputs } } }
  expect(evaluate(upload.if!, context)).toBe('true')
  expect(evaluate(download.if!, context)).toBe('true')
  expect(render(upload.with.name, context)).toBe(render(download.with.name, context))
  const path = render(download.with.path, context)
  mkdirSync(path)
  const file = join(path, phase + '.snapshot')
  copyFileSync(render(upload.with.path, context), file)
  return file
}

test.each(['plan', 'judge', 'main_judge'])('%s consumes just its authenticated fields, including omitted caller inputs', job => {
  const main = job === 'main_judge'
  const source = main ? 'main_collect' : 'collect'
  const phase = job === 'plan' ? 'plan' : 'judge'
  if (main) env.GITHUB_EVENT_NAME = 'schedule'
  const stored = run(capacity(source))
  expect(stored.policy).toBe('locked')
  const outputs = Object.fromEntries(Object.entries(jobs[source]!.outputs)
    .filter(([name]) => name === 'policy' || name.endsWith('-digest'))
    .map(([name, expr]) => [name, render(expr, { steps: { capacity: { outputs: stored } } })]))
  expect(Object.values(outputs).every(v => /^(locked|[a-f0-9]{64})$/.test(v))).toBe(true)
  const file = deliver(source, job, stored)
  const extra = { needs: { [source]: { outputs } } }
  const checked = run(capacity(job), extra)
  const model = step(job, main ? 'Judge the result on main' : job === 'plan' ? 'Plan the QA run' : 'Judge the result')
  const context = { steps: { capacity: { outputs: checked } } }
  const settings = Object.fromEntries(Object.entries(model.env).filter(([k]) => /^QARE_(PLAN_|VERIFY_|MAX_)/.test(k))
    .map(([k, v]) => [k, render(v, context)]))
  expect(settings).toEqual(phase === 'plan' ? {
    QARE_PLAN_BATCH_SIZE: '4', QARE_PLAN_CONCURRENCY: '2', QARE_MAX_OUTPUT_TOKENS: '8192',
  } : { QARE_VERIFY_BATCH_SIZE: '3', QARE_MAX_OUTPUT_TOKENS: '8192' })
  expect(readFileSync(env.GITHUB_STEP_SUMMARY!, 'utf8')).toContain('sha256:')
  expect(jobs[job]!.steps.indexOf(capacity(job))).toBeLessThan(jobs[job]!.steps.indexOf(model))
  writeFileSync(file, '{}')
  expect(() => run(capacity(job), extra)).toThrow()
  rmSync(file)
  expect(() => run(capacity(job), extra)).toThrow()
  expect(() => run(capacity(job), { needs: { [source]: { outputs: {} } } })).toThrow()
})
test('PR changes cannot supply overrides, change the pin or suppress a malformed trusted pin', () => {
  proposal("      plan-batch-size: '10'\n")
  expect(() => run(capacity('collect'))).toThrow()
  writeFileSync(join(cwd, lock), 'invalid\n')
  base = commit()
  env.GITHUB_EVENT_NAME = 'schedule'
  expect(() => run(capacity('main_collect'))).toThrow()
})
test('rollback uses the old policy on the removal PR and unchanged caller inputs after merge', () => {
  git('rm', '-q', lock)
  head = commit()
  git('checkout', '-q', base)
  expect(run(capacity('collect')).policy).toBe('locked')
  git('checkout', '-q', head)
  base = head
  env.GITHUB_EVENT_NAME = 'push'
  expect(run(capacity('main_collect'))).toEqual({ policy: 'legacy' })
})
test('legacy callers pass the original strings through on both lanes and execution gets neither snapshot', () => {
  git('rm', '-q', lock)
  base = commit()
  for (const job of ['plan', 'judge', 'main_judge']) {
    const source = job === 'main_judge' ? 'main_collect' : 'collect'
    if (job === 'main_judge') env.GITHUB_EVENT_NAME = 'workflow_dispatch'
    const outputs = run(capacity(source))
    expect(outputs).toEqual({ policy: 'legacy' })
    const settings = JSON.parse(run(capacity(job), { needs: { [source]: { outputs } } }).settings!)
    expect(settings).toEqual(job === 'plan' ? { 'max-output-tokens': '', 'plan-batch-size': '4', 'plan-concurrency': '' }
      : { 'max-output-tokens': '', 'verify-batch-size': '' })
  }
  for (const job of ['execute', 'main_execute']) {
    expect(JSON.stringify(jobs[job])).not.toMatch(/capacity\.outputs|\.snapshot|policy-digest|outputs\.policy|inputs\.(?:plan-batch-size|plan-concurrency|max-output-tokens|verify-batch-size)|secrets\./)
  }
})
