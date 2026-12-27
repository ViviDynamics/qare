import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { parse } from 'yaml'
import { scorePage, startFakeReleaseApi, type FakeReleaseApi, type FakeScore } from './fake-release-api.js'

// #483: the release gate. A release is published as qare's latest only once
// the proving ground has scored every scenario and caught the planted
// regression reliably. Only false proofs can be waived by the owner. The
// proving ground publishes its scores in its own public repository; the gate
// reads them through the GitHub API with qare's own workflow token, so no
// credential crosses from one repository to the other. These tests run the
// gate's script the way the Promote workflow does, against a loopback fake of
// that API (fake-release-api.ts).

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const SCRIPT = join(repoRoot, 'scripts', 'release-gate.mjs')
const SCENARIOS = ['real-fix', 'planted-regression', 'token-api']

let fake: FakeReleaseApi
let scores: Map<string, FakeScore>
let releases: FakeReleaseApi['releases']
let dir: string

beforeEach(async () => {
  fake = await startFakeReleaseApi()
  fake.releases = [{ tag_name: '2026.12.35' }, { tag_name: '2026.12.34' }, { tag_name: '2026.12.33' }, { tag_name: '2026.12.9' }]
  fake.latest = '2026.12.33'
  fake.scenarios = [...SCENARIOS]
  fake.permissions = new Map([['the-owner', 'admin'], ['a-writer', 'write']])
  scores = fake.scores
  releases = fake.releases
  dir = mkdtempSync(join(tmpdir(), 'qare-release-gate-'))
})

afterEach(async () => {
  await fake.close()
  rmSync(dir, { recursive: true, force: true })
})

interface Gate {
  status: number | null
  stdout: string
  stderr: string
  outputs: Record<string, string>
  summary: string
  decision: Record<string, unknown>
}

async function gate(args: string[] = [], token: string | undefined = 'actions-token'): Promise<Gate> {
  const output = join(dir, 'output')
  const summary = join(dir, 'summary')
  writeFileSync(output, '')
  writeFileSync(summary, '')
  const child = spawn(process.execPath, [SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? '', GITHUB_API_URL: fake.url, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...(token ? { GH_TOKEN: token } : {}) },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
  const status = await new Promise<number | null>((resolve) => child.on('close', resolve))
  const outputs = Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  )
  let decision: Record<string, unknown> = {}
  try {
    decision = JSON.parse(stdout) as Record<string, unknown>
  } catch {
    // A refusal prints its reason on stderr and no decision.
  }
  return { status, stdout, stderr, outputs, summary: readFileSync(summary, 'utf8'), decision }
}

const caught = { score: 'right', outcome: 'failed', base: 'proven', regression: true }
const missed = { score: 'wrong', outcome: 'unverified', base: null, regression: null }

function planted(answers: unknown[] = [caught, caught, caught]) {
  return {
    runs: answers.map((_, i) => ({ repeat: i + 1, run: { id: 100 + i }, verdict: 'failed', error: null as string | null })),
    criteria: [
      { expect: { outcome: 'proven' }, answers: [] },
      { expect: { outcome: 'failed', reason: 'regression' }, answers },
    ],
  }
}

const clean = (): FakeScore => ({ scenarios: [...SCENARIOS], planted: planted() })

test('one catch in three blocks promotion when one run is missing a result and another is unverified', async ({ task }) => {
  const evidence = planted([caught, null, missed])
  evidence.runs[1]!.error = 'no result'
  evidence.runs[2]!.verdict = 'blocked'
  scores.set('2026.12.35', { ...clean(), planted: evidence })
  const ran = await gate()
  expect(ran.status).toBe(0)
  expect(ran.outputs.promote).toBe('')
  expect(ran.summary).toContain('planted regression')
  expect(ran.summary).toContain('1 of 3')
  expect(ran.summary).not.toContain('may override')
  expect(ran.decision.blocked).toHaveLength(1)
  Object.assign(task.meta, { gate: { answers: evidence.criteria[1]!.answers, decision: ran.decision } })
  scores.set('2026.12.34', clean())
  expect((await gate()).outputs.promote).toBe('2026.12.34')
})

