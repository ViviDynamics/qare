import { afterEach, beforeEach, expect, test } from 'vitest'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FakeAgentRunner, PlanStepError, planRun, type AgentRunResult, type PlanInputs } from '../src/index.js'

// #532: on qare's own run for #531 the planner wrote the unit-test command's
// script as .github/workflows/../../.qa/checks/unit-test.mjs. Every path rule
// of the plan step resolved the ".." first, so the plan was accepted; the run
// matches a declared command by its tokens as written, so the check filled
// none, and the declared contract (its filter count, its notRunExit) did not
// apply to it. A planned path is held to its canonical form instead.

const completed = (output: string): AgentRunResult => ({ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output })
const CRITERION = { id: 'c1', text: 'A declared command may name the exit by which it ran nothing.' }
const UNIT_TEST = {
  run: 'node -- .qa/checks/unit-test.mjs {{file}} {{test}}',
  about: 'Runs one vitest file of a package.',
  filter: 'test',
  report: 'vitest-json' as const,
}
const COMMANDS = {
  'unit-test': UNIT_TEST,
  source: { run: 'grep -n -- {{pattern}} {{path}}', about: 'Asserts that the file {{path}} carries {{pattern}}.' },
  script: { run: 'node -- {{path}}', about: 'Runs a check script at {{path}}.' },
}

let root: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'qare-canonical-')))
  await mkdir(join(root, '.qa/checks'), { recursive: true })
  await mkdir(join(root, '.github/workflows'), { recursive: true })
  await mkdir(join(root, 'packages/core/test'), { recursive: true })
  await mkdir(join(root, 'packages/core/src'), { recursive: true })
  await writeFile(join(root, '.qa/checks/unit-test.mjs'), 'process.exit(0)\n')
  await writeFile(join(root, '.qa/checks/assert.mjs'), 'process.exit(0)\n')
  await writeFile(join(root, 'packages/core/test/command-not-run.test.ts'), '')
  await writeFile(join(root, 'packages/core/src/profile.ts'), 'export const notRunExit = 77\n')
  await writeFile(join(root, 'gradlew'), '#!/bin/sh\n')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function inputs(extra: Partial<PlanInputs> = {}): PlanInputs {
  return {
    criteria: [CRITERION],
    diff: 'diff --git a/packages/core/src/profile.ts b/packages/core/src/profile.ts',
    runInputs: { paths: ['.qa', 'packages/core/src/profile.ts', 'packages/core/test/command-not-run.test.ts'] },
    commands: COMMANDS,
    repoPath: root,
    ...extra,
  }
}

const planWith = (command: string): string =>
  JSON.stringify({ schemaVersion: '1', criteria: [{ ...CRITERION, checks: [{ kind: 'command', name: 'unit', command }] }] })

const CLIMBING = 'node -- .github/workflows/../../.qa/checks/unit-test.mjs packages/core/test/command-not-run.test.ts notRunExit.*'
const DECLARED = 'node -- .qa/checks/unit-test.mjs packages/core/test/command-not-run.test.ts notRunExit.*'

test('the script written through .github/workflows/../.. is corrected once, naming the canonical path and the declared command, and refused after that (#532)', async () => {
  const corrected = new FakeAgentRunner([completed(planWith(CLIMBING)), completed(planWith(DECLARED))])
  const plan = await planRun(corrected, inputs())
  expect(corrected.requests).toHaveLength(2)
  const correction = corrected.requests[1]?.prompt ?? ''
  expect(correction).toContain('criterion c1 command check "unit": the path ".github/workflows/../../.qa/checks/unit-test.mjs" is not written in its canonical form')
  expect(correction).toContain('write it as ".qa/checks/unit-test.mjs"')
  expect(correction).toContain('the declared command unit-test (node -- .qa/checks/unit-test.mjs {{file}} {{test}})')
  expect(plan.criteria[0]).toMatchObject({ checks: [{ command: DECLARED }] })

  const refused = new FakeAgentRunner([completed(planWith(CLIMBING)), completed(planWith(CLIMBING))])
  const error = await planRun(refused, inputs()).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(PlanStepError)
  expect(String(error)).toContain('".github/workflows/../../.qa/checks/unit-test.mjs" is not written in its canonical form')
})

test.each([
  ['a ./ segment', 'node -- ./.qa/checks/unit-test.mjs packages/core/test/command-not-run.test.ts notRunExit.*', './.qa/checks/unit-test.mjs', '.qa/checks/unit-test.mjs'],
  ['a . segment inside', 'node -- .qa/./checks/assert.mjs', '.qa/./checks/assert.mjs', '.qa/checks/assert.mjs'],
  ['a doubled /', 'grep -n -- notRunExit packages/core/src//profile.ts', 'packages/core/src//profile.ts', 'packages/core/src/profile.ts'],
  ['a trailing /', 'grep -n -- notRunExit packages/core/src/', 'packages/core/src/', 'packages/core/src'],
  ['a .. that stays inside', 'node -- .qa/checks/unit-test.mjs packages/core/src/../test/command-not-run.test.ts notRunExit.*', 'packages/core/src/../test/command-not-run.test.ts', 'packages/core/test/command-not-run.test.ts'],
  ['an option value', 'node -- .qa/checks/assert.mjs --config=./.qa/checks/assert.mjs', './.qa/checks/assert.mjs', '.qa/checks/assert.mjs'],
])('%s is corrected to the canonical form and refused after that (#532)', async (_, command, written, canonical) => {
  const runner = new FakeAgentRunner([completed(planWith(command)), completed(planWith(command))])
  const error = await planRun(runner, inputs()).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(PlanStepError)
  const correction = runner.requests[1]?.prompt ?? ''
  expect(correction).toContain(`the path ${JSON.stringify(written)} is not written in its canonical form`)
  expect(correction).toContain(`write it as ${JSON.stringify(canonical)}`)
})

