import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { MANIFEST, hashOf } from './workspace-manifest.mjs'

// Packs the built workspace for qare's own unit-test check (#523). Run by the
// build job of .github/workflows/qare.yml after `pnpm install --frozen-lockfile
// && pnpm build`, from the repository root:
//
//   node .qa/checks/pack-workspace.mjs qare-artefacts/workspace.tar.gz
//
// The archive holds the whole tree as it stands, node_modules and dist
// included, and a manifest of every tracked file's hash at the commit built,
// so the check can refuse a build made from sources other than the checkout
// it is asked about. The repository's .git and the output's own directory are
// left out.

const out = process.argv[2]
if (process.argv.length !== 3 || out === undefined || out === '') {
  console.error('usage: node .qa/checks/pack-workspace.mjs <out.tar.gz>')
  process.exit(2)
}
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter((path) => path !== '')
const files = {}
for (const path of tracked) files[path] = hashOf(root, path)

const target = resolve(out)
const under = relative(root, target)
const excluded = ['./.git']
// The archive is written inside the tree it packs: its directory stays out of it.
if (!under.startsWith('..') && !isAbsolute(under)) excluded.push(`./${under.split(/[\\/]/)[0]}`)
mkdirSync(dirname(target), { recursive: true })
const staging = mkdtempSync(join(tmpdir(), 'qare-pack-'))
try {
  writeFileSync(join(staging, MANIFEST), `${JSON.stringify({ commit, files }, null, 2)}\n`)
  execFileSync(
    'tar',
    ['-czf', target, ...excluded.map((path) => `--exclude=${path}`), '-C', root, '.', '-C', staging, MANIFEST],
    // macOS tar would add AppleDouble entries for extended attributes.
    { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } },
  )
} finally {
  rmSync(staging, { recursive: true, force: true })
}
console.log(`packed ${commit}: ${tracked.length} tracked files, with node_modules and the build, into ${out}`)
