import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { parse } from 'yaml'
import { INIT_DEFAULT_MODEL, INIT_MODEL_SECRET, PIPELINE_WORKFLOW, VERSION, callerWorkflow } from '@qare/core'
import { evaluate } from '../../core/test/actions-expression.js'

// #145: the pipeline ships as a reusable workflow, and a repository calls it
// in about ten lines. These tests hold the two sides together: what the
// reusable workflow declares, what qare's own caller passes, and what the
// documentation tells a new repository to write.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const PIPELINE = '.github/workflows/pipeline.yml'

type Permissions = Record<string, string>
interface Step {
  name?: string
  uses?: string
  run?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}
interface Job {
  name?: string
  if?: string
  needs?: string | string[]
  'runs-on'?: unknown
  permissions?: Permissions
  steps?: Step[]
  uses?: string
  with?: Record<string, unknown>
  secrets?: unknown
}
interface Input {
  type: string
  required?: boolean
  default?: unknown
  description?: string
}
interface Workflow {
  on: Record<string, unknown>
  permissions?: Permissions
  jobs: Record<string, Job>
}

function load(path: string): Workflow {
  return parse(readFileSync(join(repoRoot, path), 'utf8')) as Workflow
}

const pipeline = load(PIPELINE)
// Evaluate both callers with distinct Actions runs. A group keyed by run id,
// head SHA or a constant would miss replacements or cancel a different PR.
test.each([
  ['generated caller', callerWorkflow({ model: 'test' })],
  ['repository caller', readFileSync(join(repoRoot, '.github/workflows/qare.yml'), 'utf8')],
] as const)('%s groups pushes and body edits by PR number apart from main and comments, skipping closed PRs and title-only edits', (_name, source) => {
  const caller = parse(source)
  expect(caller.concurrency['cancel-in-progress']).toBe(true)
  let runId = 80
  const trigger = (name: string, event: object, ref = 'refs/heads/main') => {
    const context = { github: { event, event_name: name, run_id: ++runId, ref } }
    const run = evaluate(caller.jobs.qare.if, context)
    if (caller.jobs.build) {
      expect(evaluate(caller.jobs.build.if, context)).toBe(name === 'pull_request' ? run : 'false')
      if (name !== 'issue_comment') expect(evaluate(caller.jobs.qare.if, context, true)).toBe('false')
    }
    const group = caller.concurrency.group.replace(/\$\{\{.*\}\}/, (expr: string) => evaluate(expr, context))
    return { run, group }
  }
  const dispatch = (number: number, action: string, sha: string, changes?: object) => {
    expect(caller.on.pull_request.types).toContain(action)
    const event = { number, action, changes, pull_request: { number, state: 'open', head: { sha } } }
    return trigger('pull_request', event, `refs/pull/${number}/merge`)
  }
  const before = 'a'.repeat(40)
  const after = 'b'.repeat(40)
  const opened = dispatch(7, 'opened', before)
  expect(opened).toEqual({ run: 'true', group: 'qare-pr-7' })
  expect(dispatch(7, 'reopened', before)).toEqual(opened)
  expect(dispatch(7, 'synchronize', after)).toEqual(opened)
  expect(dispatch(7, 'edited', after, { body: { from: null } })).toEqual(opened)
  expect(dispatch(7, 'edited', after, { body: { from: 'Draft' }, title: { from: 'Old title' } })).toEqual(opened)
  expect(dispatch(8, 'opened', after)).toEqual({ run: 'true', group: 'qare-pr-8' })
  const title = dispatch(7, 'edited', after, { title: { from: 'Draft' } })
  expect(title).toEqual({ run: 'false', group: `qare-metadata-${runId}` })
  // GitHub can supply the default branch ref for an edit after merge.
  const closed = trigger('pull_request', {
    number: 7, action: 'edited', changes: { body: { from: '' } }, pull_request: { number: 7, state: 'closed', merged: true },
  })
  expect(closed).toEqual({ run: 'false', group: 'qare-pr-7' })
  for (const event of ['push', 'schedule', 'workflow_dispatch'])
    expect(trigger(event, {})).toEqual({ run: 'true', group: 'qare-refs/heads/main' })
  if (caller.on.issue_comment)
    expect(trigger('issue_comment', { comment: { id: 7 } })).toEqual({ run: 'true', group: 'qare-7' })
})

const call = pipeline.on.workflow_call as { inputs: Record<string, Input>; secrets: Record<string, { required?: boolean }> }
const version = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version

const LEVEL: Record<string, number> = { none: 0, read: 1, write: 2 }

// #61: who qare posts as. The caller hands the identity over by name, as
// these secrets, which qare's own caller reads from secrets of these names.
const IDENTITY_SECRETS: Record<string, string> = {
  'app-id': 'QARE_APP_ID',
  'app-private-key': 'QARE_APP_PRIVATE_KEY',
  'personal-access-token': 'QARE_GITHUB_TOKEN',
}
// #305: what a step that posts is handed. The App arrives as the token the
// job's minting step minted, and its slug, never as its private key; the
// personal access token and the Actions token arrive as they always did.
const POSTING_ENV: Record<string, string> = {
  QARE_APP_TOKEN: '${{ steps.app.outputs.token }}',
  QARE_APP_SLUG: '${{ steps.app.outputs.slug }}',
  QARE_GITHUB_TOKEN: '${{ secrets.personal-access-token }}',
}
// The two steps of a posting job that are not posting steps: the one that
// uses the App's private key to mint the token, and the one that gives the
// token back. pipeline-identity.test.ts holds both to their shape.
const MINT = 'Mint the App token for this job'
const REVOKE = 'Revoke the App token this job minted'
// Asks whether a token was minted and names its variable to look for it in the image; it holds no token.
const IMAGE_CHECK = 'Check that the image reads the minted token'
const IDENTITY = /secrets\.(app-id|app-private-key|personal-access-token)|QARE_APP_ID|QARE_APP_PRIVATE_KEY|QARE_APP_TOKEN|QARE_APP_SLUG|steps\.app\.outputs|QARE_GITHUB_TOKEN/

