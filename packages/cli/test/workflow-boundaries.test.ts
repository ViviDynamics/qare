import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { parse } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
interface Step { name?: string; run?: string; id?: string; uses?: string; with?: { name?: string; path?: string } }
const pipeline = parse(readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8')) as { jobs: Record<string, { steps: Step[] }> }
const dirs: string[] = []
function temporary(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
function fixture(): string {
  const dir = temporary('qare-workflow-boundary-')
  mkdirSync(join(dir, '.qare-pipeline'), { recursive: true })
  mkdirSync(join(dir, 'evidence'), { recursive: true })
  return dir
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function script(job: string, name: string): string {
  const step = pipeline.jobs[job]?.steps.find((step) => step.name === name)
  expect(step?.run, `${job}: ${name}`).toBeTypeOf('string')
  return step!.run!
}
function run(dir: string, source: string, env: Record<string, string> = {}): { status: number | null; output: string } {
  const output = join(dir, 'output')
  writeFileSync(output, '')
  const result = spawnSync('bash', ['-c', source], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(dir, 'summary'), ...env }, encoding: 'utf8' })
  return { status: result.status, output: readFileSync(output, 'utf8') }
}

// The version step asks GitHub which releases are published and which of them
// the pinned revision contains (#360). A fake curl answers from the
// environment: FAKE_RELEASES lists the published tags, FAKE_DRAFTS tags that
// are drafts, FAKE_CONTAINED the ones the pinned revision contains,
// FAKE_IDENTICAL the one it is, and FAKE_API_FAIL refuses.
const FAKE_CURL = `#!/usr/bin/env bash
url="\${*: -1}"
printf '%s\\n' "$url" >> "$FAKE_API_LOG"
[ "\${FAKE_API_FAIL:-}" = 1 ] && exit 22
case "$url" in
  "$GITHUB_API_URL"/repos/ViviDynamics/qare/releases*)
    sep=''; printf '['
    for tag in \${FAKE_RELEASES:-}; do printf '%s{"tag_name":"%s","draft":false,"prerelease":false}' "$sep" "$tag"; sep=,; done
    for tag in \${FAKE_DRAFTS:-}; do printf '%s{"tag_name":"%s","draft":true,"prerelease":false}' "$sep" "$tag"; sep=,; done
    printf ']' ;;
  "$GITHUB_API_URL"/repos/ViviDynamics/qare/compare/*)
    spec="\${url#"$GITHUB_API_URL"/repos/ViviDynamics/qare/compare/}"
    tag="\${spec%%...*}"
    if [ "$tag" = "\${FAKE_IDENTICAL:-}" ]; then echo '{"status":"identical"}'
    elif printf '%s\\n' \${FAKE_CONTAINED:-} | grep -qx -- "$tag"; then echo '{"status":"ahead"}'
    else echo '{"status":"behind"}'; fi ;;
  *) exit 22 ;;
esac
`
function versionFixture(): { dir: string; sha: string; env: Record<string, string> } {
  const dir = fixture()
  const pinned = join(dir, '.qare-pipeline')
  const git = (...args: string[]): string => spawnSync('git', ['-C', pinned, ...args], { encoding: 'utf8' }).stdout.trim()
  git('init', '-q')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'pinned')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'curl'), FAKE_CURL, { mode: 0o755 })
  return { dir, sha: git('rev-parse', 'HEAD'), env: { PATH: `${bin}:${process.env.PATH ?? ''}`, FAKE_API_LOG: join(dir, 'api.log'), GITHUB_API_URL: 'fake-api.invalid', GH_TOKEN: 'job-token', FAKE_RELEASES: '' } }
}
function summary(dir: string): string {
  try { return readFileSync(join(dir, 'summary'), 'utf8') } catch { return '' }
}

