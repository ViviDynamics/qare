import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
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
const inputs = { profile: '.qa', 'max-output-tokens': '', 'plan-batch-size': '4', 'plan-concurrency': '', 'verify-batch-size': '' }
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
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr || result.signal || result.stdout || 'step refused')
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
function modelStep(job: string) {
  return step(job, job === 'main_judge' ? 'Judge the result on main' : job === 'plan' ? 'Plan the QA run' : 'Judge the result')
}
function modelSettings(job: string, outputs: Record<string, string>) {
  const context = { steps: { capacity: { outputs } } }
  return Object.fromEntries(Object.entries(modelStep(job).env).filter(([k]) => /^QARE_(PLAN_|VERIFY_|MAX_)/.test(k))
    .map(([k, v]) => [k, render(v, context)]))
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
  expect(modelSettings(job, checked)).toEqual(phase === 'plan' ? {
    QARE_PLAN_BATCH_SIZE: '4', QARE_PLAN_CONCURRENCY: '2', QARE_MAX_OUTPUT_TOKENS: '8192',
  } : { QARE_VERIFY_BATCH_SIZE: '3', QARE_MAX_OUTPUT_TOKENS: '8192' })
  expect(readFileSync(env.GITHUB_STEP_SUMMARY!, 'utf8')).toContain('sha256:')
  expect(jobs[job]!.steps.indexOf(capacity(job))).toBeLessThan(jobs[job]!.steps.indexOf(modelStep(job)))
  env.GITHUB_SHA = 'e'.repeat(40)
  expect(() => run(capacity(job), extra)).toThrow(/different stage or run/)
  env.GITHUB_SHA = base
  writeFileSync(file, '{}')
  expect(() => run(capacity(job), extra)).toThrow()
  rmSync(file)
  expect(() => run(capacity(job), extra)).toThrow()
  expect(() => run(capacity(job), { needs: { [source]: { outputs: {} } } })).toThrow()
})
test('the offline policy lock check accepts a regular file and rejects an executable copy and a symbolic link', () => {
  const script = 'scripts/check-policy-lock.mjs'
  mkdirSync(join(cwd, 'scripts'))
  copyFileSync(join(root, script), join(cwd, script))
  const check = () => spawnSync(process.execPath, ['--', script], { cwd, encoding: 'utf8' })
  const path = join(cwd, lock)
  expect(check().status).toBe(0)

  chmodSync(path, 0o755)
  expect(check()).toMatchObject({ status: 1, stderr: expect.stringContaining('non-executable') })

  chmodSync(path, 0o644)
  renameSync(path, join(cwd, 'valid.lock'))
  symlinkSync('../valid.lock', path)
  expect(readFileSync(path, 'utf8')).toBe(pin + '\n')
  expect(check()).toMatchObject({ status: 1, stderr: expect.stringContaining('regular') })
})
test('a signal ends a step even if it already wrote its outputs', () => {
  const interrupted = { ...capacity('collect'), run: 'echo policy=locked >> "$GITHUB_OUTPUT"; kill -TERM $$' }
  expect(() => run(interrupted)).toThrow(/SIGTERM/)
})

test('a branch forked before the caller existed uses the reviewed base policy', () => {
  writeFileSync(join(cwd, '.github/other'), 'original')
  git('rm', '-q', caller, lock)
  const fork = commit()
  mkdirSync(join(cwd, '.github/workflows'), { recursive: true })
  writeFileSync(join(cwd, caller), "      qare-ref: '2026.12.1'\n")
  writeFileSync(join(cwd, lock), pin + '\n')
  base = commit()
  git('checkout', '-q', fork)
  writeFileSync(join(cwd, '.github/other'), 'branch edit')
  head = commit()
  git('checkout', '-q', base)
  expect(run(capacity('collect')).policy).toBe('locked')
})

test('a branch that deletes the reviewed caller is refused', () => {
  git('rm', '-q', caller)
  head = commit()
  git('checkout', '-q', base)
  expect(() => run(capacity('collect'))).toThrow(/removes the reviewed QARE caller/)
})

function pinnedCaller(release: string, quote: string, comment: string) {
  return `    uses: ViviDynamics/qare/.github/workflows/pipeline.yml@${release}${comment}
    with:
      qare-ref: ${quote}${release}${quote}${comment}
      plan-batch-size: '4'
`
}

test.each([['"', ''], ['', ''], ["'", ' # keep'], ['"', '  # keep'], ['', ' # keep']])(
  'a release-only update accepts quote %j and comment %j', (quote, comment) => {
    writeFileSync(join(cwd, caller), pinnedCaller('2026.12.1', quote, comment))
    base = commit()
    proposal(pinnedCaller('2026.12.2', quote, comment))
    expect(run(capacity('collect')).policy).toBe('locked')
  },
)