/** Every permission a called job declares must be covered by what the calling job grants. */
function expectCeilingCovers(ceiling: Permissions | undefined, where: string): void {
  expect(ceiling, `${where} grants no permissions, so every called job would run with the repository default`).toBeDefined()
  for (const [id, job] of Object.entries(pipeline.jobs)) {
    for (const [scope, level] of Object.entries(job.permissions ?? pipeline.permissions ?? {})) {
      const granted = LEVEL[ceiling?.[scope] ?? 'none'] ?? 0
      expect(granted, `${where} grants ${scope}: ${ceiling?.[scope] ?? 'none'}, but ${id} needs ${scope}: ${level}; the run would not start`)
        .toBeGreaterThanOrEqual(LEVEL[level] ?? 0)
    }
  }
}

/** A calling job must pass only what is declared, and everything that is required. */
function expectCallFits(job: Job, where: string): void {
  const passed = Object.keys(job.with ?? {})
  for (const name of passed) expect(Object.keys(call.inputs), `${where} passes an input the pipeline does not declare`).toContain(name)
  for (const [name, input] of Object.entries(call.inputs))
    if (input.required === true) expect(passed, `${where} must pass the required input ${name}`).toContain(name)
  // Secrets by name, one at a time: `secrets: inherit` would hand the
  // pipeline every secret the repository holds (rule 7).
  expect(typeof job.secrets, `${where} must pass secrets by name, never inherit them`).toBe('object')
  for (const name of Object.keys(job.secrets as Record<string, string>))
    expect(Object.keys(call.secrets), `${where} passes a secret the pipeline does not declare`).toContain(name)
}

test('the pipeline is a reusable workflow and nothing else triggers it', () => {
  expect(Object.keys(pipeline.on)).toEqual(['workflow_call'])
  for (const job of ['collect', 'plan', 'execute', 'judge', 'publish', 'report', 'advisory', 'requeue', 'main_collect', 'main_execute', 'main_judge', 'main_publish'])
    expect(Object.keys(pipeline.jobs)).toContain(job)
})

test('only the three model steps give nare the bounded hosted wait budget', () => {
  const steps: string[] = []
  for (const [job, definition] of Object.entries(pipeline.jobs)) {
    for (const step of definition.steps ?? []) {
      const run = step.run ?? ''
      if (!run.includes('NARE_REQUEST_RETR')) continue
      steps.push(job)
      expect(run).toContain('model_env+=(-e NARE_REQUEST_RETRIES=6 -e NARE_REQUEST_RETRY_SECONDS=120)')
      expect(run.indexOf('NARE_REQUEST_RETRIES')).toBeLessThan(run.indexOf('"${model_env[@]}"'))
    }
  }
  expect(steps.sort()).toEqual(['judge', 'main_judge', 'plan'])
})

// #248: the planner and the verifier run inside a container, so the input has
// to reach the step's environment and then cross into the container by name.
test('nare-stream reaches the planner and the verifier containers, and only when set', () => {
  for (const [job, name] of [['plan', 'Plan the QA run'], ['judge', 'Judge the result'], ['main_judge', 'Judge the result on main']] as const) {
    const step = pipeline.jobs[job]?.steps?.find((candidate) => candidate.name === name)
    expect(step?.env?.NARE_STREAM, name).toBe('${{ inputs.nare-stream }}')
    expect(step?.run?.replace(/\s+/g, ' '), name).toContain('if [ -n "$NARE_STREAM" ]; then model_env+=(-e NARE_STREAM) fi')
  }
})

test('the interface a caller sees: its inputs, their defaults, and its secrets', () => {
  expect(Object.keys(call.inputs).sort()).toEqual([
    'artefacts',
    // #380: a blocked verdict is a neutral check unless the caller opts in.
    'blocked-check',
    // #381: the buildx layer cache, off by default.
    'build-cache',
    'companion-prs',
    'ephemeral-runners',
    'execute-runs-on',
    // #314: the VM boundary, block by default on GitHub-hosted runners, off elsewhere.
    'execute-vm',
    'expected-dataset',
    // #380: one retry for a failing check by default.
    'flake-attempts',
    // #294: the main lane, off by default, and a dry run unless told otherwise.
    'main-lane',
    'main-lane-dry-run',
    // #295: recording what a run on main proved, off by default.
    'main-lane-record-passes',
    'max-output-tokens',
    'model-key-env',
    'nare-base-url',
    // #391: the window nare measures a turn against, empty by default.
    'nare-context-window',
    // #439: whether the verifier's model takes images.
    'nare-image-input',
    'nare-model',
    'nare-provider',
    'nare-stream',
    'plan-batch-size',
    'plan-concurrency',
    // #380: lockfiles and generated paths left out of the planner diff by default.
    'planner-diff-default-exclude',
    'planner-diff-exclude',
    'planner-diff-include-lockfiles',
    'profile',
    'qare-ref',
    // #380: the quarantine store, read from the base revision.
    'quarantine',
    'runs-on',
    'self-hosted',
    'target-fixtures',
    'target-name',
    'verify-batch-size',
  ])
  for (const [name, input] of Object.entries(call.inputs)) {
    expect(input.type, name).toBe('string')
    expect(input.description, `${name} needs a description: it is the caller's documentation`).toMatch(/\S/)
  }
  // The model is the one thing no default can choose for a repository.
  expect(Object.entries(call.inputs).filter(([, input]) => input.required === true).map(([name]) => name)).toEqual(['nare-model'])
  expect(call.inputs.profile?.default).toBe('.qa')
  expect(call.inputs['nare-provider']?.default).toBe('openai')
  // Streaming stays off unless the caller asks for it: the default is the
  // empty string, which nare treats as false.
  expect(call.inputs['nare-stream']?.default).toBe('')
  expect(call.inputs['ephemeral-runners']?.default).toBe('')
  // Empty is the default (#314, phase 5): block on a GitHub-hosted runner, off on any other.
  expect(call.inputs['execute-vm']?.default).toBe('')
  expect(call.inputs['model-key-env']?.default).toBe('OPENAI_API_KEY')
  expect(call.inputs['main-lane']?.default).toBe('')
  expect(call.inputs['build-cache']?.default).toBe('')
  expect(call.inputs['main-lane-dry-run']?.default).toBe('true')
  expect(call.inputs['main-lane-record-passes']?.default).toBe('')
  // A JSON string, because an input cannot be a list: one label or several.
  expect(JSON.parse(String(call.inputs['runs-on']?.default))).toBe('ubuntu-latest')
  // The model key and the identity (#61), each by name. A fork pull request
  // has none to pass, so the key is not required at the interface; the steps
  // that need it fail closed instead. The identity is never required: with
  // none, qare posts as the workflow run.
  expect(Object.keys(call.secrets)).toEqual(['model-key', ...Object.keys(IDENTITY_SECRETS)])
  for (const name of Object.keys(call.secrets)) expect(call.secrets[name]?.required, name).not.toBe(true)
})