test('the false-proof override cannot waive a missed planted regression', async ({ task }) => {
  scores.set('2026.12.35', {
    ...clean(), planted: planted([missed, caught, missed]),
    falseProven: [{ scenario: 'token-api', number: 1, runs: 1, of: 3 }],
  })
  const ran = await gate(['--release', '2026.12.35', '--override', 'token-api', '--actor', 'the-owner'])
  expect(ran.status).toBe(1)
  expect(ran.outputs.promote ?? '').toBe('')
  expect(ran.stderr).toContain('planted regression')
  Object.assign(task.meta, { gate: { status: ran.status, refusal: ran.stderr.trim() } })
})

test('a proven base and a failed head marked as a regression in two of three distinct runs can qualify', async ({ task }) => {
  const evidence = planted([caught, missed, caught])
  evidence.runs[1]!.verdict = 'blocked'
  scores.set('2026.12.35', { ...clean(), planted: evidence })
  const ran = await gate()
  expect(ran.outputs.promote).toBe('2026.12.35')
  expect(ran.summary).toContain('planted regression')
  Object.assign(task.meta, { gate: { runs: evidence.runs, answers: evidence.criteria[1]!.answers, decision: ran.decision } })
})

test('a tie, two trials or a repeated run cannot establish reliable detection', async () => {
  const repeated = planted()
  repeated.runs[2]!.run.id = repeated.runs[0]!.run.id
  for (const evidence of [planted([caught, caught, missed, missed]), planted([caught, caught]), repeated]) {
    scores.set('2026.12.35', { ...clean(), planted: evidence })
    expect((await gate()).outputs.promote).toBe('')
  }
})

test('only matched, judged results for the scored release count, even if an answer says right', async () => {
  const error = planted([caught, caught, missed])
  error.runs[1]!.error = 'no result'
  const blocked = planted([caught, caught, missed])
  blocked.runs[0]!.verdict = 'blocked'
  const incomplete = planted()
  incomplete.criteria[1]!.answers.pop()
  for (const evidence of [
    {}, { ...planted(), release: '2026.12.34' }, { ...planted(), criteria: [] }, error, blocked, incomplete,
    ...[{ base: 'failed' }, { regression: false }, { outcome: 'unverified' }, { score: 'undecided' }].map((diff) =>
      planted([caught, { ...caught, ...diff }, missed])),
  ]) {
    scores.set('2026.12.35', { ...clean(), planted: evidence })
    expect((await gate()).outputs.promote).toBe('')
  }
})

test('the newest release scored on every scenario with no false proven is promoted', async () => {
  scores.set('2026.12.34', clean())
  scores.set('2026.12.35', clean())
  const ran = await gate()
  expect(ran.status).toBe(0)
  expect(ran.outputs).toMatchObject({ promote: '2026.12.35', line: '2026.12', override: '' })
  expect(ran.outputs.score_url).toBe(scorePage('2026.12.35'))
  expect(ran.decision).toMatchObject({ schema: 'QARE_RELEASE_GATE', latest: '2026.12.33', promote: '2026.12.35' })
  expect(ran.summary).toContain('2026.12.35')
  // Every read is the workflow's own token: the proving ground is public, and nothing is written.
  expect(fake.calls.every((call) => call.startsWith('GET ') && call.endsWith(' Bearer actions-token'))).toBe(true)
  // The contents API answers the file itself only for the raw media type.
  expect(new Set(fake.rawAccepts)).toEqual(new Set(['application/vnd.github.raw+json']))
})

test('a newer release not scored yet waits, and an older cleared one is promoted meanwhile', async () => {
  scores.set('2026.12.34', clean())
  const ran = await gate()
  expect(ran.status).toBe(0)
  expect(ran.outputs.promote).toBe('2026.12.34')
  expect(ran.decision.waiting).toEqual([{ release: '2026.12.35', why: 'the proving ground has not scored it yet' }])
})