test('an absolute path is refused as no path inside the repository, and one under the checkout is named by its path from the root (#532)', async () => {
  const outside = 'node -- /etc/qare/unit-test.mjs packages/core/test/command-not-run.test.ts notRunExit.*'
  const refused = new FakeAgentRunner([completed(planWith(outside)), completed(planWith(outside))])
  await expect(planRun(refused, inputs())).rejects.toThrow('the path "/etc/qare/unit-test.mjs" is absolute, and a check names a file of the repository by its path from the root')
  expect(refused.requests[1]?.prompt).toContain('mark the criterion unplannable')

  const under = `node -- ${root}/.qa/checks/unit-test.mjs packages/core/test/command-not-run.test.ts notRunExit.*`
  const corrected = new FakeAgentRunner([completed(planWith(under)), completed(planWith(DECLARED))])
  await planRun(corrected, inputs())
  expect(corrected.requests[1]?.prompt).toContain('write it as ".qa/checks/unit-test.mjs"')
})

test('a path that climbs out of the repository is refused, with no canonical form offered (#532)', async () => {
  for (const command of ['node -- ../outside/unit-test.mjs', 'node -- .qa/../../outside/unit-test.mjs', 'grep -n -- notRunExit ../outside/profile.ts']) {
    const runner = new FakeAgentRunner([completed(planWith(command)), completed(planWith(command))])
    await expect(planRun(runner, inputs()), command).rejects.toThrow('climbs out of the repository with ".."')
    expect(runner.requests[1]?.prompt, command).not.toContain('write it as')
  }
})

test('a path through a symbolic link is refused: out of the repository as an escape, inside it naming the file\'s own path (#532)', async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'qare-outside-')))
  try {
    await writeFile(join(outside, 'unit-test.mjs'), 'process.exit(0)\n')
    await symlink(outside, join(root, '.qa/elsewhere'))
    await symlink(join(root, '.qa/checks'), join(root, '.qa/linked'))

    const escape = 'node -- .qa/elsewhere/unit-test.mjs packages/core/test/command-not-run.test.ts notRunExit.*'
    const escaped = new FakeAgentRunner([completed(planWith(escape)), completed(planWith(escape))])
    await expect(planRun(escaped, inputs())).rejects.toThrow('the path ".qa/elsewhere/unit-test.mjs" leads out of the repository through a symbolic link')

    const alias = 'node -- .qa/linked/unit-test.mjs packages/core/test/command-not-run.test.ts notRunExit.*'
    const corrected = new FakeAgentRunner([completed(planWith(alias)), completed(planWith(DECLARED))])
    await planRun(corrected, inputs())
    const correction = corrected.requests[1]?.prompt ?? ''
    expect(correction).toContain('the path ".qa/linked/unit-test.mjs" reaches ".qa/checks/unit-test.mjs" through a symbolic link')
    expect(correction).toContain('write it as ".qa/checks/unit-test.mjs"')
    expect(correction).toContain('the declared command unit-test')
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})

test('canonical paths pass on the first answer, and so does a declared command\'s own non-canonical text (#532)', async () => {
  for (const command of [
    DECLARED,
    'grep -n -- notRunExit packages/core/src/profile.ts',
    'node -- .qa/checks/assert.mjs',
  ]) {
    const runner = new FakeAgentRunner([completed(planWith(command))])
    const plan = await planRun(runner, inputs())
    expect(runner.requests, command).toHaveLength(1)
    expect(plan.criteria[0], command).toMatchObject({ checks: [{ command }] })
  }

  // A declared command's filter is a test name pattern, not a path, whatever it carries.
  const pattern = 'node -- .qa/checks/unit-test.mjs packages/core/test/command-not-run.test.ts reads.a//b/./c.*'
  const filtered = new FakeAgentRunner([completed(planWith(pattern))])
  await planRun(filtered, inputs({ runInputs: undefined }))
  expect(filtered.requests).toHaveLength(1)

  const gradle = { build: { run: './gradlew test --tests {{name}}', about: 'Runs one test class.' } }
  const runner = new FakeAgentRunner([completed(planWith('./gradlew test --tests TaskTest'))])
  const plan = await planRun(runner, inputs({ commands: gradle, runInputs: undefined }))
  expect(runner.requests).toHaveLength(1)
  expect(plan.criteria[0]).toMatchObject({ checks: [{ command: './gradlew test --tests TaskTest' }] })
})

test('the planner is told how to write a path before it plans (#532)', async () => {
  const runner = new FakeAgentRunner([completed(planWith(DECLARED))])
  await planRun(runner, inputs())
  expect(runner.requests[0]?.prompt).toContain('Write every path in a command from the repository root, the way git names it')
})
