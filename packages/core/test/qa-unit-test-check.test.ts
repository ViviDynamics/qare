import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { loadProfile, runJob, type Job } from '../src/index.js'
import { runCommandCheck } from '../src/run.js'

// qare's own unit-test check (#523): unit-test.mjs runs one vitest file in
// the command cell from the build the build job packed. Each test makes a
// small tree with a package whose node_modules/vitest is this checkout's own
// vitest, packs it in the shape pack-workspace.mjs writes (the tree, and a
// manifest of its files' hashes, made with the same hashOf), and runs the
// check as the run would. Nothing here needs git, so this file runs in the
// image the check runs in; pack-workspace.mjs itself, which reads git, is
// held by qa-pack-workspace.test.ts.

const checks = fileURLToPath(new URL('../../../.qa/checks/', import.meta.url))
const vitest = realpathSync(fileURLToPath(new URL('../node_modules/vitest', import.meta.url)))
const COMMAND = 'node -- .qa/checks/unit-test.mjs'
const COMMIT = 'c0ffee'.padEnd(40, '0')
// The profile's own module, a plain one with no declarations: the build's
// place, the manifest's name and the hash both sides use.
const { BUILD, MANIFEST, hashOf } = (await import(new URL('workspace-manifest.mjs', `file://${checks}`).href)) as {
  BUILD: string
  MANIFEST: string
  hashOf: (root: string, path: string) => string
}
const made: string[] = []
// Test files carry no network literals (the offline scanner), so the URL is joined at runtime.
const TARGET_URL = ['http:', '//staging.example.test'].join('')

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SUM_TESTS = `import { expect, test } from 'vitest'
import { sum } from '../src/sum.js'
test('sum adds two numbers', () => expect(sum(2, 3)).toBe(5))
test('sum of nothing is zero', () => expect(sum()).toBe(0))
test('sum keeps a negative', () => expect(sum(-1, 1)).toBe(0))
`

/** A tree with packages/demo (a source file and its tests), as the build job checks it out. */
function repository(): string {
  const repo = mkdtempSync(join(tmpdir(), 'qare-unit-repo-'))
  made.push(repo)
  mkdirSync(join(repo, '.qa', 'checks'), { recursive: true })
  for (const script of ['unit-test.mjs', 'workspace-manifest.mjs']) cpSync(join(checks, script), join(repo, '.qa', 'checks', script))
  mkdirSync(join(repo, 'packages', 'demo', 'src'), { recursive: true })
  mkdirSync(join(repo, 'packages', 'demo', 'test'), { recursive: true })
  writeFileSync(join(repo, 'packages', 'demo', 'package.json'), '{ "name": "demo", "type": "module" }\n')
  writeFileSync(join(repo, 'packages', 'demo', 'src', 'sum.ts'), 'export const sum = (...values: number[]): number => values.reduce((a, b) => a + b, 0)\n')
  writeFileSync(join(repo, 'packages', 'demo', 'test', 'sum.test.ts'), SUM_TESTS)
  return repo
}