test('every input the pipeline declares is one it reads', () => {
  const text = readFileSync(join(repoRoot, PIPELINE), 'utf8')
  for (const name of Object.keys(call.inputs)) {
    const read = text.includes(`inputs.${name} `) || text.includes(`inputs.${name})`) || text.includes(`inputs['${name}']`)
    expect(read, `the input ${name} is declared but never read`).toBe(true)
  }
})

test('the streaming choice reaches the plan and judge containers', () => {
  const text = readFileSync(join(repoRoot, PIPELINE), 'utf8')
  // Both model steps map the input into the step environment...
  // (three model steps: plan, judge, and the main lane's judge, #294)
  expect([...text.matchAll(/NARE_STREAM: \$\{\{ inputs\.nare-stream \}\}/g)].length, 'plan, judge and main_judge all set NARE_STREAM').toBe(3)
  // ...and the docker boundary forwards it, or nare never sees it.
  expect([...text.matchAll(/model_env\+=\(-e NARE_STREAM\)/g)].length, 'plan, judge and main_judge all forward it into their containers').toBe(3)
})

// #391: behind a proxy nare cannot learn the model's window and falls back to
// 32000, so the caller names it, and every step that asks the model hands it
// across the docker boundary under the name nare reads.
test('nare-context-window reaches the plan and judge containers of both lanes, and only when set', () => {
  expect(call.inputs['nare-context-window']?.default).toBe('')
  const text = readFileSync(join(repoRoot, PIPELINE), 'utf8')
  // As many steps set it as set the model itself: no step that asks nare is left on the fallback.
  const asking = [...text.matchAll(/NARE_MODEL: \$\{\{ inputs\.nare-model \}\}/g)].length
  expect(asking, 'plan, judge and main_judge ask the model').toBe(3)
  expect([...text.matchAll(/NARE_CONTEXT_WINDOW: \$\{\{ inputs\.nare-context-window \}\}/g)].length, 'every step that sets NARE_MODEL sets it').toBe(asking)
  for (const [job, name] of [['plan', 'Plan the QA run'], ['judge', 'Judge the result'], ['main_judge', 'Judge the result on main']] as const) {
    const step = pipeline.jobs[job]?.steps?.find((candidate) => candidate.name === name)
    expect(step?.env?.NARE_CONTEXT_WINDOW, name).toBe('${{ inputs.nare-context-window }}')
    const run = step?.run?.replace(/\s+/g, ' ') ?? ''
    expect(run, name).toContain('model_env+=(-e NARE_CONTEXT_WINDOW)')
    // Checked before the container that asks the model is started (rule 6).
    expect(run.indexOf('nare-context-window must be'), name).toBeGreaterThan(-1)
    expect(run.indexOf('nare-context-window must be'), name).toBeLessThan(run.indexOf('docker run'))
  }
  const docs = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')
  const row = docs.split('\n').find((line) => line.startsWith('| `nare-context-window` |')) ?? ''
  expect(row).toMatch(/\| `nare-context-window` \| empty \| /)
  expect(row).toContain('32000')
  expect(row).toContain('`NARE_CONTEXT_WINDOW`')
  expect(row).toMatch(/proxy/)
})

// #254: the output budget is the caller's to raise, and it has to cross the
// same docker boundary the streaming choice does.
test('the output budget reaches the plan and judge containers, and only when set', () => {
  expect(call.inputs['max-output-tokens']?.default).toBe('')
  const text = readFileSync(join(repoRoot, PIPELINE), 'utf8')
  expect([...text.matchAll(/QARE_MAX_OUTPUT_TOKENS: \$\{\{ fromJSON\(steps\.capacity\.outputs\.settings\)\.max-output-tokens \}\}/g)].length, 'plan, judge and main_judge all set it').toBe(3)
  for (const [job, name] of [['plan', 'Plan the QA run'], ['judge', 'Judge the result'], ['main_judge', 'Judge the result on main']] as const) {
    const step = pipeline.jobs[job]?.steps?.find((candidate) => candidate.name === name)
    expect(step?.run?.replace(/\s+/g, ' '), name).toContain('if [ -n "$QARE_MAX_OUTPUT_TOKENS" ]; then model_env+=(-e QARE_MAX_OUTPUT_TOKENS) fi')
  }
})

// #259: the plan batch size is the caller's to set, and it crosses the docker
// boundary into the one container that plans.
test('the plan batch size reaches the plan container, and only when set', () => {
  expect(call.inputs['plan-batch-size']?.default).toBe('')
  const text = readFileSync(join(repoRoot, PIPELINE), 'utf8')
  expect([...text.matchAll(/QARE_PLAN_BATCH_SIZE: \$\{\{ fromJSON\(steps\.capacity\.outputs\.settings\)\.plan-batch-size \}\}/g)].length, 'the plan step alone sets it').toBe(1)
  const plan = pipeline.jobs.plan?.steps?.find((candidate) => candidate.name === 'Plan the QA run')
  expect(plan?.env?.QARE_PLAN_BATCH_SIZE).toBe('${{ fromJSON(steps.capacity.outputs.settings).plan-batch-size }}')
  expect(plan?.run?.replace(/\s+/g, ' ')).toContain('if [ -n "$QARE_PLAN_BATCH_SIZE" ]; then model_env+=(-e QARE_PLAN_BATCH_SIZE) fi')
  // The verifier judges every criterion in one turn and plans nothing: the setting is not its to read.
  const judge = pipeline.jobs.judge?.steps?.find((candidate) => candidate.name === 'Judge the result')
  expect(judge?.run).not.toContain('QARE_PLAN_BATCH_SIZE')
  // And the caller's documentation names it, with the default it stands in for.
  const docs = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')
  expect(docs).toMatch(/\| `plan-batch-size` \| empty \| .*default of 1.*`QARE_PLAN_BATCH_SIZE`/)
})

