import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUILD, MANIFEST, hashOf } from './workspace-manifest.mjs'

// qare's own unit-test check (#523): runs one vitest file of a package of the
// checkout and prints vitest's JSON report on stdout.
//
//   node -- .qa/checks/unit-test.mjs packages/<package>/test/<name>.test.ts <test name pattern>
//
// Its report opens with a `qare` key naming the tests the pattern selects
// and why the whole file runs (#527); vitest's own report follows.
//
// The image installs nothing and the command cell has no network, so the
// tests run from the build qare's QARE workflow's build job made of the same
// commit and handed over through the pipeline's artefacts input (#75): it is
// unpacked into the cell's own /tmp, held to the checkout's files by its
// manifest, and vitest runs from it. The profile declares the second argument
// as the command's filter with a vitest-json report (#157), so the run counts
// the tests the pattern selects from the report in code: a pattern that
// selects none, or every test the file ran, proves nothing.
//
// The image carries no git and no jq, so the build carries them (#548): the
// build job puts static, checksummed copies in .qare-tools/ of the workspace
// it packs (.qa/checks/static-tools.sh), and they come first on vitest's PATH
// here, still with no network and a read-only checkout.
//
// When no test can run (no build, a build of other sources, a path that is
// not a package's test file) or the run failed only because a test spawned a
// program neither the image nor the build carries, it says why on stdout and exits 77, the
// code the profile declares as the command's notRunExit (#529): the run reads
// that as a check that ran nothing, unverified, never proven or failed, and
// the pipeline warns of it on a green job. Otherwise it exits as vitest did.
// vitest's own console output goes to stderr.

const root = fileURLToPath(new URL('../../', import.meta.url))
// What neither the image nor the build carries and a test may spawn. Each is
// shadowed by a stand-in that records the call and fails, so a failure it
// caused is told from a failure of the change.
const ABSENT = ['docker', 'npm', 'npx', 'pnpm']
// What the build carries for the image (#548), in TOOLS/bin of the unpacked
// workspace. A build that lacks one (made before it carried them) gets the
// absent stand-in for it instead, so its failure still decides nothing.
const CARRIED = ['git', 'jq']
const TOOLS = '.qare-tools'
// The exit by which the check says it ran no test: the profile declares it
// as the unit-test command's notRunExit (#529).
const NOT_RUN = 77

if (process.argv.length !== 4) {
  console.error('usage: node -- .qa/checks/unit-test.mjs packages/<package>/test/<name>.test.ts <test name pattern>')
  process.exit(2)
}
const [file, pattern] = process.argv.slice(2)
const say = (line) => process.stderr.write(`unit-test: ${line}\n`)

let workspace
try {
  process.exitCode = run()
} finally {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
}

function noTest(why) {
  process.stdout.write(`unit-test: no test ran, so this proves nothing: ${why}\n`)
  return NOT_RUN
}