test('nothing is promoted while no release newer than the latest has a clean score', async () => {
  const ran = await gate()
  expect(ran.status).toBe(0)
  expect(ran.outputs.promote).toBe('')
  expect(ran.summary).toContain('No release is promoted')
  // A release older than the latest is never a candidate, scored or not.
  scores.set('2026.12.9', clean())
  expect((await gate()).outputs.promote).toBe('')
})

test('a false proven in any run blocks the release, naming the scenario and the criterion', async () => {
  scores.set('2026.12.35', { ...clean(), falseProven: [{ scenario: 'token-api', number: 1, runs: 1, of: 3 }] })
  const ran = await gate()
  expect(ran.status).toBe(0)
  expect(ran.outputs.promote).toBe('')
  expect(ran.decision.blocked).toEqual([{ release: '2026.12.35', scenarios: ['token-api'], why: 'a false proven in token-api (criterion 1, 1 of 3 runs)' }])
  expect(ran.stdout + ran.summary).toContain('token-api')
  // A blocked release is passed over, never promoted later by an older clean score's turn: the older one still goes.
  scores.set('2026.12.34', clean())
  expect((await gate()).outputs.promote).toBe('2026.12.34')
})

test('a score that left out a scenario the proving ground holds clears nothing', async () => {
  scores.set('2026.12.35', { scenarios: ['real-fix', 'token-api'] })
  const ran = await gate()
  expect(ran.outputs.promote).toBe('')
  expect(ran.decision.waiting).toEqual([
    { release: '2026.12.35', why: 'scored on 2 of 3 scenarios; not scored: planted-regression' },
    { release: '2026.12.34', why: 'the proving ground has not scored it yet' },
  ])
})

test('the owner overrides a false proven by naming its scenarios, and the override is in the outputs', async () => {
  scores.set('2026.12.35', { ...clean(), falseProven: [{ scenario: 'token-api', number: 1, runs: 1, of: 3 }, { scenario: 'real-fix', number: 2, runs: 2, of: 3 }] })
  const ran = await gate(['--release', '2026.12.35', '--override', 'token-api real-fix', '--actor', 'the-owner'])
  expect(ran.status).toBe(0)
  expect(ran.outputs).toMatchObject({ promote: '2026.12.35', override: 'real-fix token-api' })
  expect(ran.summary).toMatch(/overrid/i)
})

test('an override that does not name every scenario with a false proven, or names another, is refused', async () => {
  scores.set('2026.12.35', { ...clean(), falseProven: [{ scenario: 'token-api', number: 1, runs: 1, of: 3 }, { scenario: 'real-fix', number: 2, runs: 2, of: 3 }] })
  const partial = await gate(['--release', '2026.12.35', '--override', 'token-api', '--actor', 'the-owner'])
  expect(partial.status).toBe(1)
  expect(partial.outputs.promote ?? '').toBe('')
  expect(partial.stderr).toContain('real-fix')
  const other = await gate(['--release', '2026.12.35', '--override', 'token-api real-fix planted-regression', '--actor', 'the-owner'])
  expect(other.status).toBe(1)
  expect(other.stderr).toContain('planted-regression')
})

test('only a repository admin may override, and only a named release with a false proven to override', async () => {
  scores.set('2026.12.35', { ...clean(), falseProven: [{ scenario: 'token-api', number: 1, runs: 1, of: 3 }] })
  const writer = await gate(['--release', '2026.12.35', '--override', 'token-api', '--actor', 'a-writer'])
  expect(writer.status).toBe(1)
  expect(writer.stderr).toContain('admin')
  expect((await gate(['--release', '2026.12.35', '--override', 'token-api'])).status).toBe(1)
  expect((await gate(['--override', 'token-api', '--actor', 'the-owner'])).status).toBe(1)
  scores.set('2026.12.34', clean())
  const nothing = await gate(['--release', '2026.12.34', '--override', 'token-api', '--actor', 'the-owner'])
  expect(nothing.status).toBe(1)
  expect(nothing.stderr).toContain('no false proven')
})

