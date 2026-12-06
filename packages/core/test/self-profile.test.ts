import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { loadProfile } from '../src/index.js'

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
  // The planner is told to plan it before any grep, and how to fill it.
  const instructions = (profile.instructions ?? '').replace(/\s+/g, ' ')
  expect(instructions).toContain('Plan it before any grep of the source')
  expect(instructions).toContain('node -- .qa/checks/unit-test.mjs packages/<package>/test/<name>.test.ts <pattern>')
  expect(instructions).toContain('it must select at least one and fewer than all of them')
  expect(unit?.about).toContain('{{file}} as packages/<package>/test/<name>.test.ts')
})