for (const job of ['collect', 'main_collect']) {
  test(`${job} rejects malformed manifest versions before writing outputs`, () => {
    const { dir, env } = versionFixture()
    const source = script(job, 'Read the version of the pinned qare')
    for (const version of ['', '2026.10.47\nextra=value', '2026.10.47\n', 'latest', 47, null, { version: '2026.10.47' }]) {
      writeFileSync(join(dir, '.qare-pipeline/package.json'), JSON.stringify({ version }))
      const result = run(dir, source, { ...env, QARE_REF: 'main' })
      expect(result.status, JSON.stringify(version)).not.toBe(0)
      expect(result.output, JSON.stringify(version)).toBe('')
    }
  })
  test(`${job} rejects unreadable or multiple manifest documents`, () => {
    const { dir, env } = versionFixture()
    const source = script(job, 'Read the version of the pinned qare')
    for (const manifest of ['', 'not json', '{"version":"2026.10.47"}\n{"version":"2026.10.46"}']) {
      writeFileSync(join(dir, '.qare-pipeline/package.json'), manifest)
      expect(run(dir, source, { ...env, QARE_REF: 'main' })).toEqual({ status: 1, output: '' })
    }
    rmSync(join(dir, '.qare-pipeline/package.json'))
    expect(run(dir, source, { ...env, QARE_REF: 'main' })).toEqual({ status: 1, output: '' })
  })
  test(`${job} accepts a release ref, or the pinned manifest version when no published release is contained, as one line`, () => {
    const { dir, env } = versionFixture()
    writeFileSync(join(dir, '.qare-pipeline/package.json'), JSON.stringify({ version: '2026.10.46' }))
    const source = script(job, 'Read the version of the pinned qare')
    expect(run(dir, source, { ...env, QARE_REF: '2026.10.47' })).toEqual({ status: 0, output: 'version=2026.10.47\n' })
    expect(run(dir, source, { ...env, QARE_REF: 'main' })).toEqual({ status: 0, output: 'version=2026.10.46\n' })
  })
  test(`${job} runs a revision with the newest published release it contains, not the version main's manifest was last stamped with`, () => {
    const { dir, sha, env } = versionFixture()
    writeFileSync(join(dir, '.qare-pipeline/package.json'), JSON.stringify({ version: '2026.10.53' }))
    const source = script(job, 'Read the version of the pinned qare')
    const releases = '2026.10.53\n2026.11.10\n2026.11.9\n2026.11.2\n'
    expect(run(dir, source, { ...env, QARE_REF: sha, FAKE_RELEASES: releases, FAKE_CONTAINED: '2026.10.53 2026.11.2 2026.11.9' }))
      .toEqual({ status: 0, output: 'version=2026.11.9\n' })
    // Newest first, by number rather than by text, and each compared with the pinned revision.
    const asked = readFileSync(env.FAKE_API_LOG!, 'utf8').split('\n').filter((line) => line.includes('/compare/'))
    expect(asked).toEqual([`fake-api.invalid/repos/ViviDynamics/qare/compare/2026.11.10...${sha}`, `fake-api.invalid/repos/ViviDynamics/qare/compare/2026.11.9...${sha}`])
    expect(summary(dir)).toContain('qare 2026.11.9, older than the latest release 2026.11.10')
  })
  test(`${job} says nothing is stale when the pinned revision is the latest release`, () => {
    const { dir, sha, env } = versionFixture()
    writeFileSync(join(dir, '.qare-pipeline/package.json'), JSON.stringify({ version: '2026.10.53' }))
    const source = script(job, 'Read the version of the pinned qare')
    expect(run(dir, source, { ...env, QARE_REF: sha, FAKE_RELEASES: '2026.11.3\n2026.11.2\n', FAKE_DRAFTS: '2026.11.4', FAKE_IDENTICAL: '2026.11.3' }))
      .toEqual({ status: 0, output: 'version=2026.11.3\n' })
    expect(summary(dir)).toContain('qare 2026.11.3')
    expect(summary(dir)).not.toContain('older than')
  })
  test(`${job} reads the latest release even when the writer outlives the first line`, () => {
    const { dir, sha, env } = versionFixture()
    const source = script(job, 'Read the version of the pinned qare')
    // Blank lines leave the tags unchanged. Write more than a pipe can hold
    // so a reader that exits after one line reliably breaks the writer (#583).
    const writer = `
printf() {
  builtin printf "$@"
  if [[ $# == 2 && "$2" == "$FAKE_RELEASES" ]]; then
    builtin printf '%1048576s' '' | tr ' ' '\\n'
  fi
}
`
    expect(source).toContain('set -euo pipefail')
    expect(run(dir, writer + source, {
      ...env, QARE_REF: sha, FAKE_RELEASES: '2026.11.3\n2026.11.2', FAKE_DRAFTS: '2026.11.4', FAKE_IDENTICAL: '2026.11.3',
    })).toEqual({ status: 0, output: 'version=2026.11.3\n' })
    expect(summary(dir)).toContain('qare 2026.11.3')
    expect(summary(dir)).not.toContain('older than')
  })
  test.each([20, 21])(`${job} compares only the newest 20 releases with a match at position %i`, (position) => {
    const { dir, sha, env } = versionFixture()
    writeFileSync(join(dir, '.qare-pipeline/package.json'), JSON.stringify({ version: '2026.10.53' }))
    const source = script(job, 'Read the version of the pinned qare')
    const releases = Array.from({ length: 100 }, (_, i) => `2026.11.${i + 1}`)
    const expected = position === 20 ? '2026.11.81' : '2026.10.53'
    expect(run(dir, source, { ...env, QARE_REF: sha, FAKE_RELEASES: releases.join('\n'), FAKE_CONTAINED: releases[100 - position] }))
      .toEqual({ status: 0, output: `version=${expected}\n` })
    const asked = readFileSync(env.FAKE_API_LOG!, 'utf8').split('\n').filter((line) => line.includes('/compare/'))
    expect(asked).toEqual(releases.slice(-20).reverse().map((tag) => `fake-api.invalid/repos/ViviDynamics/qare/compare/${tag}...${sha}`))
    expect(summary(dir)).toContain(`qare ${expected}, older than the latest release 2026.11.100`)
  })
  test(`${job} names a pinned release older than the latest one`, () => {
    const { dir, env } = versionFixture()
    const source = script(job, 'Read the version of the pinned qare')
    expect(run(dir, source, { ...env, QARE_REF: '2026.11.2', FAKE_RELEASES: '2026.11.3\n2026.11.2\n' }))
      .toEqual({ status: 0, output: 'version=2026.11.2\n' })
    expect(summary(dir)).toContain('qare 2026.11.2, older than the latest release 2026.11.3')
  })
  test(`${job} ignores release tags that are not CalVer, so none reaches the output`, () => {
    const { dir, sha, env } = versionFixture()
    writeFileSync(join(dir, '.qare-pipeline/package.json'), JSON.stringify({ version: '2026.10.53' }))
    const source = script(job, 'Read the version of the pinned qare')
    const releases = 'latest\nv2026.12.0\n2026.12.0-rc.1\n2026.11.3\n'
    expect(run(dir, source, { ...env, QARE_REF: sha, FAKE_RELEASES: releases, FAKE_CONTAINED: 'latest v2026.12.0 2026.12.0-rc.1 2026.11.3' }))
      .toEqual({ status: 0, output: 'version=2026.11.3\n' })
    expect(summary(dir)).not.toContain('older than')
  })
  test(`${job} falls back to the manifest version and says so when the releases cannot be read`, () => {
    const { dir, sha, env } = versionFixture()
    writeFileSync(join(dir, '.qare-pipeline/package.json'), JSON.stringify({ version: '2026.10.53' }))
    const source = script(job, 'Read the version of the pinned qare')
    expect(run(dir, source, { ...env, QARE_REF: sha, FAKE_API_FAIL: '1' })).toEqual({ status: 0, output: 'version=2026.10.53\n' })
    expect(summary(dir)).toContain('could not read the published releases')
    expect(summary(dir)).toContain('qare 2026.10.53')
  })
}

