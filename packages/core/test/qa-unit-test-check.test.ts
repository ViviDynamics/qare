import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { runCommandCheck } from '../src/run.js'

// qare's own unit-test check (#523): the build job packs the built workspace
// with pack-workspace.mjs, and unit-test.mjs runs one vitest file from it in
// the command cell. Each test makes a small repository with a package whose
// node_modules/vitest is this checkout's own vitest, packs it as the build
// job does, and runs the check as the run would.

const checks = fileURLToPath(new URL('../../../.qa/checks/', import.meta.url))
const vitest = realpathSync(fileURLToPath(new URL('../node_modules/vitest', import.meta.url)))
const COMMAND = 'node -- .qa/checks/unit-test.mjs'
const made: string[] = []

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SUM_TESTS = `import { expect, test } from 'vitest'
import { sum } from '../src/sum.js'
test('sum adds two numbers', () => expect(sum(2, 3)).toBe(5))
test('sum of nothing is zero', () => expect(sum()).toBe(0))
test('sum keeps a negative', () => expect(sum(-1, 1)).toBe(0))
`

/** A repository with packages/demo (a source file and its tests), committed, as the build job checks it out. */
function repository(): string {
  const repo = mkdtempSync(join(tmpdir(), 'qare-unit-repo-'))
  made.push(repo)
  mkdirSync(join(repo, '.qa', 'checks'), { recursive: true })
  for (const script of ['unit-test.mjs', 'pack-workspace.mjs', 'workspace-manifest.mjs']) cpSync(join(checks, script), join(repo, '.qa', 'checks', script))
  mkdirSync(join(repo, 'packages', 'demo', 'src'), { recursive: true })
  mkdirSync(join(repo, 'packages', 'demo', 'test'), { recursive: true })
  writeFileSync(join(repo, 'packages', 'demo', 'package.json'), '{ "name": "demo", "type": "module" }\n')
  writeFileSync(join(repo, 'packages', 'demo', 'src', 'sum.ts'), 'export const sum = (...values: number[]): number => values.reduce((a, b) => a + b, 0)\n')
  writeFileSync(join(repo, 'packages', 'demo', 'test', 'sum.test.ts'), SUM_TESTS)
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\nqare-artefacts/\n')
  git(repo, 'init', '-q')
  git(repo, 'add', '-A')
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'demo')
  return repo
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
}

/** What the build job does after install and build: the package's node_modules, then the pack. */
function pack(repo: string): string {
  mkdirSync(join(repo, 'packages', 'demo', 'node_modules'), { recursive: true })
  symlinkSync(vitest, join(repo, 'packages', 'demo', 'node_modules', 'vitest'))
  return execFileSync(process.execPath, ['.qa/checks/pack-workspace.mjs', 'qare-artefacts/workspace.tar.gz'], { cwd: repo, encoding: 'utf8' })
}

/** The check as the run spawns it, in the checkout: the raw tree, with no node_modules of its own. */
function check(repo: string, ...args: string[]): { code: number | null; stdout: string; stderr: string } {
  rmSync(join(repo, 'packages', 'demo', 'node_modules'), { recursive: true, force: true })
  const ran = spawnSync(process.execPath, ['--', '.qa/checks/unit-test.mjs', ...args], { cwd: repo, encoding: 'utf8' })
  return { code: ran.status, stdout: ran.stdout, stderr: ran.stderr }
}

test('the build job packs the tree with a manifest of the commit it built', () => {
  const repo = repository()
  const said = pack(repo)
  const commit = git(repo, 'rev-parse', 'HEAD').trim()
  expect(said).toContain(`packed ${commit}`)
  const listed = execFileSync('tar', ['-tzf', join(repo, 'qare-artefacts', 'workspace.tar.gz')], { encoding: 'utf8' }).split('\n')
  expect(listed).toContain('.qare-build.json')
  expect(listed).toContain('./packages/demo/node_modules/vitest')
  expect(listed.some((entry) => entry.startsWith('./.git/') || entry.startsWith('./qare-artefacts'))).toBe(false)
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', join(repo, 'qare-artefacts', 'workspace.tar.gz'), '.qare-build.json'], { encoding: 'utf8' }))
  expect(manifest.commit).toBe(commit)
  expect(Object.keys(manifest.files)).toContain('packages/demo/src/sum.ts')
  expect(manifest.files['packages/demo/src/sum.ts']).toMatch(/^[0-9a-f]{64}$/)
})

test('the check runs the named file from the build and prints vitest’s report on stdout', { timeout: 60000 }, () => {
  const repo = repository()
  pack(repo)
  const ran = check(repo, 'packages/demo/test/sum.test.ts', 'adds')
  expect(ran.code, ran.stderr).toBe(0)
  const report = JSON.parse(ran.stdout)
  expect(report.numTotalTests).toBe(3)
  expect(report.testResults).toHaveLength(1)
  expect(report.testResults[0].name).toMatch(/packages\/demo\/test\/sum\.test\.ts$/)
  expect(report.testResults[0].assertionResults.map((result: { fullName: string; status: string }) => `${result.status} ${result.fullName}`)).toEqual([
    'passed sum adds two numbers',
    'passed sum of nothing is zero',
    'passed sum keeps a negative',
  ])
  expect(ran.stderr).toContain(`the build of commit ${git(repo, 'rev-parse', 'HEAD').trim()} matches the checkout's`)
  expect(ran.stderr).toContain('sum adds two numbers')
})

