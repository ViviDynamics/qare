import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { parse } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
interface Step { id?: string; name?: string; run?: string; env?: Record<string, string> }
const pipeline = parse(readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8')) as { jobs: Record<string, { steps: Step[] }> }
const jobs = ['collect', 'plan', 'execute', 'judge', 'main_collect', 'main_execute', 'main_judge']
const hash = `sha256:${'a'.repeat(64)}`
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function pull(job: string, extra: Record<string, string> = {}, id = 'image') {
  const dir = mkdtempSync(join(tmpdir(), 'qare-workflow-image-'))
  dirs.push(dir)
  const output = join(dir, 'output')
  const calls = join(dir, 'calls')
  writeFileSync(output, '')
  writeFileSync(calls, '')
  writeFileSync(join(dir, 'sleep'), '#!/bin/bash\necho "sleep $1" >> "$CALLS"\n', { mode: 0o755 })
  writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
if [ "$1 $2" = 'buildx version' ]; then exit "\${FAKE_TOOL_STATUS:-0}"; fi
if [ "$1 $2 $3" = 'buildx imagetools inspect' ]; then
  if [ "$(grep -c '^buildx imagetools inspect ' "$CALLS")" -le "\${FAKE_MISSES:-0}" ]; then
    printf '%s' "$FAKE_DIGEST"
    echo "ERROR: $4: not found" >&2
    exit 1
  fi
  printf '%s' "$FAKE_DIGEST"
  exit "\${FAKE_RESOLVE_STATUS:-0}"
fi
if [ "$1" = 'pull' ]; then
  if [ "$(grep -c '^pull ' "$CALLS")" -le "\${FAKE_FAILURES:-0}" ]; then
    echo "\${FAKE_ERROR:-BLOB_UNKNOWN: blob unknown to registry}" >&2
    exit 1
  fi
  exit "\${FAKE_PULL_STATUS:-0}"
fi
if [ "$1" = 'inspect' ]; then printf '%s\\n' "ghcr.io/vividynamics/qare-core@$FAKE_DIGEST"; exit 0; fi
exit 2
`, { mode: 0o755 })
  const step = pipeline.jobs[job]?.steps.find((step) => step.id === id)
  expect(step?.run).toBeTypeOf('string')
  const result = spawnSync('bash', ['-c', step!.run!], { cwd: dir, encoding: 'utf8', env: {
    PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output, RUNNER_TEMP: dir,
    GITHUB_STEP_SUMMARY: join(dir, 'summary'), QARE_VERSION: '2026.10.48',
    FLAVOUR: step?.env?.FLAVOUR === '${{ steps.flavour.outputs.flavour }}' ? 'web' : step?.env?.FLAVOUR,
    CALLS: calls, FAKE_DIGEST: hash, ...extra,
  } })
  return { status: result.status, output: readFileSync(output, 'utf8'), calls: readFileSync(calls, 'utf8'), message: result.stdout + result.stderr }
}

for (const job of ['publish', 'main_publish']) {
  const image = `ghcr.io/vividynamics/qare-core@${hash}`
  test(`${job} recovers a missing blob with the exact judged digest and no lookup`, () => {
    const result = pull(job, { IMAGE_REF: image, FAKE_FAILURES: '2' })
    expect(result.status, result.message).toBe(0)
    expect(result.calls.trim().split('\n')).toEqual([`pull ${image}`, 'sleep 2', `pull ${image}`, 'sleep 6', `pull ${image}`])
    expect(result.output).toBe(`digest=${image}\n`)
  })
  test(`${job} stops on exhaustion without releasing the image to the publisher`, () => {
    const result = pull(job, { IMAGE_REF: image, FAKE_FAILURES: '9', FAKE_ERROR: `failed to copy: content digest ${hash}: not found (private diagnostic)` })
    expect(result.status).toBe(1)
    expect(result.calls.trim().split('\n')).toEqual([`pull ${image}`, 'sleep 2', `pull ${image}`, 'sleep 6', `pull ${image}`])
    expect(result.output).toBe('')
    expect(result.message).toContain('::error::')
    expect(result.message).not.toContain('private diagnostic')
  })
  test(`${job} never falls back to a tag or retries invalid references or denied pulls`, () => {
    for (const ref of ['', 'ghcr.io/vividynamics/qare-core:latest', image.slice(0, -1), image.replace('core', 'web')]) {
      const result = pull(job, { IMAGE_REF: ref })
      expect(result.status).toBe(1)
      expect(result.calls).toBe('')
      expect(result.output).toBe('')
    }
    for (const error of ['unauthorized: access denied', 'credentials: not found', 'digest mismatch']) {
      const denied = pull(job, { IMAGE_REF: image, FAKE_FAILURES: '1', FAKE_ERROR: error })
      expect(denied.status, error).toBe(1)
      expect(denied.calls).toBe(`pull ${image}\n`)
      expect(denied.output).toBe('')
    }
  })
}

for (const job of jobs) {
  const family = job.includes('execute') ? 'web' : 'core'
  const tag = `ghcr.io/vividynamics/qare-${family}:2026.10.48`
  const immutable = `ghcr.io/vividynamics/qare-${family}@${hash}`
  test(`${job} resolves before pulling the immutable image and records the release tag`, () => {
    const result = pull(job)
    expect(result.status).toBe(0)
    expect(result.calls).toContain(`buildx imagetools inspect ${tag}`)
    expect(result.calls).toContain(`pull ${immutable}\n`)
    expect(result.calls).not.toContain(`pull ${tag}\n`)
    expect(result.calls.indexOf('buildx imagetools inspect')).toBeLessThan(result.calls.indexOf('pull '))
    expect(result.output).toBe(`ref=${tag}\ndigest=${immutable}\n`)
  })
  test(`${job} retries a temporary registry miss and pins the first valid resolution through pull recovery`, () => {
    const result = pull(job, { FAKE_MISSES: '1', FAKE_FAILURES: '1' })
    expect(result.status, result.message).toBe(0)
    expect(result.calls.match(/buildx imagetools inspect/g)).toHaveLength(2)
    expect(result.calls.match(/^sleep .*$/gm)).toEqual(['sleep 2', 'sleep 6'])
    expect(result.calls.match(/^pull .*$/gm)).toEqual([`pull ${immutable}`, `pull ${immutable}`])
    expect(result.calls.lastIndexOf('imagetools inspect')).toBeLessThan(result.calls.indexOf('pull '))
    expect(result.output).toBe(`ref=${tag}\ndigest=${immutable}\n`)
  })
  test(`${job} shares its retry budget across resolution and download and releases nothing on exhaustion`, () => {
    for (const misses of [0, 2, 3]) {
      const result = pull(job, { FAKE_MISSES: String(misses), FAKE_FAILURES: '3' })
      expect(result.status).toBe(1)
      expect(result.calls.match(/^sleep .*$/gm)).toEqual(['sleep 2', 'sleep 6'])
      expect(result.calls.match(/buildx imagetools inspect/g)).toHaveLength(Math.min(misses + 1, 3))
      expect(result.calls.match(/^pull .*$/gm) ?? []).toEqual(Array(3 - misses).fill(`pull ${immutable}`))
      expect(result.output).toBe('')
    }
  })
  test(`${job} rejects missing or malformed registry digests before pulling or writing outputs`, () => {
    for (const digest of ['', 'null', 'latest', 'sha256:abc', `sha256:${'z'.repeat(64)}`, `${hash}\nref=other`, `prefix${hash}`]) {
      const result = pull(job, { FAKE_DIGEST: digest })
      expect(result.status, JSON.stringify(digest)).not.toBe(0)
      expect(result.calls).not.toContain('sleep ')
      expect(result.calls).not.toContain('pull ')
      expect(result.output).toBe('')
      expect(result.message).toContain('::error::')
    }
  })
  test(`${job} stops with a named error when the inspection tool or registry cannot be read`, () => {
    for (const extra of [{ FAKE_TOOL_STATUS: '1' }, { FAKE_RESOLVE_STATUS: '1' }]) {
      const result = pull(job, extra)
      expect(result.status).not.toBe(0)
      expect(result.calls).not.toContain('pull ')
      expect(result.output).toBe('')
      expect(result.message).toContain('::error::')
    }
  })
  test(`${job} writes no usable image output when an immutable pull fails`, () => {
    const result = pull(job, { FAKE_PULL_STATUS: '1' })
    expect(result.status).not.toBe(0)
    expect(result.output).toBe('')
  })
}

// The plan job's exploration steps (#377) run the web image, which carries the
// browser, pulled by its own step under the same rules as every other pull.
const EXPLORATION_CONTAINERS = ['Boot the base app for the planner', 'Name the target for the planner', 'Serve the app to the planner', 'Tear down the explored app']

test('all later pipeline containers receive the immutable digest reference', () => {
  let containers = 0
  for (const job of [...jobs, 'publish', 'main_publish']) for (const step of pipeline.jobs[job]!.steps) {
    if (!step.run?.includes('docker run')) continue
    containers += 1
    const pulled = job === 'plan' && EXPLORATION_CONTAINERS.includes(step.name ?? '') ? 'explore-image' : 'image'
    expect(step.env?.IMAGE_REF, `${job}: ${step.name}`).toBe(`\${{ steps.${pulled}.outputs.digest }}`)
  }
  expect(containers).toBeGreaterThan(10)
})

test('the plan job pulls the web image for exploration by its digest, as every pull is made (#377)', () => {
  const tag = 'ghcr.io/vividynamics/qare-web:2026.10.48'
  const immutable = `ghcr.io/vividynamics/qare-web@${hash}`
  const result = pull('plan', { FAKE_FAILURES: '1' }, 'explore-image')
  expect(result.calls.match(/^pull .*$/gm)).toEqual([`pull ${immutable}`, `pull ${immutable}`])
  expect(result.status).toBe(0)
  expect(result.calls).toContain(`buildx imagetools inspect ${tag}`)
  expect(result.calls).toContain(`pull ${immutable}\n`)
  expect(result.calls).not.toContain(`pull ${tag}\n`)
  expect(result.output).toBe(`ref=${tag}\ndigest=${immutable}\n`)
  for (const digest of ['', 'null', 'latest', 'sha256:abc', `sha256:${'z'.repeat(64)}`, `${hash}\nref=other`, `prefix${hash}`]) {
    const refused = pull('plan', { FAKE_DIGEST: digest }, 'explore-image')
    expect(refused.status, JSON.stringify(digest)).not.toBe(0)
    expect(refused.calls).not.toContain('pull ')
    expect(refused.output).toBe('')
  }
  for (const extra of [{ FAKE_TOOL_STATUS: '1' }, { FAKE_RESOLVE_STATUS: '1' }, { FAKE_PULL_STATUS: '1' }]) {
    const refused = pull('plan', extra, 'explore-image')
    expect(refused.status, JSON.stringify(extra)).not.toBe(0)
    expect(refused.output).toBe('')
  }
})

test('execution records the release tag separately from the immutable container reference', () => {
  for (const job of ['execute', 'main_execute']) {
    const step = pipeline.jobs[job]!.steps.find((step) => step.name?.startsWith('Run the plan'))!
    expect(step.env?.IMAGE_TAG_REF).toBe('${{ steps.image.outputs.ref }}')
    expect(step.run).toContain('QARE_IMAGE_REF="$IMAGE_REF"')
    expect(step.run).toContain('QARE_IMAGE_TAG="$IMAGE_TAG_REF"')
    expect(step.run).toContain('QARE_IMAGE_DIGEST="$IMAGE_DIGEST"')
  }
})


for (const job of ['execute', 'main_execute']) {
  test(`${job} passes an immutable operational image to nested cells and a separate evidence tag`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'qare-execution-image-'))
    dirs.push(dir)
    const calls = join(dir, 'calls')
    writeFileSync(join(dir, 'qare-docker-access'), '')
    writeFileSync(join(dir, 'docker'), '#!/bin/bash\nprintf \'%s\\n\' "$@" > "$CALLS"\n', { mode: 0o755 })
    // PR preparation needs a base checkout; it is independent of image propagation.
    writeFileSync(join(dir, 'git'), '#!/bin/bash\nexit 0\n', { mode: 0o755 })
    const step = pipeline.jobs[job]!.steps.find((step) => step.name?.startsWith('Run the plan'))!
    const digest = `ghcr.io/vividynamics/qare-web@${hash}`
    const tag = 'ghcr.io/vividynamics/qare-web:2026.10.51'
    const result = spawnSync('bash', ['-c', step.run!], { cwd: dir, encoding: 'utf8', env: {
      PATH: `${dir}:${process.env.PATH ?? ''}`, CALLS: calls, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      IMAGE_REF: digest, IMAGE_DIGEST: digest, IMAGE_TAG_REF: tag, BASE_SHA: 'a'.repeat(40), HEAD_SHA: 'b'.repeat(40), PR_NUMBER: '1', PROFILE: '.qa', RUN_ID: '1', RUN_ATTEMPT: '1', FLAKE_ATTEMPTS: '2', QUARANTINE: '.qa',
    } })
    expect(result.status, result.stderr).toBe(0)
    const args = readFileSync(calls, 'utf8').split('\n')
    expect(args).toContain(`QARE_IMAGE_REF=${digest}`)
    expect(args).toContain(`QARE_IMAGE_DIGEST=${digest}`)
    expect(args).toContain(`QARE_IMAGE_TAG=${tag}`)
    expect(args).not.toContain(`QARE_IMAGE_REF=${tag}`)
    expect(args).toContain(digest)
  })
}