for (const job of ['execute', 'judge', 'main_execute', 'main_judge']) {
  const name = job.includes('execute') ? 'Read the recorded verdict' : 'Read the executed verdict'
  test(`${job} rejects unknown, malformed and missing verdicts before writing outputs`, () => {
    const dir = fixture()
    const source = script(job, name)
    for (const verdict of ['', 'passed\nextra=value', 'passed\n', 'unknown', null, 0, ['passed'], { verdict: 'passed' }]) {
      writeFileSync(join(dir, 'evidence/result.json'), JSON.stringify({ verdict }))
      const result = run(dir, source)
      expect(result.status, JSON.stringify(verdict)).not.toBe(0)
      expect(result.output, JSON.stringify(verdict)).toBe('')
    }
    for (const document of ['', 'not json', '{"verdict":"passed"}\n{"verdict":"blocked"}']) {
      writeFileSync(join(dir, 'evidence/result.json'), document)
      const result = run(dir, source)
      expect(result.status).not.toBe(0)
      expect(result.output).toBe('')
    }
    rmSync(join(dir, 'evidence/result.json'))
    expect(run(dir, source).status).not.toBe(0)
  })
  test(`${job} writes each supported verdict as one output line`, () => {
    const dir = fixture()
    const source = script(job, name)
    for (const verdict of ['passed', 'failed', 'blocked', 'refused', 'waived']) {
      writeFileSync(join(dir, 'evidence/result.json'), JSON.stringify({ verdict }))
      expect(run(dir, source)).toEqual({ status: 0, output: `verdict=${verdict}\n` })
    }
  })
}

