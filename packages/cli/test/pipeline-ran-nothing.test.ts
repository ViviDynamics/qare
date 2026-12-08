import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { parse } from 'yaml'

// #529: a check that ran nothing, by the exit its declared command names, is
// unverified with a reason that starts "the check ran nothing". The execute
// step counts it with the planning gaps (#64): a blocked run made only of
// those ends green, and every such criterion gets a warning annotation that
// names it and says why. A failure still ends red. The step's own script runs
// here with docker stubbed; it needs the bash a runner has (mapfile) and jq,
// which qare's own unit-test check has from the build it runs (#548).

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
interface Step { name?: string; run?: string }
const workflow = parse(readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8')) as { jobs: Record<string, { steps: Step[] }> }
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const RAN_NOTHING = 'the check ran nothing: it exited 77, which its declared command names as running nothing, and said: unit-test: no test ran, so this proves nothing: no build of the workspace'

function runPlan(result: unknown, code: number) {
  const dir = mkdtempSync(join(tmpdir(), 'qare-ran-nothing-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'qare-docker-access'), '')
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result))
  // docker stands in for the run: it writes the result and exits as qare run would.
  writeFileSync(join(dir, 'docker'), `#!/bin/bash\nmkdir -p evidence\ncp "${join(dir, 'result.json')}" evidence/result.json\nexit ${code}\n`, { mode: 0o755 })
  writeFileSync(join(dir, 'git'), '#!/bin/bash\nif [ "$1" = worktree ]; then mkdir -p "$4"; fi\nexit 0\n', { mode: 0o755 })
  mkdirSync(join(dir, '.qa'))
  const run = workflow.jobs.execute!.steps.find((candidate) => candidate.name === 'Run the plan')!.run!
  const ran = spawnSync('bash', ['-c', run], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH ?? ''}`, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      IMAGE_REF: 'image', IMAGE_DIGEST: 'image', IMAGE_TAG_REF: 'tag', BASE_SHA: 'a'.repeat(40), HEAD_SHA: 'b'.repeat(40),
      PR_NUMBER: '1', PROFILE: '.qa', FLAKE_ATTEMPTS: '1', QUARANTINE: '',
    },
  })
  const warnings = ran.stdout.split('\n').filter((line) => line.startsWith('::warning'))
  return { status: ran.status, warnings, stderr: ran.stderr }
}

const blocked = (...criteria: Array<{ id: string; outcome: string; reason?: string }>) => ({ schemaVersion: '1', verdict: 'blocked', criteria })

test('a blocked run whose only unverified criterion ran nothing ends green, with a warning naming it and why (#529)', () => {
  const ran = runPlan(blocked({ id: 'c-unit', outcome: 'unverified', reason: RAN_NOTHING }, { id: 'c-ok', outcome: 'proven' }), 2)
  expect(ran.status, ran.stderr).toBe(0)
  expect(ran.warnings).toEqual([`::warning title=QARE check ran nothing::criterion c-unit: ${RAN_NOTHING}`])
})

test('ran nothing counts with the planning gaps: together they still end green, and only ran nothing is warned of (#529)', () => {
  const ran = runPlan(
    blocked(
      { id: 'c-unit', outcome: 'unverified', reason: RAN_NOTHING },
      { id: 'c-plan', outcome: 'unverified', reason: 'the planner could not plan it: no declared command runs this' },
    ),
    2,
  )
  expect(ran.status, ran.stderr).toBe(0)
  expect(ran.warnings).toHaveLength(1)
  expect(ran.warnings[0]).toContain('criterion c-unit: ')
})

test("a criterion outside a pull request's reach is a planning gap to the execute step: the run ends green, and no warning is printed for it (#546)", () => {
  const ran = runPlan(
    blocked(
      { id: 'c-ci', outcome: 'unverified', reason: "the planner could not plan it (outside a pull request's reach: ci): only a hosted runner boots the guest" },
      { id: 'c-ok', outcome: 'proven' },
    ),
    2,
  )
  expect(ran.status, ran.stderr).toBe(0)
  expect(ran.warnings).toEqual([])
})

test("the execute step's shell reads result.json with the jq on PATH, which qare's own unit-test check carries in its build (#548)", () => {
  // In the command cell the build's static jq is first on PATH; one that is missing is a stand-in that fails, and this test with it.
  const jq = spawnSync('jq', ['--version'], { encoding: 'utf8' })
  expect(jq.status, 'jq is on PATH').toBe(0)
  expect(jq.stdout).toMatch(/^jq-\d/)
  const ran = runPlan(blocked({ id: 'c-step', outcome: 'unverified', reason: RAN_NOTHING }), 2)
  expect(ran.status, ran.stderr).toBe(0)
  expect(ran.warnings).toEqual([`::warning title=QARE check ran nothing::criterion c-step: ${RAN_NOTHING}`])
})

test('beside any other unverified reason, the run is a fault and stays red, and the warning is still printed (#529)', () => {
  const ran = runPlan(
    blocked({ id: 'c-unit', outcome: 'unverified', reason: RAN_NOTHING }, { id: 'c-boot', outcome: 'unverified', reason: 'compose never came up' }),
    2,
  )
  expect(ran.status).toBe(2)
  expect(ran.warnings).toHaveLength(1)
})

test('a failed criterion still ends the job red (#529)', () => {
  const ran = runPlan(
    { schemaVersion: '1', verdict: 'failed', criteria: [{ id: 'c-unit', outcome: 'unverified', reason: RAN_NOTHING }, { id: 'c-bad', outcome: 'failed', reason: 'exit 1' }] },
    1,
  )
  expect(ran.status).toBe(1)
})

test("a reason's line breaks and percent signs cannot end the annotation or start another command (#529)", () => {
  const reason = 'the check ran nothing: 100% sure\n::error::injected\r'
  const ran = runPlan(blocked({ id: 'c-unit', outcome: 'unverified', reason }), 2)
  expect(ran.status, ran.stderr).toBe(0)
  expect(ran.warnings).toEqual(['::warning title=QARE check ran nothing::criterion c-unit: the check ran nothing: 100%25 sure%0A::error::injected%0D'])
})

test('a passed run prints no such warning (#529)', () => {
  const ran = runPlan({ schemaVersion: '1', verdict: 'passed', criteria: [{ id: 'c-ok', outcome: 'proven' }] }, 0)
  expect(ran.status).toBe(0)
  expect(ran.warnings).toEqual([])
})