// #265: how many plan batches run at once is the caller's to set, because only
// the caller knows what its endpoint can take, and it crosses the docker
// boundary into the one container that plans.
test('the plan concurrency reaches the plan container, and only when set', () => {
  expect(call.inputs['plan-concurrency']?.default).toBe('')
  const text = readFileSync(join(repoRoot, PIPELINE), 'utf8')
  expect([...text.matchAll(/QARE_PLAN_CONCURRENCY: \$\{\{ fromJSON\(steps\.capacity\.outputs\.settings\)\.plan-concurrency \}\}/g)].length, 'the plan step alone sets it').toBe(1)
  const plan = pipeline.jobs.plan?.steps?.find((candidate) => candidate.name === 'Plan the QA run')
  expect(plan?.env?.QARE_PLAN_CONCURRENCY).toBe('${{ fromJSON(steps.capacity.outputs.settings).plan-concurrency }}')
  expect(plan?.run?.replace(/\s+/g, ' ')).toContain('if [ -n "$QARE_PLAN_CONCURRENCY" ]; then model_env+=(-e QARE_PLAN_CONCURRENCY) fi')
  // The verifier plans nothing: the setting is not its to read.
  const judge = pipeline.jobs.judge?.steps?.find((candidate) => candidate.name === 'Judge the result')
  expect(judge?.run).not.toContain('QARE_PLAN_CONCURRENCY')
  // The caller's documentation names it, with the default, when it helps and when it does not.
  const docs = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')
  const row = docs.split('\n').find((line) => line.startsWith('| `plan-concurrency` |')) ?? ''
  expect(row).toMatch(/\| `plan-concurrency` \| empty \| .*default of 1.*`QARE_PLAN_CONCURRENCY`/)
  expect(row).toMatch(/It helps when/)
  expect(row).toMatch(/It does not help when/)
})

// #439: whether the verifier's model takes images is the caller's to
// declare, off by default, and it crosses only into the containers that verify.
test('the verifier image setting reaches the judge containers, only when set, and never the planner', () => {
  expect(call.inputs['nare-image-input']?.default).toBe('')
  const text = readFileSync(join(repoRoot, PIPELINE), 'utf8')
  expect([...text.matchAll(/QARE_VERIFIER_IMAGE_INPUT: \$\{\{ inputs\.nare-image-input \}\}/g)].length).toBe(2)
  for (const [job, name] of [['judge', 'Judge the result'], ['main_judge', 'Judge the result on main']] as const) {
    const step = pipeline.jobs[job]?.steps?.find((candidate) => candidate.name === name)
    expect(step?.env?.QARE_VERIFIER_IMAGE_INPUT, job).toBe('${{ inputs.nare-image-input }}')
    const flat = step?.run?.replace(/\s+/g, ' ') ?? ''
    expect(flat, job).toContain('if [ "$QARE_VERIFIER_IMAGE_INPUT" != true ] && [ "$QARE_VERIFIER_IMAGE_INPUT" != false ]; then')
    expect(flat, job).toContain('model_env+=(-e QARE_VERIFIER_IMAGE_INPUT)')
  }
  const plan = pipeline.jobs.plan?.steps?.find((candidate) => candidate.name === 'Plan the QA run')
  expect(plan?.run).not.toContain('QARE_VERIFIER_IMAGE_INPUT')
  const docs = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')
  expect(docs).toMatch(/\| `nare-image-input` \| empty \| .*`QARE_VERIFIER_IMAGE_INPUT`/)
})

// #275: the verifier's batch size is the caller's to set, and it crosses the
// docker boundary into the one container that verifies.
test('the verifier batch size reaches the judge container, and only when set', () => {
  expect(call.inputs['verify-batch-size']?.default).toBe('')
  const text = readFileSync(join(repoRoot, PIPELINE), 'utf8')
  expect([...text.matchAll(/QARE_VERIFY_BATCH_SIZE: \$\{\{ fromJSON\(steps\.capacity\.outputs\.settings\)\.verify-batch-size \}\}/g)].length, 'the two steps that verify set it: judge, and the judge of the main lane (#294)').toBe(2)
  const judge = pipeline.jobs.judge?.steps?.find((candidate) => candidate.name === 'Judge the result')
  expect(judge?.env?.QARE_VERIFY_BATCH_SIZE).toBe('${{ fromJSON(steps.capacity.outputs.settings).verify-batch-size }}')
  expect(judge?.run?.replace(/\s+/g, ' ')).toContain('if [ -n "$QARE_VERIFY_BATCH_SIZE" ]; then model_env+=(-e QARE_VERIFY_BATCH_SIZE) fi')
  const mainJudge = pipeline.jobs.main_judge?.steps?.find((candidate) => candidate.name === 'Judge the result on main')
  expect(mainJudge?.env?.QARE_VERIFY_BATCH_SIZE).toBe('${{ fromJSON(steps.capacity.outputs.settings).verify-batch-size }}')
  expect(mainJudge?.run?.replace(/\s+/g, ' ')).toContain('if [ -n "$QARE_VERIFY_BATCH_SIZE" ]; then model_env+=(-e QARE_VERIFY_BATCH_SIZE) fi')
  expect(mainJudge?.run).not.toContain('QARE_PLAN_BATCH_SIZE')
  // The planner plans and verifies nothing: each step is handed its own setting and not the other's.
  const plan = pipeline.jobs.plan?.steps?.find((candidate) => candidate.name === 'Plan the QA run')
  expect(plan?.run).not.toContain('QARE_VERIFY_BATCH_SIZE')
  expect(judge?.run).not.toContain('QARE_PLAN_BATCH_SIZE')
  const docs = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')
  expect(docs).toMatch(/\| `verify-batch-size` \| empty \| .*default of 1.*`QARE_VERIFY_BATCH_SIZE`/)
})