function run() {
  const named = /^packages\/([a-z0-9][a-z0-9-]*)\/test\/((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.test\.ts)$/.exec(file)
  if (named === null || file.split('/').some((segment) => segment === '..' || segment === '.'))
    return noTest(`${file} is not a test file of a package: name one as packages/<package>/test/<name>.test.ts`)
  const [, pkg, testPath] = named
  if (!existsSync(join(root, file)) || !lstatSync(join(root, file)).isFile()) return noTest(`the checkout carries no ${file}`)
  if (!existsSync(join(root, BUILD)))
    return noTest(
      `no build of the workspace at ${BUILD}: qare's QARE workflow hands one over from its build job on a pull request whose workspace builds, and this run has none`,
    )

  // The real path: vitest matches its file filter against real paths.
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'qare-unit-')))
  const unpacked = spawnSync('tar', ['-xzf', join(root, BUILD), '-C', workspace], { encoding: 'utf8' })
  if (unpacked.status !== 0) return noTest(`the build at ${BUILD} could not be unpacked: ${(unpacked.stderr || unpacked.error?.message || '').trim().split('\n')[0]}`)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(workspace, MANIFEST), 'utf8'))
  } catch {
    return noTest(`the build at ${BUILD} carries no readable ${MANIFEST}, so what it was built from is not known`)
  }

  // The build must be of the checkout's own sources: every file it was built
  // from is the checkout's, byte for byte, and the checkout's packages hold no
  // file the build did not have.
  const differ = []
  for (const [path, hash] of Object.entries(manifest.files ?? {})) {
    let ours
    try {
      ours = hashOf(root, path)
    } catch {
      ours = undefined
    }
    if (ours !== hash) differ.push(path)
  }
  for (const path of packageFiles()) if (!(path in (manifest.files ?? {}))) differ.push(path)
  if (differ.length > 0)
    return noTest(
      `the build was made from other sources than the checkout's (commit ${manifest.commit ?? 'unknown'}): ${differ.length} file(s) differ, ${differ.slice(0, 5).join(', ')}${differ.length > 5 ? ', ...' : ''}`,
    )
  say(`the build of commit ${manifest.commit ?? 'unknown'} matches the checkout's ${Object.keys(manifest.files ?? {}).length} tracked files`)

  const pkgDir = join(workspace, 'packages', pkg)
  const vitest = join(pkgDir, 'node_modules', 'vitest', 'vitest.mjs')
  if (!existsSync(vitest)) return noTest(`the build carries no vitest for packages/${pkg}`)

  const toolsDir = join(workspace, TOOLS, 'bin')
  const carried = CARRIED.filter((program) => existsSync(join(toolsDir, program)))
  const absent = [...ABSENT, ...CARRIED.filter((program) => !carried.includes(program))]
  if (carried.length > 0) say(`the build carries ${carried.join(' and ')}, first on the tests' PATH`)
  const absentDir = join(workspace, '.qare-absent')
  const calls = join(workspace, '.qare-absent-calls')
  mkdirSync(absentDir)
  mkdirSync(calls)
  for (const program of absent) {
    const stub = join(absentDir, program)
    writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(calls, program)}'\necho 'unit-test: ${program} is not in the image this check runs in' >&2\nexit 127\n`)
    chmodSync(stub, 0o755)
  }

  const report = join(workspace, '.qare-report.json')
  say(`running vitest on ${file}; the run counts the tests whose full name matches ${pattern} in the report on stdout`)
  const ran = spawnSync(process.execPath, [vitest, 'run', join(pkgDir, 'test', testPath), '--reporter=verbose', '--reporter=json', `--outputFile.json=${report}`], {
    cwd: pkgDir,
    // EMAIL: git falls back to it for an identity no config names, before it
    // asks a resolver for the host's name, which in a cell with no network
    // waits out its timeout on every commit, reflog and worktree a test makes.
    env: { EMAIL: 'unit-test@qare.invalid', ...process.env, PATH: `${absentDir}:${toolsDir}:${process.env.PATH ?? ''}`, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' },
    // vitest's console output is evidence, on stderr: stdout is the report alone.
    stdio: ['ignore', 2, 2],
  })
  const code = ran.status ?? 1
  const spawned = readdirSync(calls).sort()
  if (code !== 0 && spawned.length > 0)
    return noTest(`vitest exited ${code} after a test spawned ${spawned.join(', ')}, which neither the image this check runs in nor its build carries, so the failure says nothing about the change`)
  if (!existsSync(report)) return noTest(`vitest exited ${ran.signal ?? code} and wrote no report, so nothing was decided`)
  const text = readFileSync(report, 'utf8')
  let files
  try {
    files = JSON.parse(text).testResults
  } catch {
    files = undefined
  }
  if (!Array.isArray(files) || files.length === 0) return noTest(`vitest exited ${code} having run no test file, so nothing was decided`)
  // The selection first (#527): the whole file ran on purpose, and a reader of
  // the report alone sees every test of it as run and cannot tell which ones
  // the criterion rests on. vitest's report follows unchanged, and the run
  // counts the selection from its testResults as before.
  const qare = selectionOf(files)
  say(`the pattern ${pattern} selects ${qare.selected.length} of the ${qare.ran} tests the file ran${qare.selected.map((test) => `\n  ${test.status}: ${test.name}`).join('')}`)
  process.stdout.write(JSON.stringify({ qare, ...JSON.parse(text) }))
  return code
}

/**
 * What the pattern selects, read as the run reads it (#157): a regular
 * expression, or the plain text when it is none, tested on each test's full
 * name, with skipped and todo tests left out.
 */
function selectionOf(files) {
  let matches
  try {
    const expression = new RegExp(pattern)
    matches = (name) => expression.test(name)
  } catch {
    matches = (name) => name.includes(pattern)
  }
  const ran = files.flatMap((entry) => (entry.assertionResults ?? []).filter((test) => test.status !== 'skipped' && test.status !== 'todo'))
  return {
    file,
    pattern,
    selected: ran.filter((test) => matches(test.fullName)).map((test) => ({ name: test.fullName, status: test.status })),
    ran: ran.length,
    why:
      'The whole file runs on purpose: the run proves this check only when the pattern selects at least one and fewer than all of the tests the file ran (#157), so a run of the selected tests alone could prove nothing. The selected tests are what the criterion rests on; the file\'s other tests ran beside them and are context, not the proof.',
  }
}

/** The files under packages/ in the checkout, as repository paths: what a build of other sources may lack. */
function packageFiles() {
  const found = []
  const walk = (relative) => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      const path = `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(path)
      else found.push(path)
    }
  }
  if (existsSync(join(root, 'packages'))) walk('packages')
  return found
}
