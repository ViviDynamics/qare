import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { criteriaFromIssue, criteriaFromIssues, criteriaFromPullRequest, linkedIssues } from '@qare/core'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { parse } from 'yaml'
import { main } from '../src/index.js'

const agent = '.agents/skills/qare-author/SKILL.md'
const claude = '.claude/skills/qare-author/SKILL.md'
let root: string
let repo: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'qare-author-'))
  repo = join(root, 'project')
  await mkdir(repo)
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function init(...flags: string[]) {
  let out = ''
  let err = ''
  const code = await main(['init', repo, ...flags], { write: s => { out += s } }, { write: s => { err += s } })
  return { code, out, err }
}

const target = ['--target', ['https:', '', 'example.test'].join('/')]
const read = (path: string) => readFile(join(repo, path), 'utf8')

// The project path and name returned by OpenCode 2.6.7 skill.list in a fresh
// checkout after each install mode. Check that contract without a client in CI.
async function checkInstalledSkill() {
  const bundled = await readFile(new URL('../skills/qare-author/SKILL.md', import.meta.url), 'utf8')
  const installed = await read(agent)
  expect(installed).toEqual(bundled)
  expect(await read(claude)).toEqual(installed)
  const frontmatter = /^---\n([\s\S]+?)\n---\n/.exec(installed)?.[1]
  const metadata: unknown = parse(frontmatter ?? '')
  expect(metadata).toMatchObject({ name: 'qare-author', description: expect.stringMatching(/\S/) })
}

test('install is opt-in: plain init leaves skills absent or preserves local edits after --author-skill', async () => {
  expect(await init(...target)).toMatchObject({ code: 0, err: '' })
  expect(await readdir(repo)).not.toContain('.agents')
  expect(await readdir(repo)).not.toContain('.claude')
  expect(await readdir(repo)).not.toContain('.opencode')
  const workflow = await read('.github/workflows/qare.yml')
  expect(await init('--author-skill', ...target)).toMatchObject({ code: 0, err: '' })
  expect(await read('.github/workflows/qare.yml')).toEqual(workflow)
  await checkInstalledSkill()

  await writeFile(join(repo, agent), 'custom Codex and OpenCode text\n')
  await writeFile(join(repo, claude), 'custom Claude Code text\n')
  expect(await init(...target)).toMatchObject({ code: 0, err: '' })
  expect(await read(agent)).toBe('custom Codex and OpenCode text\n')
  expect(await read(claude)).toBe('custom Claude Code text\n')
})

test('install --author-skill adds matching Codex, Claude Code and OpenCode skills with the profile and workflow', async () => {
  // Projects can expose .agents/skills through OpenCode's native directory.
  await mkdir(join(repo, '.opencode'))
  await symlink('../.agents/skills', join(repo, '.opencode/skills'), 'dir')
  expect(await init(...target, '--author-skill')).toMatchObject({ code: 0, err: '' })
  expect(await read('.qa/config.yml')).toContain('example.test')
  expect(await read('.github/workflows/qare.yml')).toContain('pipeline.yml')
  await checkInstalledSkill()
  expect(await read('.opencode/skills/qare-author/SKILL.md')).toEqual(await read(claude))
})

test('install --author-only supplies OpenCode and Codex via .agents/skills and Claude Code via .claude/skills without a profile or workflow', async () => {
  const result = await init('--author-only')
  expect(result).toMatchObject({ code: 0, err: '' })
  expect(result.out).toContain('qare-author')
  expect((await readdir(repo)).sort()).toEqual(['.agents', '.claude'])
  await checkInstalledSkill()
})

test('install rejects unrelated options in skill-only mode', async () => {
  for (const flags of [target, ['--author-skill'], ['--file-issues', 'owner/repo']]) {
    expect(await init('--author-only', ...flags)).toMatchObject({ code: 4, err: expect.stringContaining('--author-only') })
  }
  expect(await readdir(repo)).toEqual([])
})

test('safety on reinstall keeps identical skills and never overwrites a local edit', async () => {
  expect((await init('--author-only')).code).toBe(0)
  expect((await init('--author-only')).out).not.toContain('wrote ')
  await writeFile(join(repo, claude), 'team instructions')
  await rm(join(repo, '.agents'), { recursive: true })
  expect(await init('--author-skill', ...target)).toMatchObject({ code: 4, err: expect.stringContaining(claude) })
  expect(await read(claude)).toBe('team instructions')
  expect(await readdir(repo)).toEqual(['.claude'])
})

test('safety refuses a dangling link without creating its target', async () => {
  await mkdir(dirname(join(repo, agent)), { recursive: true })
  const missing = join(root, 'missing')
  await symlink(missing, join(repo, agent), 'file')
  expect(await init('--author-only')).toMatchObject({ code: 4, err: expect.stringContaining(agent) })
  expect(await readdir(root)).toEqual(['project'])
  expect(await readdir(repo)).toEqual(['.agents'])
})

test('safety accepts a shared Claude skills directory pointing at the project agent skills', async () => {
  await mkdir(join(repo, '.claude'))
  await symlink('../.agents/skills', join(repo, '.claude/skills'), 'dir')
  expect((await init('--author-only')).code).toBe(0)
  expect(await read(claude)).toEqual(await read(agent))
})

test.each(['.agents', '.claude/skills', dirname(agent), dirname(claude), agent, claude])(
  'safety refuses a link at %s before writing either skill',
  async path => {
    const outside = join(root, 'outside')
    await mkdir(outside)
    await mkdir(dirname(join(repo, path)), { recursive: true })
    await symlink(outside, join(repo, path), 'dir')
    expect(await init('--author-only')).toMatchObject({ code: 4, err: expect.stringContaining(path) })
    expect(await readdir(outside)).toEqual([])
    if (path.startsWith('.claude')) expect(await readdir(repo)).toEqual(['.claude'])
  },
)

test('example guidance distinguishes an absent list from a broken issue and preserves PR-only checks', async () => {
  expect((await init('--author-only')).code).toBe(0)
  const skill = (await read(agent)).replace(/\s+/g, ' ')
  const pr = 'Closes #42\n\n## Acceptance criteria\n- Retrying a delivery queues no second job.'
  expect(linkedIssues(pr)).toEqual([42])
  const issue = (body: string) => criteriaFromIssues([{ name: '#42', body }])
  expect(issue('Review delivery retries')).toEqual([])
  expect(() => issue('## Acceptance criteria\n')).toThrow(/no criteria/)
  expect(skill).toContain('stops collection')
  expect(skill).toContain('Closes #42')
  expect(skill).toContain('preserve every approved PR criterion')
  expect(skill).toContain('only the bullets reach the planner')
  const combined = issue(pr + '\n- A valid delivery queues one job.')
  expect(combined).toHaveLength(2)
  expect(combined).toContainEqual(criteriaFromPullRequest(pr)[0])
})

test('example collects only the intended behavior from a PR or issue, excluding evidence notes', async () => {
  expect((await init('--author-only')).code).toBe(0)
  const skill = await read(agent)
  const example = skill.split('```markdown\n')[1]?.split('```')[0] ?? ''
  expect(example).toContain('## Evidence')
  for (const collect of [criteriaFromIssue, criteriaFromPullRequest]) {
    expect(collect(example).map(c => c.text)).toEqual([
      'When a member stops a timer after 90 minutes, the draft list shows one new entry for 1 h 30 min.',
    ])
  }
})