for (const job of ['judge', 'main_judge']) {
  test(`${job} keeps each input download in its own directory away from trusted scripts`, () => {
    const dir = fixture()
    const trusted = join(dir, '.qare-pipeline/owned-script')
    writeFileSync(trusted, 'trusted')
    const downloads = pipeline.jobs[job]!.steps.filter((step) => step.uses?.startsWith('actions/download-artifact@') === true)
    expect(downloads.length).toBeGreaterThan(1)
    const destinations = new Set<string>()
    for (const step of downloads) {
      const destination = step.with?.path
      let target: string
      if (step.name === 'Download only the judge settings') {
        // The numeric policy is outside the checkout, in a directory for
        // this attempt alone. No other input may use a dynamic path.
        expect(destination).toBe('${{ runner.temp }}/qare-judge-${{ github.run_id }}-${{ github.run_attempt }}')
        const runnerTemp = temporary('qare-runner-temp-')
        target = destination!.replace('${{ runner.temp }}', runnerTemp)
          .replace('${{ github.run_id }}', '123').replace('${{ github.run_attempt }}', '2')
        expect(target).toBe(join(runnerTemp, 'qare-judge-123-2'))
      } else {
        expect(destination, step.with?.name).toMatch(/^[a-z][a-z-]+$/)
        target = join(dir, destination!)
      }
      expect(destination).not.toBe('.qare-pipeline')
      expect(destinations.has(destination!)).toBe(false)
      destinations.add(destination!)
      // Simulate a file with the same relative name as the pinned trusted script.
      const artifactFile = join(target, '.qare-pipeline/owned-script')
      mkdirSync(dirname(artifactFile), { recursive: true })
      writeFileSync(artifactFile, 'artifact data')
      expect(readFileSync(trusted, 'utf8')).toBe('trusted')
    }
  })
}

for (const job of ['judge', 'main_judge']) {
  test(`${job} reads the isolated plan and diff and passes the execute result without forwarding GitHub credentials`, () => {
    const dir = fixture()
    const plan = job === 'judge' ? 'qa-plan/plan.json' : 'qa-inputs/plan.json'
    mkdirSync(join(dir, dirname(plan)), { recursive: true })
    mkdirSync(join(dir, 'qa-inputs'), { recursive: true })
    writeFileSync(join(dir, plan), '{}')
    writeFileSync(join(dir, 'qa-inputs/change.diff'), '')
    writeFileSync(join(dir, 'qa-inputs/change-planner.diff'), '')
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'docker'), `#!/bin/bash
set -euo pipefail
printf '%s\\0' "$@" > "$QARE_ARGS_FILE"
previous=''
for argument in "$@"; do
  if [[ "$previous" == --env-file ]]; then
    [[ "$(cat "$argument")" == 'MODEL_TEST_KEY=test-only' ]] || exit 67
  fi
  if [[ "$previous" == --plan || "$previous" == --diff ]]; then
    [[ -f "$argument" ]] || exit 66
  fi
  previous="$argument"
done
`, { mode: 0o755 })
    const argsFile = join(dir, 'docker-args')
    const result = run(dir, script(job, job === 'judge' ? 'Judge the result' : 'Judge the result on main'), {
      PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: dir, IMAGE_REF: 'fixture-image',
      MODEL_KEY: 'test-only', MODEL_KEY_ENV: 'MODEL_TEST_KEY', NARE_PROVIDER: '', NARE_MODEL: '',
      NARE_STREAM: '', NARE_BASE_URL: '', NARE_CONTEXT_WINDOW: '', QARE_MAX_OUTPUT_TOKENS: '', QARE_VERIFY_BATCH_SIZE: '', QARE_VERIFIER_IMAGE_INPUT: '',
      GITHUB_TOKEN: 'fixture-identity', GH_TOKEN: 'fixture-identity', EXECUTE_RESULT: 'failure', PROFILE: '.qa', QARE_ARGS_FILE: argsFile, JUDGE_OUTPUT: temporary('qare-judge-output-'),
    })
    expect(result.status).toBe(0)
    const args = readFileSync(argsFile, 'utf8').split('\0')
    expect(args[args.indexOf('--plan') + 1]).toBe(plan)
    expect(args[args.indexOf('--execute-result') + 1]).toBe('failure')
    expect(args.join(' ')).not.toMatch(/GITHUB_TOKEN|GH_TOKEN|fixture-identity|test-only/)
    expect(args).toContain('--env-file')
    expect(existsSync(args[args.indexOf('--env-file') + 1]!)).toBe(false)
    if (job === 'judge') expect(args[args.indexOf('--diff') + 1]).toBe('qa-inputs/change-planner.diff')
    expect(readFileSync(join(dir, plan), 'utf8')).toBe('{}')
  })
}