test('the caller chooses the runners for every job', () => {
  for (const [id, job] of Object.entries(pipeline.jobs)) {
    // The two jobs that run repository code: the pull request's, and the default branch's (#294).
    if (id === 'execute' || id === 'main_execute') continue
    expect(job['runs-on'], `${id} must run where the caller says`).toBe('${{ fromJSON(inputs.runs-on) }}')
  }
  expect(pipeline.jobs.main_execute?.['runs-on']).toBe('${{ fromJSON(inputs.execute-runs-on || inputs.runs-on) }}')
  // Rule 7 is about machines: execute runs pull request code, so a caller
  // whose runners outlive a job can keep it off the ones that hold secrets.
  expect(pipeline.jobs.execute?.['runs-on']).toBe('${{ fromJSON(inputs.execute-runs-on || inputs.runs-on) }}')
  expect(call.inputs['execute-runs-on']?.default).toBe('')
  // And a public repository's execute stays on a hosted runner unless the caller opts in (#76).
  expect(call.inputs['self-hosted']?.default).toBe('')
})

test('the pipeline pins the release it ships in, so a caller pins one tag', () => {
  // A called workflow cannot learn its own ref, so the release is written
  // into the file: the tag a caller names in `uses:` carries a pipeline whose
  // qare is that same release. scripts/sync-version.mjs stamps it.
  expect(call.inputs['qare-ref']?.default).toBe(version)
  const sync = readFileSync(join(repoRoot, 'scripts', 'sync-version.mjs'), 'utf8')
  expect(sync).toContain(PIPELINE)
  const docs = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')
  const checkoutPins = [...docs.matchAll(/repository: ViviDynamics\/qare\n\s+ref: (20\d{2}\.\d+\.\d+)/g)]
  expect(checkoutPins.length).toBeGreaterThan(0)
  for (const pin of checkoutPins) expect(pin[1]).toBe(version)
})

test('the model key reaches the planner and the verifier steps, and nothing else', () => {
  const holders: string[] = []
  for (const [id, job] of Object.entries(pipeline.jobs)) {
    for (const step of job.steps ?? []) {
      const text = JSON.stringify(step)
      for (const match of text.matchAll(/secrets\.([\w-]+)/g))
        expect(['model-key', 'GITHUB_TOKEN', ...Object.keys(IDENTITY_SECRETS)], `${id} reads a secret the interface does not declare`).toContain(match[1])
      if (!text.includes('secrets.model-key')) continue
      holders.push(`${id}: ${step.name ?? ''}`)
      // Rule 7: the step that holds the model key holds no GitHub token.
      expect(text, `${id}: ${step.name ?? ''} holds the model key and a token`).not.toMatch(/GITHUB_TOKEN|GH_TOKEN|github\.token/)
      expect(text, `${id}: ${step.name ?? ''} holds the model key and the identity`).not.toMatch(IDENTITY)
    }
  }
  // The planner, the verifier, and the verifier of a run on main (#294). No
  // model plans on main, so the main lane adds one holder, not two.
  expect(holders).toEqual(['plan: Plan the QA run', 'judge: Judge the result', 'main_judge: Judge the result on main'])
  // The jobs that run repository code hold nothing at all.
  expect(JSON.stringify(pipeline.jobs.execute)).not.toMatch(/secrets\.|github\.token/)
  expect(JSON.stringify(pipeline.jobs.main_execute)).not.toMatch(/secrets\.|github\.token/)
})