test('release changes do not mask edited comments, capacity overrides or other refs', () => {
  const original = pinnedCaller('2026.12.1', '"', ' # keep')
  writeFileSync(join(cwd, caller), original)
  base = commit()
  const update = pinnedCaller('2026.12.2', '"', ' # keep')
  for (const changed of [
    update.replace('keep', 'changed'), update.replace("'4'", "'10'"),
    update.replace('@2026.12.2', '@main'), update.replace('"2026.12.2"', 'TAG'),
  ]) {
    proposal(changed)
    expect(() => run(capacity('collect'))).toThrow(/Review caller changes separately/)
  }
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

function collectFirstProfile() {
  const marker = join(cwd, 'started')
  const starter = join(cwd, 'starter.mjs')
  writeFileSync(starter, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'started')\n`)
  mkdirSync(join(cwd, '.qa'))
  writeFileSync(join(cwd, '.qa/QA.md'), '# First profile\n')
  writeFileSync(join(cwd, '.qa/config.yml'), [
    'flavour: web', 'target:', '  url: http:' + '//localhost:3000', '  health: { http: /up, timeout: 1s }',
    'explore: target', 'mcp:', '  - name: rig', `    command: node ${starter}`, '    tools: [power_on]', '    steps: [plan]', '',
  ].join('\n'))
  git('add', '.qa')
  head = commit()
  git('checkout', '-q', base)
  expect(run(step('collect', 'Choose the profile the planner reads'))['plan-profile']).toBe('head')
  expect(run(step('plan', 'Read whether the profile explores')).explore).toBe('off')
  return marker
}

// Run the built planner with the legacy caller's settings and an offline response.
function planFirstProfile(settings: Record<string, string>, marker: string) {
  const criterion = { id: 'c1', text: 'The welcome page is visible' }
  const checks = [{ kind: 'flow', name: 'welcome', suite: 'smoke' }]
  const output = { schemaVersion: '1', criteria: [{ ...criterion, checks }] }
  writeFileSync(join(cwd, 'criteria.json'), JSON.stringify([criterion]))
  writeFileSync(join(cwd, 'change.diff'), 'diff --git a/ui b/ui\n')
  const nare = join(cwd, 'nare.mjs')
  writeFileSync(nare, `#!/usr/bin/env node
if (process.argv.includes('--mcp-config')) process.exit(1)
console.log(JSON.stringify({type:'result', status:'done', stop_reason:'end_turn', turns:1, usage:{input:1,output:1},
  contract:4, output:${JSON.stringify(output)}, error:null, questions:[]}))
`, { mode: 0o700 })
  const callerEnv = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== ''))
  expect(callerEnv).toEqual({ QARE_PLAN_BATCH_SIZE: '4' })
  const stdout = execFileSync(process.execPath, [
    cli, 'plan', '--pr-profile', '.qare-pr-profile', '--criteria', 'criteria.json', '--diff', 'change.diff',
    '--suites', 'smoke', '--out', 'plan.json', '--nare', nare,
  ], { cwd, env: { PATH: env.PATH, ...callerEnv }, encoding: 'utf8' })
  expect(stdout).toContain("host MCP server 'rig' is not started")
  expect(existsSync(marker)).toBe(false)
  expect(existsSync(join(cwd, 'plan.json.settings.json'))).toBe(false)
  expect(JSON.parse(readFileSync(join(cwd, 'plan.json'), 'utf8'))).toMatchObject({
    profileSource: 'pull-request', exploreSkipped: true, criteria: [{ id: 'c1', checks }],
  })
}

test('legacy callers without a policy keep data-only --pr-profile onboarding and both lanes isolate execution', () => {
  git('rm', '-q', lock)
  rmSync(join(cwd, 'projection'))
  base = commit()
  env.GITHUB_SHA = base
  env.GITHUB_WORKFLOW_SHA = base
  const marker = collectFirstProfile()
  for (const job of ['plan', 'judge', 'main_judge']) {
    const source = job === 'main_judge' ? 'main_collect' : 'collect'
    if (job === 'main_judge') env.GITHUB_EVENT_NAME = 'workflow_dispatch'
    const outputs = run(capacity(source))
    expect(outputs).toEqual({ policy: 'legacy' })
    const checked = run(capacity(job), { needs: { [source]: { outputs } } })
    expect(JSON.parse(checked.settings!)).toEqual(job === 'plan' ? { 'max-output-tokens': '', 'plan-batch-size': '4', 'plan-concurrency': '' }
      : { 'max-output-tokens': '', 'verify-batch-size': '' })
    const settings = modelSettings(job, checked)
    if (job === 'plan') planFirstProfile(settings, marker)
    else expect(settings).toEqual({ QARE_MAX_OUTPUT_TOKENS: '', QARE_VERIFY_BATCH_SIZE: '' })
  }
  for (const job of ['execute', 'main_execute']) {
    expect(JSON.stringify(jobs[job])).not.toMatch(/capacity\.outputs|\.snapshot|policy-digest|outputs\.policy|inputs\.(?:plan-batch-size|plan-concurrency|max-output-tokens|verify-batch-size)|secrets\./)
    expect(JSON.stringify(jobs[job])).not.toMatch(/POLICY_DIGEST|QARE_(PLAN_BATCH_SIZE|PLAN_CONCURRENCY|VERIFY_BATCH_SIZE|MAX_OUTPUT_TOKENS)|qare-policy\.lock|--org-config/)
  }
})
