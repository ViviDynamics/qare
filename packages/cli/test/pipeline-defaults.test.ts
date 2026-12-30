import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { parse } from 'yaml'

// The defaults a real repository needs from the pipeline (#380): one retry
// for a flaky check with its quarantine, lockfiles and generated paths kept
// out of the planner's diff, and an opt-in to a blocked verdict failing the
// check run. These read pipeline.yml as text and as YAML, and exercise the diff
// collection shell against a temporary repository.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'pipeline.yml'), 'utf8')
const lines = workflow.split('\n')
const docs = readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8')

interface Input {
  type: string
  default?: string
  description: string
}
const pipeline = parse(workflow) as {
  on: { workflow_call: { inputs: Record<string, Input> } }
  jobs: Record<string, { steps: { name: string; run?: string }[] }>
}
const inputs = pipeline.on.workflow_call.inputs

function section(job: string): string {
  const start = lines.indexOf(`  ${job}:`)
  expect(start, `job ${job} is not declared`).toBeGreaterThanOrEqual(0)
  const end = lines.findIndex((line, index) => index > start && /^  \w+:$/.test(line))
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
}

/** One step of a job, from its `- name:` line to the next step. */
function step(job: string, name: string): string {
  const text = section(job)
  const start = text.indexOf(`- name: ${name}\n`)
  expect(start, `${job} has no step named ${name}`).toBeGreaterThan(-1)
  const next = text.indexOf('\n      - ', start + 1)
  return text.slice(start, next === -1 ? undefined : next)
}