// #391: a window nare cannot use stops the step by name before the container
// that asks the model starts, and a usable one crosses into it.
const MODEL_STEPS = [['plan', 'Plan the QA run'], ['judge', 'Judge the result'], ['main_judge', 'Judge the result on main']] as const
function modelStepEnv(dir: string, window: string): Record<string, string> {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'docker'), `#!/bin/bash\nprintf '%s\\0' "$@" > "$QARE_ARGS_FILE"\n`, { mode: 0o755 })
  for (const file of ['change.diff', 'change-planner.diff', 'qa-inputs/change.diff', 'qa-inputs/change-planner.diff', 'qa-plan/plan.json', 'qa-inputs/plan.json']) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), file.endsWith('.json') ? '{}' : '')
  }
  return {
    PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: dir, IMAGE_REF: 'fixture-image',
    MODEL_KEY: 'test-only', MODEL_KEY_ENV: 'MODEL_TEST_KEY', NARE_PROVIDER: '', NARE_MODEL: '',
    NARE_STREAM: '', NARE_BASE_URL: '', NARE_CONTEXT_WINDOW: window, QARE_MAX_OUTPUT_TOKENS: '',
    QARE_VERIFY_BATCH_SIZE: '', QARE_VERIFIER_IMAGE_INPUT: '', QARE_PLAN_BATCH_SIZE: '', QARE_PLAN_CONCURRENCY: '',
    EXECUTE_RESULT: 'success', PROFILE: '.qa', QARE_ARGS_FILE: join(dir, 'docker-args'), JUDGE_OUTPUT: temporary('qare-judge-output-'),
  }
}
for (const [job, name] of MODEL_STEPS) {
  test(`${job} refuses a context window that is not a whole number above zero, before any model call`, () => {
    for (const window of ['abc', '0', '-5', '12.5', '8k', ' 200000', '200000\n']) {
      const dir = fixture()
      const result = run(dir, script(job, name), modelStepEnv(dir, window))
      expect(result.status, JSON.stringify(window)).not.toBe(0)
      expect(existsSync(join(dir, 'docker-args')), `${JSON.stringify(window)}: docker must not start`).toBe(false)
      expect(summary(dir), JSON.stringify(window)).toContain('nare-context-window must be a whole number of tokens above zero')
    }
  })
  test(`${job} hands a set context window to the container under the name nare reads, and an empty one not at all`, () => {
    const set = fixture()
    expect(run(set, script(job, name), modelStepEnv(set, '200000')).status).toBe(0)
    const args = readFileSync(join(set, 'docker-args'), 'utf8').split('\0')
    expect(args[args.indexOf('NARE_CONTEXT_WINDOW') - 1]).toBe('-e')
    const unset = fixture()
    expect(run(unset, script(job, name), modelStepEnv(unset, '')).status).toBe(0)
    expect(readFileSync(join(unset, 'docker-args'), 'utf8').split('\0')).not.toContain('NARE_CONTEXT_WINDOW')
  })
}
