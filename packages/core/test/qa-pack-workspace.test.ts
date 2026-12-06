import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'

// The build job's pack of the workspace for qare's own unit-test check
// (#523): pack-workspace.mjs reads the commit and the tracked files from git,
// which the image the check runs in does not carry, so this file is CI's
// alone. The check's side is qa-unit-test-check.test.ts.

const checks = fileURLToPath(new URL('../../../.qa/checks/', import.meta.url))
const made: string[] = []

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
}

test('the build job packs the tree with a manifest of the commit it built', () => {
  const repo = mkdtempSync(join(tmpdir(), 'qare-pack-repo-'))
  made.push(repo)
  mkdirSync(join(repo, '.qa', 'checks'), { recursive: true })
  for (const script of ['pack-workspace.mjs', 'workspace-manifest.mjs']) cpSync(join(checks, script), join(repo, '.qa', 'checks', script))
  mkdirSync(join(repo, 'packages', 'demo', 'src'), { recursive: true })
  writeFileSync(join(repo, 'packages', 'demo', 'src', 'sum.ts'), 'export const sum = (a: number, b: number): number => a + b\n')
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\nqare-artefacts/\n')
  git(repo, 'init', '-q')
  git(repo, 'add', '-A')
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'demo')
  // What install and build leave beside the tracked tree: packed, not listed.
  mkdirSync(join(repo, 'packages', 'demo', 'node_modules', 'left-pad'), { recursive: true })
  writeFileSync(join(repo, 'packages', 'demo', 'node_modules', 'left-pad', 'index.js'), 'export default 1\n')

  const said = execFileSync(process.execPath, ['.qa/checks/pack-workspace.mjs', 'qare-artefacts/workspace.tar.gz'], { cwd: repo, encoding: 'utf8' })
  const commit = git(repo, 'rev-parse', 'HEAD').trim()
  expect(said).toContain(`packed ${commit}`)
  const archive = join(repo, 'qare-artefacts', 'workspace.tar.gz')
  const listed = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).split('\n')
  expect(listed).toContain('.qare-build.json')
  expect(listed).toContain('./packages/demo/node_modules/left-pad/index.js')
  expect(listed.some((entry) => entry.startsWith('./.git/') || entry.startsWith('./qare-artefacts'))).toBe(false)
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', archive, '.qare-build.json'], { encoding: 'utf8' }))
  expect(manifest.commit).toBe(commit)
  expect(Object.keys(manifest.files).sort()).toEqual(git(repo, 'ls-files').trim().split('\n').sort())
  expect(manifest.files['packages/demo/src/sum.ts']).toMatch(/^[0-9a-f]{64}$/)
  // The pack leaves the tree as it was: the manifest is staged outside it.
  expect(git(repo, 'status', '--porcelain')).toBe('')
})