/** The default planner exclusions, as the collect step spells them. */
function defaultExcludes(): string[] {
  const collect = section('collect')
  const start = collect.indexOf('lockfiles=(')
  const end = collect.indexOf('applied=()', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return execFileSync('bash', ['-ec', collect.slice(start, end) + 'printf "%s\\n" "${default_excludes[@]}"'], {
    encoding: 'utf8', env: { PATH: process.env.PATH },
  }).trim().split('\n')
}

test('the new inputs are declared with the defaults the issue asks for', () => {
  expect(inputs['flake-attempts']?.default).toBe('2')
  expect(inputs.quarantine?.default).toBe('.qa')
  expect(inputs['planner-diff-default-exclude']?.default).toBe('true')
  expect(inputs['blocked-check']?.default).toBe('neutral')
  // The caller's own exclusions stay what they were: empty unless named.
  expect(inputs['planner-diff-exclude']?.default).toBe('')
  expect(inputs['planner-diff-include-lockfiles']?.default).toBe('')
  expect(section('collect')).toContain('PLANNER_DIFF_INCLUDE_LOCKFILES: ${{ inputs.planner-diff-include-lockfiles }}')
})

test('collect applies the default exclusions on top of the caller\'s, unless turned off', () => {
  const collect = section('collect')
  expect(collect).toContain('PLANNER_DIFF_DEFAULT_EXCLUDE: ${{ inputs.planner-diff-default-exclude }}')
  expect(collect).toContain('if [ "${PLANNER_DIFF_DEFAULT_EXCLUDE:-}" != "false" ]; then')
  expect(collect).toContain('for pattern in "${default_excludes[@]}" "${patterns[@]}"; do')
  // The record the evidence comment reads travels with the QA inputs.
  expect(collect).toContain('> planner-diff-excluded.json')
  expect(step('collect', 'Upload the QA inputs')).toContain('planner-diff-excluded.json')
})

test('the default exclusions leave out lockfiles and generated paths at any depth, and keep source', () => {
  const patterns = defaultExcludes()
  expect(patterns.length).toBeGreaterThan(0)
  const dir = mkdtempSync(join(tmpdir(), 'qare-exclude-'))
  try {
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
    git('init', '-q')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base')
    const excluded = [
      'pnpm-lock.yaml',
      'apps/web/package-lock.json',
      'yarn.lock',
      'Cargo.lock',
      'go.sum',
      'services/api/poetry.lock',
      'Gemfile.lock',
      'public/app.min.js',
      'public/app.min.css',
      'public/app.js.map',
      'dist/index.js',
      'packages/core/dist/index.js',
      'node_modules/left-pad/index.js',
    ]
    const kept = ['src/app.ts', 'packages/core/src/lockfile.ts', 'docs/dist-notes.md', 'package.json']
    for (const path of [...excluded, ...kept]) {
      mkdirSync(join(dir, dirname(path)), { recursive: true })
      writeFileSync(join(dir, path), 'x\n')
    }
    git('add', '-A', '-f')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'head')
    const planner = git('diff', '--name-only', 'HEAD~1...HEAD', '--', '.', ...patterns.map((pattern) => `:(exclude)${pattern}`))
      .split('\n')
      .filter((line) => line !== '')
      .sort()
    expect(planner).toEqual([...kept].sort())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('execute and main_execute pass the flake attempts and a quarantine store to qare run', () => {
  for (const [job, name] of [['execute', 'Run the plan'], ['main_execute', 'Run the plan on main']] as const) {
    const run = step(job, name)
    expect(run, job).toContain('FLAKE_ATTEMPTS: ${{ inputs.flake-attempts }}')
    expect(run, job).toContain('QUARANTINE: ${{ inputs.quarantine }}')
    // A value that is not a whole number of attempts stops the run by name.
    expect(run, job).toContain('if ! [[ "${FLAKE_ATTEMPTS:-}" =~ ^[1-9][0-9]*$ ]]; then')
    expect(run, job).toContain('--flake-attempts "$FLAKE_ATTEMPTS"')
    expect(run, job).toContain('"${quarantine_args[@]}"')
    expect(run, job).toContain('quarantine_args=(--quarantine "$quarantine_dir")')
    // The store lives outside the checkout, mounted at its own path.
    expect(run, job).toContain('quarantine_dir="$RUNNER_TEMP/qare-quarantine"')
    expect(run, job).toContain('-v "$quarantine_dir:$quarantine_dir"')
    // A path that climbs out of the repository is refused.
    expect(run, job).toMatch(/case "\$QUARANTINE" in\n\s+\/\*\|\.\.\|\.\.\/\*\|\*\/\.\.\|\*\/\.\.\/\*\)/)
    // The store the run wrote is uploaded with the evidence, for a person to commit.
    expect(run, job).toContain('cp "$quarantine_dir/quarantine.json" evidence/quarantine.json')
    // Turning quarantine off is an empty input, and nothing else.
    expect(run, job).toContain('if [ -n "${QUARANTINE:-}" ]; then')
  }
})

test('a pull request run reads the base revision\'s quarantine, never the pull request\'s', () => {
  const run = step('execute', 'Run the plan')
  expect(run).toContain('"$base_dir/$QUARANTINE/quarantine.json"')
  expect(run).not.toContain('"$PWD/$QUARANTINE/quarantine.json"')
  // The base is checked out before the store is seeded from it.
  expect(run.indexOf('git worktree add --detach "$base_dir" "$BASE_SHA"')).toBeLessThan(run.indexOf('"$base_dir/$QUARANTINE/quarantine.json"'))
  // main is the reviewed default branch: its own copy is the store.
  expect(step('main_execute', 'Run the plan on main')).toContain('"$PWD/$QUARANTINE/quarantine.json"')
})

test('publish posts the exclusion record and the blocked conclusion the caller chose', () => {
  const publish = section('publish')
  expect(publish).toMatch(/name: qa-inputs\n\s+path: qa-inputs/)
  const post = step('publish', 'Post the evidence on the pull request')
  expect(post).toContain('BLOCKED_CHECK: ${{ inputs.blocked-check }}')
  expect(post).toContain('excluded=(--planner-diff-excluded qa-inputs/planner-diff-excluded.json)')
  expect(post).toContain('blocked=(--blocked-conclusion failure)')
  expect(post).toContain('"${excluded[@]}" "${blocked[@]}"')
  // A value that is neither stops the post by name: a typo never gates nothing.
  expect(post).toMatch(/\*\) echo "::error::blocked-check is neutral or failure/)
  // An image too old to know the flag would ignore it: the opt-in fails closed.
  expect(post).toContain('-q blocked-conclusion /opt/qare/lib/packages/action/dist/index.js')
  // Neutral stays the default: nothing is passed for it.
  expect(post).toMatch(/neutral\|''\) ;;/)
})

test('no new input moves a secret into a job that did not hold one', () => {
  for (const job of ['execute', 'main_execute']) expect(section(job), job).not.toContain('secrets.')
  for (const job of ['collect', 'publish']) expect(section(job), job).not.toMatch(/secrets\.model-key/)
})

test('docs/pipeline.md documents each new default and how to turn it off', () => {
  for (const name of ['flake-attempts', 'quarantine', 'planner-diff-default-exclude', 'planner-diff-include-lockfiles', 'blocked-check'])
    expect(docs, name).toContain(`| \`${name}\` |`)
  const start = docs.indexOf('## Defaults for real repositories')
  expect(start, 'docs/pipeline.md has no "Defaults for real repositories" section').toBeGreaterThan(-1)
  const end = docs.indexOf('\n## ', start + 1)
  const text = docs.slice(start, end === -1 ? undefined : end)
  expect(text).toContain("flake-attempts: '1'")
  expect(text).toContain("quarantine: ''")
  expect(text).toContain("planner-diff-default-exclude: 'false'")
  expect(text).toContain("blocked-check: failure")
  // Every default exclusion is named where the caller reads it.
  for (const pattern of defaultExcludes()) expect(text, pattern).toContain(`\`${pattern}\``)
  // The claim that matters most: a retry is never a pass.
  expect(text).toMatch(/never (reported )?proven/)
})

// Run both workflow steps, intercepting only docker. Read the file from
// each actual --diff argument in the mounted workspace, as the CLI would.
function modelDiff(dir: string, job: 'plan' | 'judge', name: string): string {
  const source = pipeline.jobs[job]?.steps.find((entry) => entry.name === name)?.run
  if (!source) throw new Error('Missing workflow step: ' + name)
  const args = join(dir, job + '.args')
  execFileSync('bash', ['-c', 'docker() { printf "%s\\0" "$@" > "$ARGS"; }\n' + source], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, RUNNER_TEMP: dir, IMAGE_REF: 'fixture-image', ARGS: args,
      MODEL_KEY: 'test-only', MODEL_KEY_ENV: 'MODEL_TEST_KEY', NARE_PROVIDER: '', NARE_MODEL: '',
      NARE_STREAM: '', NARE_BASE_URL: '', NARE_CONTEXT_WINDOW: '', QARE_MAX_OUTPUT_TOKENS: '',
      QARE_VERIFY_BATCH_SIZE: '', QARE_VERIFIER_IMAGE_INPUT: '', QARE_PLAN_BATCH_SIZE: '', QARE_PLAN_CONCURRENCY: '',
      EXECUTE_RESULT: 'success', PROFILE: '.qa', JUDGE_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    },
  })
  const argv = readFileSync(args, 'utf8').split('\0')
  expect(argv[argv.indexOf('qare') + 1]).toBe(job)
  expect(argv.filter((arg) => arg === '--diff')).toHaveLength(1)
  const path = argv[argv.indexOf('--diff') + 1]!
  expect(path).toBe(job === 'plan' ? 'change-planner.diff' : 'qa-inputs/change-planner.diff')
  const diff = readFileSync(join(dir, path), 'utf8')
  console.log('qare', job, '--diff', path, diff.match(/^diff --git .+$/gm))
  return diff
}

