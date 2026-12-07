import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'

// #548: the build job of qare's own QARE workflow adds static jq and git to
// the workspace it hands the unit-test check, each pinned by version and
// checked against the SHA-256 committed in .qa/checks/static-tools.sha256.
// The script runs here with curl, docker, uname and readelf stubbed: curl
// serves files from a directory, docker stands in for the Alpine build of
// git, and nothing reaches a network.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const SCRIPT = join(root, '.qa', 'checks', 'static-tools.sh')
const LOCK = join(root, '.qa', 'checks', 'static-tools.sha256')
const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

interface Setup {
  /** What the stub readelf says of a program; the default is a static one. */
  dynamic?: string
  /** The lock: the committed one, or one naming the stubbed files' own hashes. */
  lock?: 'committed' | 'served'
}

function run(setup: Setup = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qare-static-tools-'))
  made.push(dir)
  const checks = join(dir, 'checks')
  const served = join(dir, 'served')
  const stubs = join(dir, 'stubs')
  for (const path of [checks, served, stubs]) mkdirSync(path)
  copyFileSync(SCRIPT, join(checks, 'static-tools.sh'))
  // The jq stub reports its version the way the release binary does.
  const jq = '#!/bin/sh\necho jq-1.8.2\n'
  const git = 'the git source'
  writeFileSync(join(served, 'jq-linux-amd64'), jq)
  writeFileSync(join(served, 'git-2.56.1.tar.xz'), git)
  writeFileSync(
    join(checks, 'static-tools.sha256'),
    setup.lock === 'committed'
      ? readFileSync(LOCK, 'utf8')
      : `# a comment line, as the committed lock opens with\n${sha256(jq)}  jq-1.8.2-linux-amd64\n${sha256(git)}  git-2.56.1.tar.xz\n`,
  )
  const calls = join(dir, 'calls')
  const stub = (name: string, body: string) => writeFileSync(join(stubs, name), `#!/bin/bash\necho "${name} $*" >> '${calls}'\n${body}\n`, { mode: 0o755 })
  stub('uname', 'case "$1" in -s) echo Linux;; -m) echo x86_64;; esac')
  // curl -fsSL ... -o <file> <url>: the file the URL names, from the served directory.
  stub('curl', `out=""; for arg in "$@"; do [ "$prev" = -o ] && out=$arg; prev=$arg; done; cp '${served}'/"$(basename "$arg")" "$out"`)
  // docker run ... -v <work>:/build ... -e GIT_VERSION=<v> ...: the install tree a build of that git leaves.
  stub(
    'docker',
    `for arg in "$@"; do case "$arg" in *:/build) work=\${arg%:/build};; GIT_VERSION=*) version=\${arg#GIT_VERSION=};; esac; done
mkdir -p "$work/git-root/usr/bin" "$work/git-root/usr/libexec/git-core" "$work/git-root/usr/share/git-core/templates"
printf '#!/bin/sh\\necho "git version %s"\\n' "$version" > "$work/git-root/usr/bin/git"; chmod +x "$work/git-root/usr/bin/git"`,
  )
  stub('readelf', setup.dynamic === undefined ? 'true' : `case "$2" in *${setup.dynamic}) echo '      [Requesting program interpreter: /lib64/ld-linux-x86-64.so.2]';; esac`)
  const dest = join(dir, 'tools')
  const ran = spawnSync('bash', [join(checks, 'static-tools.sh'), dest], { encoding: 'utf8', env: { ...process.env, PATH: `${stubs}:${process.env.PATH ?? ''}` } })
  return { ...ran, dest, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '' }
}

test('the committed lock pins jq and git each by version and a SHA-256 (#548)', () => {
  const pins = readFileSync(LOCK, 'utf8')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
  expect(pins).toHaveLength(2)
  expect(pins[0]).toMatch(/^[0-9a-f]{64} {2}jq-\d+\.\d+\.\d+-linux-amd64$/)
  expect(pins[1]).toMatch(/^[0-9a-f]{64} {2}git-\d+\.\d+\.\d+\.tar\.xz$/)
  // git is built in an image pinned by digest, never by a tag that moves.
  expect(readFileSync(SCRIPT, 'utf8')).toMatch(/^ALPINE=alpine@sha256:[0-9a-f]{64}$/m)
})

test('a download that does not match its committed SHA-256 stops the script before anything is built or installed (#548)', () => {
  const ran = run({ lock: 'committed' })
  expect(ran.status).not.toBe(0)
  expect(ran.stdout + ran.stderr).toMatch(/FAILED/)
  expect(ran.calls).not.toContain('docker ')
  expect(existsSync(ran.dest)).toBe(false)
})

test('downloads that match their pins give bin/jq and bin/git at the pinned versions, with git built in the pinned image (#548)', () => {
  const ran = run()
  expect(ran.status, ran.stderr).toBe(0)
  expect(ran.stdout).toContain('static-tools: jq 1.8.2 and git 2.56.1, static, in')
  expect(spawnSync(join(ran.dest, 'bin', 'jq'), ['--version'], { encoding: 'utf8' }).stdout).toBe('jq-1.8.2\n')
  expect(spawnSync(join(ran.dest, 'bin', 'git'), ['--version'], { encoding: 'utf8' }).stdout).toBe('git version 2.56.1\n')
  expect(existsSync(join(ran.dest, 'libexec', 'git-core'))).toBe(true)
  expect(ran.calls).toContain('curl -fsSL --retry 3 --proto =https --tlsv1.2 -o')
  expect(ran.calls).toMatch(/docker run --rm .* alpine@sha256:[0-9a-f]{64} sh -euc/)
})

test('a program that is not statically linked is refused: the command cell carries no libraries for it (#548)', () => {
  const ran = run({ dynamic: 'bin/git' })
  expect(ran.status).not.toBe(0)
  expect(ran.stderr).toContain('bin/git is dynamically linked')
})