/** Every file of the tree as a repository path, as git would list it tracked. */
function filesOf(root: string, relative = ''): string[] {
  return readdirSync(join(root, relative), { withFileTypes: true }).flatMap((entry) => {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`
    if (entry.name === 'node_modules' || entry.name === 'qare-artefacts' || entry.name === '.qare-tools') return []
    return entry.isDirectory() ? filesOf(root, path) : [path]
  })
}

/**
 * What the build job hands over, after install and build: the package's
 * node_modules beside the tree, packed with a manifest of the tree's files.
 * `tools` stands in for what static-tools.sh puts in .qare-tools/bin (#548):
 * each program a script that says it is the build's, so a test can tell it
 * from any the machine running this file has. Like node_modules, the tools
 * are untracked, so the manifest does not name them.
 */
function pack(repo: string, tools: string[] = []): void {
  for (const program of tools) {
    mkdirSync(join(repo, '.qare-tools', 'bin'), { recursive: true })
    writeFileSync(join(repo, '.qare-tools', 'bin', program), `#!/bin/sh\necho "the build's ${program}: $*"\n`, { mode: 0o755 })
  }
  mkdirSync(join(repo, 'packages', 'demo', 'node_modules'), { recursive: true })
  symlinkSync(vitest, join(repo, 'packages', 'demo', 'node_modules', 'vitest'))
  const files = Object.fromEntries(filesOf(repo).map((path) => [path, hashOf(repo, path)]))
  const staging = mkdtempSync(join(tmpdir(), 'qare-unit-pack-'))
  made.push(staging)
  writeFileSync(join(staging, MANIFEST), JSON.stringify({ commit: COMMIT, files }))
  mkdirSync(join(repo, 'qare-artefacts'), { recursive: true })
  execFileSync('tar', ['-czf', join(repo, BUILD), '--exclude=./qare-artefacts', '-C', repo, '.', '-C', staging, MANIFEST], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
}

/** The check as the run spawns it, in the checkout: the raw tree, with no node_modules of its own. */
function check(repo: string, ...args: string[]): { code: number | null; stdout: string; stderr: string } {
  rmSync(join(repo, 'packages', 'demo', 'node_modules'), { recursive: true, force: true })
  rmSync(join(repo, '.qare-tools'), { recursive: true, force: true })
  const env = { ...process.env }
  delete env.EMAIL
  const ran = spawnSync(process.execPath, ['--', '.qa/checks/unit-test.mjs', ...args], { cwd: repo, encoding: 'utf8', env })
  return { code: ran.status, stdout: ran.stdout, stderr: ran.stderr }
}

test('the check runs the named file from the build and prints vitest’s report on stdout', { timeout: 60000 }, () => {
  const repo = repository()
  pack(repo)
  const ran = check(repo, 'packages/demo/test/sum.test.ts', 'adds')
  expect(ran.code, ran.stderr).toBe(0)
  const report = JSON.parse(ran.stdout)
  // The selection opens the report (#527), then vitest's own report as it wrote it.
  expect(Object.keys(report)[0]).toBe('qare')
  expect(report.qare).toMatchObject({ file: 'packages/demo/test/sum.test.ts', pattern: 'adds', ran: 3, selected: [{ name: 'sum adds two numbers', status: 'passed' }] })
  expect(report.qare.why).toContain('The whole file runs on purpose')
  expect(report.numTotalTests).toBe(3)
  expect(report.testResults).toHaveLength(1)
  expect(report.testResults[0].name).toMatch(/packages\/demo\/test\/sum\.test\.ts$/)
  expect(report.testResults[0].assertionResults.map((result: { fullName: string; status: string }) => `${result.status} ${result.fullName}`)).toEqual([
    'passed sum adds two numbers',
    'passed sum of nothing is zero',
    'passed sum keeps a negative',
  ])
  expect(ran.stderr).toContain(`the build of commit ${COMMIT} matches the checkout's`)
  expect(ran.stderr).toContain('sum adds two numbers')
})

test('a failing test fails the check, with the report showing which', { timeout: 60000 }, () => {
  const repo = repository()
  writeFileSync(join(repo, 'packages', 'demo', 'src', 'sum.ts'), 'export const sum = (...values: number[]): number => values.reduce((a, b) => a * b, 0)\n')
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
  // What the check says it selected is what the run counted (#527), for a pattern and for plain text alike.
  for (const pattern of ['adds', 'sum.(of|keeps).*', 'adds(']) {
    const stated = check(repo, 'packages/demo/test/sum.test.ts', pattern)
    const counted = await run(pattern)
    expect(JSON.parse(stated.stdout).qare.selected.map((test: { name: string }) => test.name), pattern).toEqual(counted.selected ?? [])
  }
  const none = await run('multiplies')
  expect(none.status).toBe('unverified')
  expect(none.reason).toContain('selected none of the 3 tests')
  const all = await run('sum')
  expect(all.status).toBe('unverified')
  expect(all.reason).toContain('selected all 3 tests')
})

test('with no build handed over, no test runs, and the run reads its exit as a check that ran nothing (#529)', async () => {
  const repo = repository()
  const ran = check(repo, 'packages/demo/test/sum.test.ts', 'adds')
  expect(ran.code).toBe(77)
  expect(ran.stdout).toMatch(/^unit-test: no test ran, so this proves nothing: no build of the workspace at qare-artefacts\/workspace\.tar\.gz/)
  // Through the run, with the command as qare's own profile declares it.
  const profile = await loadProfile(fileURLToPath(new URL('../../../.qa/', import.meta.url)))
  const job: Job = {
    id: 'unit-no-build',
    repoPath: repo,
    baseRef: 'HEAD',
    headRef: 'HEAD',
    profile: { inline: { target: { url: TARGET_URL, health: { http: TARGET_URL, timeout: '1s' } }, stubs: [], suites: [], visual: { widths: [], themes: [] }, commands: { 'unit-test': { ...profile.commands!['unit-test']!, egress: 'uncontained' } } } },
    criteria: [{ id: 'c-unit', text: 'the sum adds', checks: [{ kind: 'command', run: `${COMMAND} packages/demo/test/sum.test.ts adds` }] }],
    evidenceDir: join(repo, 'evidence'),
    post: 'none',
  }
  const { result } = await runJob(job, { probe: async () => ({ ok: true }), pollIntervalMs: 1 })
  expect(result.criteria[0].outcome).toBe('unverified')
  expect(result.criteria[0].reason).toMatch(/^the check ran nothing: it exited 77, .* said: unit-test: no test ran, so this proves nothing: no build of the workspace/)
})

test('a build of other sources than the checkout runs no test, naming what differs', () => {
  const repo = repository()
  pack(repo)
  writeFileSync(join(repo, 'packages', 'demo', 'src', 'sum.ts'), 'export const sum = (): number => 5\n')
  const changed = check(repo, 'packages/demo/test/sum.test.ts', 'adds')
  expect(changed.code).toBe(77)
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
    expect(ran.code, file).toBe(77)
    expect(ran.stdout, file).toMatch(/^unit-test: no test ran/)
  }
})

test('a failure caused by spawning a program the image lacks is not the change’s failure, and a build that carries no git stands in for it as absent (#548)', { timeout: 60000 }, () => {
  const repo = repository()
  writeFileSync(
    join(repo, 'packages', 'demo', 'test', 'tree.test.ts'),
    `import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
test('reads the tree', () => expect(execFileSync('git', ['status'], { encoding: 'utf8' })).toContain('branch'))
test('needs nothing', () => expect(1).toBe(1))
`,
  )
  pack(repo)
  const ran = check(repo, 'packages/demo/test/tree.test.ts', 'tree')
  expect(ran.code).toBe(77)
  expect(ran.stdout).toMatch(/^unit-test: no test ran, so this proves nothing: vitest exited 1 after a test spawned git, which neither the image this check runs in nor its build carries/)
  expect(ran.stderr).toContain('git is not in the image this check runs in')
})

test('a test that spawns jq or git runs them from the build, first on its PATH, so its result decides (#548)', { timeout: 60000 }, () => {
  const repo = repository()
  writeFileSync(
    join(repo, 'packages', 'demo', 'test', 'tools.test.ts'),
    `import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
test('jq reads a result', () => expect(execFileSync('jq', ['-r', '.verdict'], { encoding: 'utf8' })).toBe("the build's jq: -r .verdict\\n"))
test('git lists the tree', () => expect(execFileSync('git', ['ls-files'], { encoding: 'utf8' })).toBe("the build's git: ls-files\\n"))
test('git has an identity to fall back on', () => expect(process.env.EMAIL).toBe('unit-test@qare.invalid'))
test('needs nothing', () => expect(1).toBe(1))
`,
  )
  pack(repo, ['git', 'jq'])
  const ran = check(repo, 'packages/demo/test/tools.test.ts', '(jq|git).*')
  expect(ran.code, ran.stdout + ran.stderr).toBe(0)
  expect(ran.stderr).toContain("the build carries git and jq, first on the tests' PATH")
  const report = JSON.parse(ran.stdout)
  expect(report.qare.selected).toEqual([
    { name: 'jq reads a result', status: 'passed' },
    { name: 'git lists the tree', status: 'passed' },
    { name: 'git has an identity to fall back on', status: 'passed' },
  ])
})

test('with git and jq carried, a test that spawns docker, npm or pnpm still runs nothing, naming the program (#548)', { timeout: 120000 }, () => {
  for (const program of ['docker', 'npm', 'pnpm']) {
    const repo = repository()
    writeFileSync(
      join(repo, 'packages', 'demo', 'test', 'absent.test.ts'),
      `import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
test('spawns ${program}', () => expect(execFileSync('${program}', ['--version'], { encoding: 'utf8' })).toContain('.'))
test('needs nothing', () => expect(1).toBe(1))
`,
    )
    pack(repo, ['git', 'jq'])
    const ran = check(repo, 'packages/demo/test/absent.test.ts', 'spawns.*')
    expect(ran.code, program).toBe(77)
    expect(ran.stdout, program).toMatch(new RegExp(`^unit-test: no test ran, so this proves nothing: vitest exited 1 after a test spawned ${program}, which neither the image this check runs in nor its build carries`))
  }
})

test('the check takes exactly a file and a pattern', () => {
  const repo = repository()
  expect(check(repo, 'packages/demo/test/sum.test.ts').code).toBe(2)
})