test('a failing test fails the check, with the report showing which', { timeout: 60000 }, () => {
  const repo = repository()
  writeFileSync(join(repo, 'packages', 'demo', 'src', 'sum.ts'), 'export const sum = (...values: number[]): number => values.reduce((a, b) => a * b, 0)\n')
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-am', 'broken')
  pack(repo)
  const ran = check(repo, 'packages/demo/test/sum.test.ts', 'adds')
  expect(ran.code).toBe(1)
  const report = JSON.parse(ran.stdout)
  expect(report.testResults[0].assertionResults.find((result: { title: string }) => result.title === 'sum adds two numbers').status).toBe('failed')
})

test('the run counts the pattern’s selection from the report: some is proven, none or all is not', { timeout: 120000 }, async () => {
  const repo = repository()
  pack(repo)
  rmSync(join(repo, 'packages', 'demo', 'node_modules'), { recursive: true, force: true })
  const run = (pattern: string) =>
    runCommandCheck({ kind: 'command', name: 'unit', run: `${COMMAND} packages/demo/test/sum.test.ts ${pattern}` }, repo, 60000, undefined, { filter: pattern, report: 'vitest-json' })
  const some = await run('adds')
  expect(some.status, some.reason).toBe('passed')
  expect(some.selected).toEqual(['sum adds two numbers'])
  const none = await run('multiplies')
  expect(none.status).toBe('unverified')
  expect(none.reason).toContain('selected none of the 3 tests')
  const all = await run('sum')
  expect(all.status).toBe('unverified')
  expect(all.reason).toContain('selected all 3 tests')
})

test('with no build handed over, no test runs and the run reads it as unverified', async () => {
  const repo = repository()
  const ran = check(repo, 'packages/demo/test/sum.test.ts', 'adds')
  expect(ran.code).toBe(0)
  expect(ran.stdout).toMatch(/^unit-test: no test ran, so this proves nothing: no build of the workspace at qare-artefacts\/workspace\.tar\.gz/)
  const outcome = await runCommandCheck({ kind: 'command', name: 'unit', run: `${COMMAND} packages/demo/test/sum.test.ts adds` }, repo, 60000, undefined, { filter: 'adds', report: 'vitest-json' })
  expect(outcome.status).toBe('unverified')
  expect(outcome.reason).toContain('could not be read as vitest-json')
})

test('a build of other sources than the checkout runs no test, naming what differs', () => {
  const repo = repository()
  pack(repo)
  writeFileSync(join(repo, 'packages', 'demo', 'src', 'sum.ts'), 'export const sum = (): number => 5\n')
  const changed = check(repo, 'packages/demo/test/sum.test.ts', 'adds')
  expect(changed.code).toBe(0)
  expect(changed.stdout).toContain('no test ran')
  expect(changed.stdout).toContain('the build was made from other sources than the checkout')
  expect(changed.stdout).toContain('packages/demo/src/sum.ts')

  const added = repository()
  pack(added)
  writeFileSync(join(added, 'packages', 'demo', 'src', 'extra.ts'), 'export const extra = 1\n')
  const ran = check(added, 'packages/demo/test/sum.test.ts', 'adds')
  expect(ran.stdout).toContain('no test ran')
  expect(ran.stdout).toContain('packages/demo/src/extra.ts')
})

test('a path that is not a package’s test file runs no test', () => {
  const repo = repository()
  pack(repo)
  for (const file of ['packages/demo/src/sum.ts', 'packages/demo/test/../src/sum.test.ts', '/etc/passwd', 'packages/demo/test/missing.test.ts']) {
    const ran = check(repo, file, 'adds')
    expect(ran.code, file).toBe(0)
    expect(ran.stdout, file).toMatch(/^unit-test: no test ran/)
  }
})

test('a failure caused by spawning a program the image lacks is not the change’s failure', { timeout: 60000 }, () => {
  const repo = repository()
  writeFileSync(
    join(repo, 'packages', 'demo', 'test', 'tree.test.ts'),
    `import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
test('reads the tree', () => expect(execFileSync('git', ['status'], { encoding: 'utf8' })).toContain('branch'))
test('needs nothing', () => expect(1).toBe(1))
`,
  )
  git(repo, 'add', '-A')
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'tree')
  pack(repo)
  const ran = check(repo, 'packages/demo/test/tree.test.ts', 'tree')
  expect(ran.code).toBe(0)
  expect(ran.stdout).toMatch(/^unit-test: no test ran, so this proves nothing: vitest exited 1 after a test spawned git, which the image this check runs in does not carry/)
  expect(ran.stderr).toContain('git is not in the image this check runs in')
})

test('the check takes exactly a file and a pattern', () => {
  const repo = repository()
  expect(check(repo, 'packages/demo/test/sum.test.ts').code).toBe(2)
})
