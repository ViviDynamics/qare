import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { FakeAgentRunner, loadProfile, planRun, type AgentRunResult } from '../src/index.js'

// The run image's real toolset, read off the published 2026.10.1 web image:
// node, grep, test, python3, nare and the image's own qare CLI. npm, git, jq,
// pnpm and vitest are absent from the image, and the executing job installs
// and builds nothing, so a declared command naming any of those could never
// run (#158). vitest runs only from the build the workflow hands over, through
// the unit-test command's node script (#523).
const IMAGE_PROGRAMS = ['node', 'grep', 'test', 'python3', 'nare', 'qare']

const selfProfileDir = fileURLToPath(new URL('../../../.qa', import.meta.url))

test("qare's own profile declares only commands the run image really has", async () => {
  const profile = await loadProfile(selfProfileDir)
  expect(Object.keys(profile.commands ?? {}).length).toBeGreaterThan(0)
  for (const command of Object.values(profile.commands ?? {})) {
    const program = command.run.trim().split(/\s+/)[0]
    expect(IMAGE_PROGRAMS).toContain(program)
  }
})

test("qare's own profile says plainly what a self-run cannot show", async () => {
  const profile = await loadProfile(selfProfileDir)
  const instructions = (profile.instructions ?? '').replace(/\s+/g, ' ')
  expect(instructions).toContain('no package manager, no git and no jq')
  expect(instructions).toContain('installs and builds nothing itself')
  expect(instructions).toContain('runs no model')
  expect(instructions).toContain('Docker the check drives itself')
  expect(instructions).toContain('one runner, with its own clock')
  // An example's flow belongs to the stack CI boots, never the Wikipedia target (#454's self-run).
  expect(instructions).toContain('A flow in an app qare boots is out of reach')
  expect(instructions).toContain("Never run an example's flow")
})

test("qare's own profile runs a package's vitest file through the contained unit-test command (#523)", async () => {
  const profile = await loadProfile(selfProfileDir)
  const unit = profile.commands?.['unit-test']
  expect(unit?.run).toBe('node -- .qa/checks/unit-test.mjs {{file}} {{test}}')
  // The pattern is the filter, counted in code from vitest's own report (#157).
  expect(unit?.filter).toBe('test')
  expect(unit?.report).toBe('vitest-json')
  // Contained like every command: no network, a read-only checkout, no scratch.
  expect(unit?.egress).toBeUndefined()
  expect(unit?.scratch).toBeUndefined()
  // A run of no test exits 77, which the run reads as a check that ran nothing (#529).
  expect(unit?.notRunExit).toBe(77)
  // The planner is told to plan it before any grep, and how to fill it.
  const instructions = (profile.instructions ?? '').replace(/\s+/g, ' ')
  expect(instructions).toContain('Plan it before any grep of the source')
  expect(instructions).toContain('node -- .qa/checks/unit-test.mjs packages/<package>/test/<name>.test.ts <pattern>')
  expect(instructions).toContain('it must select at least one and fewer than all of them')
  // A file that spawns a program the image lacks runs nothing and decides nothing: the planner is told never to name one.
  expect(instructions).toContain('so never name one')
  // #548: git and jq come with the build, so only docker, npm and pnpm are still out of reach.
  expect(instructions).toContain('A test that spawns git or jq runs')
  expect(instructions).toContain('What cannot run here: a test that spawns docker, npm or pnpm')
  expect(instructions).not.toContain('a test that spawns git, jq')
  expect(instructions).not.toContain('`qa-pack-workspace`')
  expect(unit?.about).toContain('The build carries static git and jq')
  expect(unit?.about).toContain('{{file}} as packages/<package>/test/<name>.test.ts')
  // A pattern ending in a dot and a word reads as a file name to the plan step's run-input gate.
  expect(unit?.about).toContain('write a space as . and end the pattern with .*')
  expect(instructions).toContain('Write a space as `.` and end the pattern with `.*`')
})

// What QA.md tells the planner about the pattern holds at the plan step's
// own gates: a pattern that ends in a dot and a word reads as a file name the
// run does not carry and is sent back, and the same words ending in .* pass.
test("qare's own unit-test pattern written as QA.md says passes the plan step's gates, and one ending like a file name does not (#523)", async () => {
  const profile = await loadProfile(selfProfileDir)
  const repoPath = fileURLToPath(new URL('../../../', import.meta.url))
  const criterion = { id: 'c1', text: 'the unit-test check runs no test when no build was handed over' }
  const answer = (pattern: string): AgentRunResult => ({
    status: 'completed',
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1 },
    output: JSON.stringify({
      schemaVersion: '1',
      criteria: [
        {
          id: 'c1',
          text: criterion.text,
          checks: [{ kind: 'command', name: 'no build', command: `node -- .qa/checks/unit-test.mjs packages/core/test/qa-unit-test-check.test.ts ${pattern}`, timeoutMs: 180000 }],
        },
      ],
    }),
  })
  const inputs = {
    criteria: [criterion],
    diff: 'diff --git a/.qa/checks/unit-test.mjs b/.qa/checks/unit-test.mjs',
    commands: profile.commands,
    runInputs: { paths: ['.qa', 'packages/core/test/qa-unit-test-check.test.ts'] },
    repoPath,
    batchSize: 1,
  }

  const kept = new FakeAgentRunner([answer('no.build.handed.over.*')])
  const plan = await planRun(kept, inputs)
  expect(kept.requests).toHaveLength(1)
  expect(plan.criteria[0]).toMatchObject({ checks: [{ command: expect.stringContaining('no.build.handed.over.*') }] })

  const corrected = new FakeAgentRunner([answer('no.build.handed.over'), answer('no.build.handed.over.*')])
  await planRun(corrected, inputs)
  expect(corrected.requests).toHaveLength(2)
  expect(corrected.requests[1]?.prompt).toContain('no.build.handed.over is not among the declared run inputs')
})

// A pin-only change declares the profile and Dockerfile as run inputs. The
// scripts outside the profile are then unavailable as direct commands (#571).
test.each(['install', 'compat'])('the self-run can plan the nare %s check without a change to its script', async (check) => {
  const profile = await loadProfile(selfProfileDir)
  const criterion = { id: 'c1', text: 'verify the pinned nare wheel' }
  const command = `node -- .qa/checks/nare.mjs ${check}`
  expect(profile.commands?.['nare-check']?.run.replace('{{check}}', check)).toBe(command)
  const answer = (line: string): AgentRunResult => ({
    status: 'completed',
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1 },
    output: JSON.stringify({
      schemaVersion: '1',
      criteria: [{ ...criterion, checks: [{ kind: 'command', name: check, command: line }] }],
    }),
  })
  const runner = new FakeAgentRunner([answer(`node -- scripts/nare-${check}.mjs`), answer(command)])
  const plan = await planRun(runner, {
    criteria: [criterion],
    commands: profile.commands,
    qaMd: profile.instructions,
    runInputs: { paths: ['.qa', 'images/core/Dockerfile'] },
    repoPath: fileURLToPath(new URL('../../../', import.meta.url)),
  })
  expect(runner.requests[0]?.prompt).toContain(command)
  expect(runner.requests[1]?.prompt).toContain(`scripts/nare-${check}.mjs" is not among the declared run inputs`)
  expect(plan.criteria[0]).toMatchObject({ checks: [{ command }] })
})