test('the identity reaches the steps that post, and nothing else', () => {
  const holders: string[] = []
  for (const [id, job] of Object.entries(pipeline.jobs)) {
    for (const step of job.steps ?? []) {
      const text = JSON.stringify(step)
      if (!IDENTITY.test(text)) continue
      if (step.name === MINT || step.name === REVOKE) continue
      if (step.name === IMAGE_CHECK) {
        expect(step.env, `${id}: ${step.name}`).toEqual({ IMAGE_REF: '${{ steps.image.outputs.digest }}' })
        continue
      }
      holders.push(`${id}: ${step.name ?? ''}`)
      // All of it or none: the choice between the App and a token is made by
      // which of the caller's secrets are set, never by which step runs.
      for (const [variable, value] of Object.entries(POSTING_ENV))
        expect(step.env?.[variable], `${id}: ${step.name ?? ''} must read ${variable}`).toBe(value)
      // The App's private key and its id stop at the minting step (#305).
      expect(text, `${id}: ${step.name ?? ''}`).not.toMatch(/QARE_APP_ID|QARE_APP_PRIVATE_KEY|secrets\.app-/)
      // The Actions token stays beside it: it is the identity when the caller
      // configured none, and the one token that may write a check run when
      // the caller's identity is a personal access token.
      expect(step.env?.GITHUB_TOKEN, `${id}: ${step.name ?? ''}`).toBe('${{ secrets.GITHUB_TOKEN }}')
      // A step that runs qare in the image hands each variable on by name.
      // Its value is never written on a command line.
      const run = step.run ?? ''
      if (run.includes('docker run'))
        for (const variable of Object.keys(POSTING_ENV)) expect(run, `${id}: ${step.name ?? ''}`).toContain(`-e ${variable} `)
      expect(run, `${id}: ${step.name ?? ''}`).not.toMatch(/\$\{?QARE_(APP_ID|APP_PRIVATE_KEY|APP_TOKEN|APP_SLUG|GITHUB_TOKEN)/)
    }
  }
  // The steps that write to GitHub: the replies to advisory findings (#150),
  // the stub issues and the verdict in judge, the failure report, the
  // advisory job a reply starts, and the /qa comments of requeue. collect
  // only reads, so it keeps the Actions token and never holds a key that can
  // post.
  expect(holders).toEqual([
    'collect: Read recorded advisory context',
    'publish: Carry out the advisory replies',
    'publish: File stub issues (refused runs only)',
    'publish: Post the evidence on the pull request',
    'report: Report the failure or skip on the pull request',
    'advisory: Carry out the advisory replies',
    'requeue: Re-queue refused PRs unblocked by the merged stubs',
    // #294: the one step of the main lane that writes to GitHub, or on a dry run only reads.
    'main_publish: File what the run on main found',
  ])
  // Rule 7: the identity exists where qare posts, never where the pull
  // request's code runs, and never beside the planner.
  for (const id of ['plan', 'execute', 'judge', 'main_collect', 'main_execute', 'main_judge']) expect(JSON.stringify(pipeline.jobs[id]), id).not.toMatch(IDENTITY)
})

test('the sweep posts as the same identity, in its publishing step alone', () => {
  const sweep = load('.github/workflows/sweep.yml')
  const holders: string[] = []
  for (const step of sweep.jobs.sweep?.steps ?? []) {
    if (!IDENTITY.test(JSON.stringify(step))) continue
    if (step.name === MINT || step.name === REVOKE) continue
    holders.push(step.name ?? '')
    // The App by the token minted for this job (#305), and the personal
    // access token by the name qare's own secrets carry it under.
    expect(step.env).toMatchObject({ ...POSTING_ENV, QARE_GITHUB_TOKEN: '${{ secrets.QARE_GITHUB_TOKEN }}' })
    expect(JSON.stringify(step)).not.toMatch(/QARE_APP_ID|QARE_APP_PRIVATE_KEY/)
    expect(step.env?.GITHUB_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}')
  }
  expect(holders).toEqual(['Publish the standing report and file findings'])
})

test('a missing model key stops the run by name rather than reaching the model without one', () => {
  for (const [id, name] of [['plan', 'Plan the QA run'], ['judge', 'Judge the result'], ['main_judge', 'Judge the result on main']] as const) {
    const step = pipeline.jobs[id]?.steps?.find((candidate) => candidate.name === name)
    expect(step?.run, `${id} must fail closed without a key`).toMatch(/if \[ -z "\$MODEL_KEY" \]; then\n(?:.*\n)*?\s*exit 1\n/)
    expect(step?.run).toContain('model-key')
  }
})

test('the model key never becomes a variable of the step that passes it on', () => {
  // The caller names the variable the provider reads. Exported into the
  // step's own shell, a name like IMAGE_REF would put the key where an image
  // name is expected. It goes to the container in a file outside the
  // workspace, and the shell's own variables stay what they were.
  for (const [id, name] of [['plan', 'Plan the QA run'], ['judge', 'Judge the result'], ['main_judge', 'Judge the result on main']] as const) {
    const run = pipeline.jobs[id]?.steps?.find((candidate) => candidate.name === name)?.run ?? ''
    expect(run, id).not.toMatch(/export "\$MODEL_KEY_ENV/)
    expect(run, id).toContain('key_file="$(mktemp "$RUNNER_TEMP/model-key.XXXXXX")"')
    expect(run, id).toContain(`trap 'rm -f "$key_file"' EXIT`)
    expect(run, id).toContain('--env-file "$key_file"')
    expect(run, id).toMatch(/\[\[ ! "\$MODEL_KEY_ENV" =~ \^\[A-Za-z_\]\[A-Za-z0-9_\]\*\$ \]\]/)
    // Never as an argument either: the key's value is not on a command line.
    expect(run, id).not.toMatch(/-e "?\$MODEL_KEY/)
  }
})

test('nothing in the pipeline may fail without failing the run', () => {
  // Rule 6: a step that is allowed to fail lets a failed plan read as a pass.
  for (const path of [PIPELINE, '.github/workflows/qare.yml']) {
    for (const [id, job] of Object.entries(load(path).jobs)) {
      expect(Object.keys(job), `${path} ${id}`).not.toContain('continue-on-error')
      for (const step of job.steps ?? []) expect(Object.keys(step), `${path} ${id}: ${step.name ?? step.uses ?? ''}`).not.toContain('continue-on-error')
    }
  }
})

test("qare's own workflow calls the pipeline it ships", () => {
  const caller = load('.github/workflows/qare.yml')
  // issue_comment is the reply to an advisory finding (#150): it runs the
  // advisory job alone. schedule runs the main lane alone (#363).
  expect(Object.keys(caller.on).sort()).toEqual(['issue_comment', 'pull_request', 'push', 'schedule', 'workflow_dispatch'])
  expect(caller.on.pull_request).toEqual({ types: ['opened', 'reopened', 'synchronize', 'edited'] })
  // The pipeline's caller, and the build qare's own unit-test check runs (#523).
  expect(Object.keys(caller.jobs).sort()).toEqual(['build', 'qare'])
  const job = caller.jobs.qare as Job
  // The file in this tree, so a change to the pipeline is checked by its own
  // pull request rather than by the next release.
  expect(job.uses).toBe(`./${PIPELINE}`)
  expect(job.steps, 'a calling job has no steps of its own').toBeUndefined()
  expectCallFits(job, 'qare.yml')
  expectCeilingCovers(job.permissions, 'qare.yml')
  // Rule 7 for qare itself: token-holding jobs run qare from the base commit
  // of a pull request, a revision the pull request cannot change, and from
  // the pushed revision on a push.
  expect(job.with?.['qare-ref']).toBe('${{ github.event.pull_request.base.sha || github.sha }}')
  expect((job.secrets as Record<string, string>)['model-key']).toBe('${{ secrets.QARE_PLANNER_KEY }}')
  // #391: the proxy reports no window, so qare's own caller names its model's:
  // Claude Haiku models take 200000 tokens of context.
  expect(job.with?.['nare-model']).toBe('claude-haiku')
  expect(job.with?.['nare-context-window']).toBe('200000')
  // The identity (#61), by the names #155 stores the App under: until those
  // secrets exist each is empty and qare posts as the workflow run, and
  // setting them is the whole switch.
  for (const [secret, variable] of Object.entries(IDENTITY_SECRETS))
    expect((job.secrets as Record<string, string>)[secret]).toBe(`\${{ secrets.${variable} }}`)
  // qare is public: its own jobs stay on the default, GitHub-hosted runners.
  expect(Object.keys(job.with ?? {})).not.toContain('runs-on')
  expect(readFileSync(join(repoRoot, '.github/workflows/qare.yml'), 'utf8')).not.toContain('self-hosted')
})

test('the repository caller uses the local pipeline and selects the base revision for pull requests', () => {
  const job = load('.github/workflows/qare.yml').jobs.qare as Job
  expect(job.uses).toBe('./.github/workflows/pipeline.yml')
  const ref = job.with?.['qare-ref'] as string
  const base = 'a'.repeat(40)
  const head = 'b'.repeat(40)
  const merge = 'c'.repeat(40)
  const event = { pull_request: { base: { sha: base }, head: { sha: head } } }
  expect(evaluate(ref, { github: { event_name: 'pull_request', event, sha: merge } })).toBe(base)
  expect(evaluate(ref, { github: { event_name: 'push', event: {}, sha: merge } })).toBe(merge)
})

test("qare's own build job builds the pull request's workspace holding no secret, and hands it to execute (#523)", () => {
  const caller = load('.github/workflows/qare.yml')
  const build = caller.jobs.build as Job
  const job = caller.jobs.qare as Job
  // Pull request code: only on a pull request, reading the repository and nothing more.
  expect(build.if).toBe("github.event_name == 'pull_request' && github.event.pull_request.state == 'open' && (github.event.action != 'edited' || github.event.changes.body != null)")
  expect(build.permissions).toEqual({ contents: 'read' })
  expect(build['runs-on']).toBe('ubuntu-latest')
  expect(JSON.stringify(build)).not.toContain('secrets.')
  const steps = build.steps ?? []
  const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'))
  expect(checkout?.with?.['persist-credentials']).toBe(false)
  expect(checkout?.with?.ref, 'the commit execute checks out').toBeUndefined()
  const runs = steps.map((step) => step.run ?? '')
  expect(runs).toContain('pnpm install --frozen-lockfile')
  expect(runs).toContain('pnpm build')
  expect(runs).toContain('node .qa/checks/pack-workspace.mjs qare-artefacts/workspace.tar.gz')
  // #548: static jq and git join the tree after the build and before the pack, so the pack takes them.
  const tools = runs.indexOf('bash .qa/checks/static-tools.sh .qare-tools')
  expect(tools).toBeGreaterThan(runs.indexOf('pnpm build'))
  expect(tools).toBeLessThan(runs.indexOf('node .qa/checks/pack-workspace.mjs qare-artefacts/workspace.tar.gz'))
  const upload = steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'))
  expect(upload?.with).toMatchObject({ name: 'qare-workspace', path: 'qare-artefacts/' })
  const wheel = runs.indexOf('node .qa/checks/nare-wheel.mjs --stage')
  expect(wheel).toBeGreaterThan(runs.indexOf('node .qa/checks/pack-workspace.mjs qare-artefacts/workspace.tar.gz'))
  expect(wheel).toBeLessThan(steps.indexOf(upload!))
  // Both jobs need the same merge parents and credential-free checkout.
  // workflow.test.ts holds execute to a depth of two.
  const executeCheckout = pipeline.jobs.execute?.steps?.find((step) => step.uses?.startsWith('actions/checkout@'))
  expect(checkout?.with).toEqual(executeCheckout?.with)
  const measure = runs.findIndex((run) => run.includes('node .qa/checks/nare-images.mjs --stage'))
  expect(measure).toBeGreaterThan(wheel)
  expect(measure).toBeLessThan(steps.indexOf(upload!))
  expect(runs[measure]).toContain('git diff --quiet "$BASE_SHA" HEAD --')
  expect(runs[measure]).toContain('images/*/Dockerfile')
  expect(runs[measure]).toContain('scripts/nare-install.mjs')
  expect(steps[measure]?.env?.BASE_SHA).toBe('${{ github.event.pull_request.base.sha }}')
  // The caller runs after the build whatever became of it, and hands the
  // build over only when there is one: a workspace that does not build
  // still gets its QARE run, with no build.
  expect(job.needs).toBe('build')
  expect(job.if).toBe("${{ !cancelled() && (github.event_name != 'pull_request' || (github.event.pull_request.state == 'open' && (github.event.action != 'edited' || github.event.changes.body != null))) }}")
  expect(job.with?.artefacts).toBe("${{ needs.build.result == 'success' && 'qare-workspace' || '' }}")
  // The planner sees the tests a change adds: they are what the check names.
  expect(String(job.with?.['planner-diff-exclude']).split(/\s+/)).not.toContain('packages/*/test/*')
})

test('the documented caller fits the interface and pins the current release', () => {
  const doc = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')
  const blocks = [...doc.matchAll(/```yaml\n([\s\S]*?)```/g)].map((match) => match[1] ?? '')
  const callers = blocks.filter((block) => block.includes(`uses: ViviDynamics/qare/${PIPELINE}@`))
  expect(callers.length, 'docs/pipeline.md shows no caller workflow').toBeGreaterThan(0)
  for (const block of callers) {
    const caller = parse(block) as Workflow
    const [id, job] = Object.entries(caller.jobs)[0] as [string, Job]
    // A release tag, never a commit or a branch.
    expect(job.uses).toBe(`ViviDynamics/qare/${PIPELINE}@${version}`)
    expectCallFits(job, 'the documented caller')
    expectCeilingCovers(job.permissions, 'the documented caller')
    // A computed tag cannot change the workflow's stamped default.
    expect(job.with?.['qare-ref']).toBe(version)
    expect(Object.keys(caller.on)).toContain('pull_request')
    expect(id).toBe('qare')
  }
  // The promise the issue makes is the smallest caller: a calling job of
  // about ten lines, in a workflow file a little longer. The file holds the
  // concurrency group too (#374), so a superseded run is cancelled.
  const sizes = callers.map((block) => {
    const lines = block.split('\n').filter((line) => line.trim() !== '')
    return { file: lines.length, job: lines.length - lines.indexOf('  qare:') }
  })
  expect(Math.min(...sizes.map((size) => size.job))).toBeLessThanOrEqual(12)
  expect(Math.min(...sizes.map((size) => size.file))).toBeLessThanOrEqual(19)
  // Every input and every secret is documented by name.
  for (const name of [...Object.keys(call.inputs), ...Object.keys(call.secrets)]) expect(doc).toContain(`\`${name}\``)
})

test('the documentation says what each identity needs', () => {
  const doc = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')
  const start = doc.indexOf('\n## GitHub identity\n')
  expect(start, 'docs/pipeline.md has no "GitHub identity" section').toBeGreaterThan(-1)
  const section = doc.slice(start, doc.indexOf('\n## ', start + 1))
  // The App's repository permissions, as #155 creates it.
  for (const permission of ['Contents', 'Issues', 'Pull requests', 'Checks', 'Metadata']) expect(section).toContain(`| ${permission} |`)
  // A documented caller passes the App, so the section is not prose alone.
  const callers = [...doc.matchAll(/```yaml\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? '')
    .filter((block) => block.includes(`uses: ViviDynamics/qare/${PIPELINE}@`))
  const passed = callers.flatMap((block) => Object.keys(((parse(block) as Workflow).jobs.qare?.secrets ?? {}) as Record<string, string>))
  for (const secret of Object.keys(IDENTITY_SECRETS)) expect(passed, `no documented caller passes ${secret}`).toContain(secret)
  // The two things a person choosing has to know.
  expect(section).toMatch(/triggers? no workflows/)
  expect(section).toMatch(/only a GitHub App (may|can) write a check run/i)
})

test('the caller qare init writes fits the interface, pins the current release, and is the documented one', () => {
  // #146: init writes the caller, so it is a third copy of the interface,
  // held to the pipeline the same way qare's own caller and the documented
  // one are. A new required input, a renamed secret or a permission a job
  // starts to need fails here, not in the first repository that runs init.
  const generated = {
    'for a target profile': callerWorkflow({ model: INIT_DEFAULT_MODEL }),
    'for a booted profile': callerWorkflow({ model: INIT_DEFAULT_MODEL, requeue: { branch: 'main' } }),
  }
  for (const [where, text] of Object.entries(generated)) {
    const caller = parse(text) as Workflow
    expect(Object.keys(caller.jobs), where).toEqual(['qare'])
    const job = caller.jobs.qare as Job
    expect(job.uses, where).toBe(`ViviDynamics/qare/${PIPELINE}@${version}`)
    expect(job.uses, where).toBe(`${PIPELINE_WORKFLOW}@${VERSION}`)
    expectCallFits(job, `the caller init writes ${where}`)
    expectCeilingCovers(job.permissions, `the caller init writes ${where}`)
    expect(job.with?.['qare-ref'], where).toBe(VERSION)
    expect(Object.keys(caller.on), where).toContain('pull_request')
    // The secret init tells the person to add is the one the workflow reads,
    // and the variable the pipeline hands it to the provider in by default.
    expect((job.secrets as Record<string, string>)['model-key'], where).toBe(`\${{ secrets.${INIT_MODEL_SECRET} }}`)
    expect(call.inputs['model-key-env']?.default, where).toBe(INIT_MODEL_SECRET)
  }
  // Re-queueing runs on a push to the default branch that touches the
  // profile, which is where the pipeline's `profile` input points by default.
  const push = (parse(generated['for a booted profile']) as Workflow).on.push as { branches: string[]; paths: string[] }
  expect(push).toEqual({ branches: ['main'], paths: [`${String(call.inputs.profile?.default)}/**`] })

  // The smallest caller the documentation shows is, byte for byte, what
  // init writes: the two cannot tell a new repository different things.
  const doc = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')
  const documented = [...doc.matchAll(/```yaml\n([\s\S]*?)```/g)].map((match) => match[1] ?? '')
  expect(documented).toContain(generated['for a target profile'])

  // The pin is the build's VERSION, which the release stamps from
  // package.json: the generator carries no release of its own to forget.
  const source = readFileSync(join(repoRoot, 'packages', 'core', 'src', 'init.ts'), 'utf8')
  expect(source).not.toMatch(/20\d{2}\.\d+\.\d+/)
  expect(source).toContain('`    uses: ${PIPELINE_WORKFLOW}@${VERSION}`')
  expect(VERSION).toBe(version)
  expect(readFileSync(join(repoRoot, 'scripts', 'sync-version.mjs'), 'utf8')).toContain("'packages', 'core', 'src', 'version.ts'")
})

// #314: block is the default on a GitHub-hosted runner, where qare's own
// caller runs. Phase 6 of the VM plan moved it there by leaving the input
// unset, so qare's own pull requests run through the step that chooses for a
// caller who sets nothing, on the hosted runner the caller never overrides.
test("qare's own caller leaves execute-vm to the pipeline's default, which is block on its hosted runner (#314, phase 6)", () => {
  const own = load('.github/workflows/qare.yml') as unknown as { jobs: Record<string, { uses?: string; with?: Record<string, string> }> }
  const callers = Object.values(own.jobs).filter((job) => job.uses === './.github/workflows/pipeline.yml')
  expect(callers).toHaveLength(1)
  expect(callers[0]?.with).not.toHaveProperty('execute-vm')
  expect(callers[0]?.with).not.toHaveProperty('runs-on')
  expect(callers[0]?.with).not.toHaveProperty('execute-runs-on')
})

test('each judge names only its own completed execute job (#565)', () => {
  for (const [job, name, source] of [['judge', 'Judge the result', 'execute'], ['main_judge', 'Judge the result on main', 'main_execute']] as const) {
    const step = pipeline.jobs[job]?.steps?.find((candidate) => candidate.name === name)
    expect(step?.env?.EXECUTE_RESULT).toBe('${{ needs.' + source + '.result }}')
    expect(step?.run).toContain('--execute-result "$EXECUTE_RESULT"')
  }
})