test('only named lockfiles reach qare plan and qare judge through the same scrubbed diff, and explicit exclusions win', () => {
  const collect = step('collect', 'Read the linked issue and the diff')
  const start = collect.indexOf('git diff "${BASE_SHA}...${HEAD_SHA}" > change.diff')
  const end = collect.indexOf('echo "criteria=present"')
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  const dir = mkdtempSync(join(tmpdir(), 'qare-include-'))
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
    const commit = (message: string) => git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', message)
    git('init', '-q')
    writeFileSync(join(dir, 'Gemfile.lock'), 'old gem\n')
    writeFileSync(join(dir, 'go.sum'), 'retired module\n')
    git('add', '-A')
    commit('base')
    git('rm', '-q', 'go.sum')
    const paths = ['Gemfile.lock', 'lib/Gemfile.lock', 'app/uv.lock', 'app/yarn.lock', 'vendor/uv.lock', 'dist/a.min.js', 'yarn.lock/file', 'src/app.ts']
    for (const path of paths) {
      mkdirSync(join(dir, dirname(path)), { recursive: true })
      writeFileSync(join(dir, path), `new ${path}\nsecret: example-fixture\n`)
    }
    git('add', '-A', '-f')
    commit('head')
    const run = (include: string, exclude = '', defaults = 'true') => {
      execFileSync('bash', ['-eo', 'pipefail', '-c', collect.slice(start, end)], {
        cwd: dir,
        env: {
          PATH: process.env.PATH, BASE_SHA: 'HEAD~1', HEAD_SHA: 'HEAD',
          PLANNER_DIFF_INCLUDE_LOCKFILES: include, PLANNER_DIFF_EXCLUDE: exclude, PLANNER_DIFF_DEFAULT_EXCLUDE: defaults,
        },
        stdio: 'pipe',
      })
      const read = (file: string) => readFileSync(join(dir, file), 'utf8')
      const diff = read('change-planner.diff')
      expect(read('change.diff')).toBe(git('diff', 'HEAD~1...HEAD'))
      expect(diff).not.toContain('example-fixture')
      const excluded = JSON.parse(read('planner-diff-excluded.json')) as { paths: string[] }
      return { diff, excluded: excluded.paths }
    }
    const defaults = run('')
    expect(defaults.excluded).toEqual([...paths.slice(0, -1), 'go.sum'].sort())
    const root = run('Gemfile.lock', 'src/*')
    expect(root.diff.match(/^diff --git .+$/gm)).toEqual(['diff --git a/Gemfile.lock b/Gemfile.lock'])
    expect(root.excluded).toEqual([...paths.slice(1), 'go.sum'].sort())
    expect(root.diff).toContain('+new Gemfile.lock')
    expect(root.diff).toContain('+ [redacted]')
    mkdirSync(join(dir, 'qa-inputs'))
    for (const file of ['change.diff', 'change-planner.diff']) copyFileSync(join(dir, file), join(dir, 'qa-inputs', file))
    expect(modelDiff(dir, 'plan', 'Plan the QA run')).toBe(root.diff)
    expect(modelDiff(dir, 'judge', 'Judge the result')).toBe(root.diff)
    console.log('Full execution diff unchanged. Omitted by default:', defaults.excluded, 'Omitted with Gemfile.lock included and src/* excluded:', root.excluded)
    const { diff, excluded } = run('Gemfile.lock app/uv.lock go.sum vendor/uv.lock Gemfile.lock yarn.lock')
    expect(diff.match(/^diff --git /gm)).toHaveLength(4)
    expect(diff).toContain('-old gem')
    expect(diff).toContain('+new Gemfile.lock')
    expect(diff).toContain('+new app/uv.lock')
    expect(diff).toContain('-retired module')
    expect(diff).toContain('+new src/app.ts')
    expect(diff).toContain('+ [redacted]')
    expect(excluded).toEqual(['app/yarn.lock', 'dist/a.min.js', 'lib/Gemfile.lock', 'vendor/uv.lock', 'yarn.lock/file'])
    expect(run('Gemfile.lock app/uv.lock', 'Gemfile.lock app/*')).toEqual(defaults)
    expect(run('Gemfile.lock', 'app/*', 'false').diff.match(/^diff --git a\/Gemfile.lock /gm)).toHaveLength(1)
    for (const path of ['*.lock', '../Gemfile.lock', ':(glob)*/uv.lock', 'src/app.ts', 'app/./uv.lock', 'app//uv.lock']) {
      expect(() => run(path)).toThrow(/planner-diff-include-lockfiles/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a caller selects a reviewed target in exploration, planning and both execution lanes (#609)', () => {
  expect(inputs['companion-prs']).toMatchObject({ type: 'string', default: '' })
  expect(inputs['expected-dataset']).toMatchObject({ type: 'string', default: '' })
  expect(inputs['target-name']).toMatchObject({ type: 'string', default: '' })
  const steps = Object.values(pipeline.jobs).flatMap((job) => job.steps)
    .filter((step) => step.run?.includes('--target-name'))
  expect(steps).toHaveLength(4)
  for (const step of steps) {
    expect(step).toMatchObject({ env: { TARGET_NAME: '${{ inputs.target-name }}' } })
    const run = step.run!
    expect(run).not.toContain('${{ inputs.target-name }}')
    expect(run).toContain('target_args=()')
    expect(run).toContain('target_args=(--target-name "$TARGET_NAME")')
    if (run.includes('vm_run=')) {
      expect(step).toMatchObject({ env: { COMPANION_PRS: '${{ inputs.companion-prs }}' } })
      expect(run).not.toContain('${{ inputs.companion-prs }}')
      expect(run).toContain('target_args+=(--pairs "$COMPANION_PRS")')
      expect(step).toMatchObject({ env: { EXPECTED_DATASET: '${{ inputs.expected-dataset }}' } })
      expect(run).not.toContain('${{ inputs.expected-dataset }}')
      expect(run).toContain('target_args+=(--expected-dataset "$EXPECTED_DATASET")')
      expect(run).toMatch(/vm_run=\(qare run[^\n]+\n.*"\$\{target_args\[@\]\}".*--evidence evidence\)/)
      expect(run).toMatch(/qare run --plan plan.json \\\n[^]*?"\$\{target_args\[@\]\}"/)
      expect(run).toContain('qare boundary policy "${vm_run[@]:2}"')
    } else {
      expect(run).toMatch(/qare (?:explore boot|plan) [^]*?"\$\{target_args\[@\]\}"/)
    }
  }
})

test('disposable target fixtures go to both execute steps and the VM only', () => {
  expect(inputs['target-fixtures']).toMatchObject({ type: 'string', default: '' })
  const readers = Object.entries(pipeline.jobs).filter(([, job]) => JSON.stringify(job).includes('inputs.target-fixtures'))
  expect(readers.map(([name]) => name).sort()).toEqual(['execute', 'main_execute'])
  for (const [, job] of readers) {
    const steps = job.steps.filter(s => JSON.stringify(s).includes('inputs.target-fixtures'))
    expect(steps).toHaveLength(1)
    expect(steps[0]).toMatchObject({ env: { QARE_TARGET_FIXTURES: '${{ inputs.target-fixtures }}' } })
    expect(steps[0]?.run).toContain('vm_options+=("${fixture_env[@]}")')
    expect(steps[0]?.run).not.toContain('${{ inputs.target-fixtures }}')
  }
})