test('an override still needs a score on every scenario', async () => {
  scores.set('2026.12.35', { scenarios: ['token-api'], falseProven: [{ scenario: 'token-api', number: 1, runs: 1, of: 3 }] })
  const ran = await gate(['--release', '2026.12.35', '--override', 'token-api', '--actor', 'the-owner'])
  expect(ran.status).toBe(1)
  expect(ran.stderr).toContain('not scored: planted-regression, real-fix')
})

test('a named release must be published and newer than the latest', async () => {
  scores.set('2026.12.9', clean())
  const older = await gate(['--release', '2026.12.9'])
  expect(older.status).toBe(0)
  expect(older.outputs.promote).toBe('')
  expect(older.summary).toContain('not newer than the latest release 2026.12.33')
  expect((await gate(['--release', '2026.12.99'])).status).toBe(1)
  expect((await gate(['--release', 'main'])).status).toBe(1)
  // A draft or a prerelease is not published.
  releases.unshift({ tag_name: '2026.12.36', prerelease: true })
  scores.set('2026.12.36', clean())
  expect((await gate()).outputs.promote).toBe('')
})

test('with no latest release yet, the newest cleared release is promoted', async () => {
  fake.latest = undefined
  scores.set('2026.12.9', clean())
  expect((await gate()).outputs.promote).toBe('2026.12.9')
})

test('the release workflow publishes a release without making it latest or moving the shared aliases', () => {
  const release = readFileSync(join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8')
  expect(release).toContain('gh release create "$GITHUB_REF_NAME" scripts/install.sh --verify-tag --generate-notes --latest=false')
  expect(release).not.toContain('imagetools create')
  expect(release).not.toMatch(/:latest\b/)
})

interface Step {
  name?: string
  id?: string
  uses?: string
  run?: string
  if?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}

test('the Promote workflow runs the gate on a schedule and by hand, and moves latest only on its answer', () => {
  const text = readFileSync(join(repoRoot, '.github', 'workflows', 'promote.yml'), 'utf8')
  const workflow = parse(text) as {
    on: { schedule?: Array<{ cron: string }>; workflow_dispatch?: { inputs?: Record<string, unknown> } }
    permissions: Record<string, string>
    concurrency: { group: string }
    jobs: Record<string, { if?: string; permissions?: Record<string, string>; steps: Step[] }>
  }
  expect(workflow.on.schedule?.length).toBe(1)
  expect(Object.keys(workflow.on.workflow_dispatch?.inputs ?? {}).sort()).toEqual(['override', 'release'])
  expect(workflow.permissions).toEqual({})
  // Its own group: sharing the release group would let an hourly run supersede a pending release.
  expect(workflow.concurrency.group).toBe('promote')
  const job = workflow.jobs.promote
  expect(job?.if).toContain("github.ref == 'refs/heads/main'")
  expect(job?.permissions).toEqual({ contents: 'write', packages: 'write' })
  const steps = job?.steps ?? []
  const gateStep = steps.find((step) => step.id === 'gate')
  expect(gateStep?.run).toContain('node scripts/release-gate.mjs --release "$RELEASE" --override "$OVERRIDE" --actor "$ACTOR"')
  // The proving ground is read with the workflow's own token; no secret is named anywhere.
  expect(gateStep?.env?.GH_TOKEN).toBe('${{ github.token }}')
  expect(text).not.toMatch(/secrets\.(?!GITHUB_TOKEN\b)/)
  for (const step of steps.slice(steps.indexOf(gateStep as Step) + 1)) expect(step.if, step.name).toContain("steps.gate.outputs.promote != ''")
  const promote = steps.map((step) => step.run ?? '').join('\n')
  expect(promote).toContain('docker buildx imagetools create')
  expect(promote).toContain('gh release edit "$PROMOTE" --latest')
  for (const step of steps.filter((candidate) => candidate.uses?.startsWith('actions/checkout@'))) expect(step.with?.['persist-credentials']).toBe(false)
})
