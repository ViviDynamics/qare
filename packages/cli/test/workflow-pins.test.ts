import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { parse } from 'yaml'

// #310: what the workflows trust, and what they are allowed to do. An action
// named by a tag is whatever that tag points at today, so every action is
// named by its commit. pnpm is the one package.json names, by version and
// hash. A job holds a write permission only where it writes, and a workflow
// that tags and releases starts for the default branch alone.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const workflowDir = join(repoRoot, '.github', 'workflows')

interface Step {
  name?: string
  uses?: string
  run?: string
  if?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
  'working-directory'?: string
}
interface Job {
  name?: string
  if?: string
  uses?: string
  permissions?: Record<string, string>
  steps?: Step[]
}
interface Workflow {
  on: Record<string, unknown>
  permissions?: Record<string, string>
  jobs: Record<string, Job>
}

const files = readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name)).sort()
const text = (name: string): string => readFileSync(join(workflowDir, name), 'utf8')
const load = (name: string): Workflow => parse(text(name)) as Workflow

test('every workflow file is read: none is left out of these checks', () => {
  expect(files).toEqual(['auto-tag.yml', 'benchmark.yml', 'ci.yml', 'disclosure-guard.yml', 'pipeline.yml', 'promote.yml', 'qare.yml', 'release.yml', 'skills.yml', 'sweep.yml'])
})

test('every action outside this repository is named by a full commit, with its version beside it', () => {
  let seen = 0
  for (const name of files) {
    // Read as text, line by line: the version is a comment, which a parser drops.
    for (const [index, line] of text(name).split('\n').entries()) {
      const match = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(line)
      if (match === null) continue
      const [, target = '', rest = ''] = match
      const where = `${name}:${index + 1} ${target}`
      // A workflow or an action of this repository travels with the commit that names it.
      if (target.startsWith('./')) continue
      seen += 1
      expect(target, `${where} must name a commit, never a tag or a branch`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
      expect(rest, `${where} must carry its version as a trailing comment`).toMatch(/^\s+# v\d+\.\d+\.\d+$/)
    }
    // And nothing names one where the line reader would not see it.
    const uses = JSON.stringify(load(name)).match(/"uses":"[^"]+"/g) ?? []
    for (const entry of uses) expect(entry, name).toMatch(/^"uses":"(\.\/[^"]+|[\w.-]+\/[\w./-]+@[0-9a-f]{40})"$/)
  }
  expect(seen).toBeGreaterThan(40)
})

test('one action is one commit everywhere: no two workflows run different code under one name', () => {
  const commits = new Map<string, Set<string>>()
  for (const name of files)
    for (const match of text(name).matchAll(/uses:\s*([\w.-]+\/[\w./-]+)@([0-9a-f]{40})/g)) {
      const [, action = '', commit = ''] = match
      commits.set(action, (commits.get(action) ?? new Set()).add(commit))
    }
  for (const [action, set] of commits) expect([...set], action).toHaveLength(1)
})

// #473: GitHub runs a Node 20 action on Node 24 and annotates every job that
// uses one, in qare's runs and in every caller's. Each action is named here
// with the first major whose action.yml runs on node24, so a pin to an older
// release, or an action nobody has checked, fails here instead of in a run.
const NODE24_MAJOR: Record<string, number> = {
  'actions/checkout': 5,
  'actions/setup-node': 5,
  'actions/upload-artifact': 6,
  'actions/download-artifact': 7,
  'actions/cache/restore': 5,
  'actions/cache/save': 5,
  'docker/setup-qemu-action': 4,
  'docker/setup-buildx-action': 4,
  'docker/login-action': 4,
  'docker/build-push-action': 7,
  // A composite action: v4 runs actions/attest v4, which is node24 (#539).
  'actions/attest-build-provenance': 4,
}

// The caller snippets in the docs are copied as they stand, so they are held
// to the same pins as the workflows.
const pinnedSources = [...files.map((name) => ({ name, body: text(name) })), { name: 'docs/pipeline.md', body: readFileSync(join(repoRoot, 'docs', 'pipeline.md'), 'utf8') }]

test('every action runs on Node 24: its pinned version is at least the first major that does', () => {
  let seen = 0
  for (const { name, body } of pinnedSources)
    for (const match of body.matchAll(/uses:\s*([\w.-]+\/[\w./-]+)@[0-9a-f]{40}\s+# v(\d+)\.\d+\.\d+/g)) {
      const [, action = '', major = ''] = match
      seen += 1
      expect(Object.keys(NODE24_MAJOR), `${name}: ${action} has not been checked for its Node 24 release`).toContain(action)
      expect(Number(major), `${name}: ${action} v${major} runs on Node 20`).toBeGreaterThanOrEqual(NODE24_MAJOR[action] ?? Infinity)
    }
  expect(seen).toBeGreaterThan(40)
})

test('the docs pin each action to the commit the workflows run', () => {
  const commits = new Map<string, string>()
  for (const name of files)
    for (const match of text(name).matchAll(/uses:\s*([\w.-]+\/[\w./-]+)@([0-9a-f]{40})/g)) commits.set(match[1] ?? '', match[2] ?? '')
  const docs = pinnedSources.find((source) => source.name === 'docs/pipeline.md')?.body ?? ''
  let seen = 0
  for (const match of docs.matchAll(/uses:\s*([\w.-]+\/[\w./-]+)@([0-9a-f]{40})/g)) {
    seen += 1
    expect(match[2], `docs/pipeline.md ${match[1] ?? ''}`).toBe(commits.get(match[1] ?? ''))
  }
  expect(seen).toBeGreaterThan(0)
})

// setup-node v5 and later restore and save an npm cache on their own when the
// package.json in the working directory names npm. In pipeline.yml that file
// is the caller's, so a caller could turn a cache on in a job that holds a
// token or runs pull request code. Every use turns it off by name.
test('no setup-node turns on a dependency cache of its own', () => {
  let seen = 0
  for (const { name, body } of pinnedSources) {
    const yaml = name.endsWith('.md') ? [...body.matchAll(/```yaml\n([\s\S]*?)```/g)].map((block) => block[1] ?? '') : [body]
    for (const source of yaml) {
      const parsed = parse(source) as unknown
      const steps: Step[] = []
      const walk = (value: unknown): void => {
        if (Array.isArray(value)) value.forEach(walk)
        else if (value !== null && typeof value === 'object') {
          const step = value as Step
          if (typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node@')) steps.push(step)
          Object.values(value).forEach(walk)
        }
      }
      walk(parsed)
      for (const step of steps) {
        seen += 1
        expect(step.with?.['package-manager-cache'], `${name}: ${step.uses ?? ''}`).toBe(false)
        expect(Object.keys(step.with ?? {}), `${name}: ${step.uses ?? ''}`).not.toContain('cache')
      }
    }
  }
  expect(seen).toBeGreaterThan(14)
})

const ENABLE = 'Enable the pnpm package.json names'
const temporaryDirectories: string[] = []
const temporaryDirectory = (prefix: string): string => {
  const path = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(path)
  return path
}
afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
})

test('pnpm is the one package.json names, by version and hash, and no action installs it', () => {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { packageManager?: string }
  // The hash is what corepack checks the download against.
  expect(manifest.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/)
  // The image reads the same manifest through Corepack, including its hash.
  const recipe = readFileSync(join(repoRoot, 'images', 'core', 'Dockerfile'), 'utf8')
  expect(recipe).toContain('COPY package.json')
  expect(recipe).toContain('corepack enable')
  expect(recipe).not.toContain('npm install --global pnpm')
  for (const name of files) {
    expect(text(name), name).not.toMatch(/pnpm\/action-setup/)
    for (const [id, job] of Object.entries(load(name).jobs)) {
      const steps = job.steps ?? []
      const first = steps.findIndex((step) => /(^|\s)pnpm\s/.test(step.run ?? '') && step.name !== ENABLE)
      if (first === -1) continue
      const enable = steps.findIndex((step) => step.name === ENABLE)
      expect(enable, `${name} ${id} runs pnpm and never enables it`).toBeGreaterThan(-1)
      expect(enable, `${name} ${id}`).toBeLessThan(first)
      // corepack ships with node, so node is set up first.
      const setup = steps.findIndex((step) => step.uses?.startsWith('actions/setup-node@'))
      expect(setup, `${name} ${id} must set up node`).toBeGreaterThan(-1)
      expect(setup, `${name} ${id}`).toBeLessThan(enable)
      const run = steps[enable]?.run ?? ''
      expect(run, `${name} ${id}`).toContain('corepack enable')
      // The version that resolved is held to the one package.json names.
      expect(run.replace(/\s+/g, ' '), `${name} ${id}`).toContain('if [ "$found" != "$wanted" ]; then')
      // Where qare is checked out beside another tree, pnpm runs in qare's
      // directory: corepack reads the nearest package.json, and the other
      // tree's is not qare's to obey.
      const beside = steps.some((step) => step.with?.path === '.qare-pipeline')
      for (const step of steps.filter((candidate) => /(^|\s)pnpm\s/.test(candidate.run ?? '')))
        expect(step['working-directory'], `${name} ${id}: ${step.name ?? step.run ?? ''}`).toBe(beside ? '.qare-pipeline' : undefined)
    }
  }
})

test('the enabling step stops when the pnpm that resolved is not the one package.json names', () => {
  const runs = new Set(files.flatMap((name) => Object.values(load(name).jobs).flatMap((job) =>
    (job.steps ?? []).filter((step) => step.name === ENABLE).map((step) => step.run ?? 'exit 99'))))
  const attempt = (run: string, resolved: string, packageManager: string | undefined, corepackExit = 0, allocationExit?: number) => {
    const cwd = temporaryDirectory('qare-pnpm-')
    const bin = temporaryDirectory('qare-pnpm-bin-')
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'x', ...(packageManager === undefined ? {} : { packageManager }) }))
    writeFileSync(join(bin, 'corepack'), `#!/bin/sh\nexit ${corepackExit}\n`, { mode: 0o755 })
    if (allocationExit !== undefined) writeFileSync(join(bin, 'mktemp'), `#!/bin/sh\nexit ${allocationExit}\n`, { mode: 0o755 })
    writeFileSync(join(cwd, 'github-env'), '')
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\necho ${resolved}\n`, { mode: 0o755 })
    return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], {
      cwd,
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: cwd, GITHUB_ENV: join(cwd, 'github-env') },
      encoding: 'utf8',
    })
  }
  expect(runs.size).toBeGreaterThan(0)
  for (const run of runs) {
    expect(attempt(run, '12.5.1', `pnpm@12.5.1+sha512.${'a'.repeat(128)}`).status).toBe(0)
    expect(attempt(run, '12.5.1', 'pnpm@12.5.1').status).toBe(0)
    const other = attempt(run, '9.0.0', `pnpm@12.5.1+sha512.${'a'.repeat(128)}`)
    expect(other.status).toBe(1)
    expect(other.stdout).toMatch(/^::error::.*pnpm@9\.0\.0.*pnpm@12\.5\.1/m)
    expect(attempt(run, '12.5.1', undefined).status).toBe(1)
    expect(attempt(run, '12.5.1', 'pnpm@12.5.1', 17).status).toBe(17)
    expect(attempt(run, '12.5.1', 'pnpm@12.5.1', 0, 23).status).toBe(23)
  }
})

test('each pnpm job uses a fresh corepack directory and hands it to later steps', () => {
  for (const name of files)
    for (const [id, job] of Object.entries(load(name).jobs)) {
      const step = job.steps?.find((candidate) => candidate.name === ENABLE)
      if (step === undefined) continue
      const cwd = temporaryDirectory('qare-corepack-')
      const bin = temporaryDirectory('qare-corepack-bin-')
      const envFile = join(cwd, 'github-env')
      writeFileSync(envFile, '')
      writeFileSync(join(cwd, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.5.1' }))
      writeFileSync(join(bin, 'corepack'), '#!/bin/sh\n[ -d "$COREPACK_HOME" ] && [ "$COREPACK_HOME" != "$RUNNER_TEMP/old-cache" ]\n', { mode: 0o755 })
      writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho 12.5.1\n', { mode: 0o755 })
      const homes: string[] = []
      for (let attempt = 0; attempt < 2; attempt += 1) {
        writeFileSync(envFile, '')
        const ran = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run ?? 'exit 99'], {
          cwd,
          env: { PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: cwd, GITHUB_ENV: envFile, COREPACK_HOME: join(cwd, 'old-cache') },
          encoding: 'utf8',
        })
        expect(ran.status, `${name} ${id}: ${ran.stderr}`).toBe(0)
        const home = /^COREPACK_HOME=(.+)$/m.exec(readFileSync(envFile, 'utf8'))?.[1]
        expect(home, `${name} ${id}`).toMatch(new RegExp(`^${cwd}/qare-corepack\\.`))
        homes.push(home ?? '')
      }
      expect(homes[0], `${name} ${id}`).not.toBe(homes[1])
    }
})

const WRITES = /secrets\.|github\.token/

test('no job that holds a write permission or reads a secret restores a dependency cache', () => {
  for (const name of files) {
    const workflow = load(name)
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const permissions = job.permissions ?? workflow.permissions ?? {}
      const writes = Object.values(permissions).includes('write')
      if (!writes && !WRITES.test(JSON.stringify(job))) continue
      for (const step of job.steps ?? []) {
        expect(step.uses ?? '', `${name} ${id}`).not.toMatch(/^actions\/cache(\/|@)/)
        expect(Object.keys(step.with ?? {}), `${name} ${id}: ${step.name ?? step.uses ?? ''} restores a cache`).not.toContain('cache')
      }
    }
  }
})

test('the release workflow reads by default, and only the job that creates the release may write the repository', () => {
  const release = load('release.yml')
  expect(release.permissions).toEqual({ contents: 'read' })
  const writers = Object.entries(release.jobs)
    .filter(([, job]) => job.permissions?.contents === 'write')
    .map(([id]) => id)
  expect(writers).toEqual(['release'])
  expect(release.jobs.release?.permissions).toEqual({ contents: 'write' })
  // The images job pushes packages and nothing else.
  expect(release.jobs.images?.permissions).toEqual({ contents: 'read', packages: 'write' })
  // The guest's job pushes one package and attests it (#539); its check reads.
  expect(release.jobs['vm-image']?.permissions).toEqual({ contents: 'read', packages: 'write', 'id-token': 'write', attestations: 'write' })
  expect(release.jobs['vm-check']?.permissions).toEqual({ contents: 'read', attestations: 'read', packages: 'read' })
  // No checkout leaves a token in .git/config: nothing here pushes with git.
  let checkouts = 0
  for (const [id, job] of Object.entries(release.jobs))
    for (const step of job.steps ?? []) {
      if (!step.uses?.startsWith('actions/checkout@')) continue
      checkouts += 1
      expect(step.with?.['persist-credentials'], `release.yml ${id}`).toBe(false)
      expect(JSON.stringify(job.steps), `release.yml ${id} pushes with git`).not.toMatch(/git push/)
    }
  expect(checkouts).toBe(5)
})

test('a manual run of auto-tag starts the tagging job for main alone', () => {
  const condition = (load('auto-tag.yml').jobs.tag?.if ?? '').replace(/\s+/g, ' ').trim()
  expect(condition).toBe(
    "(github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main') || ( github.event_name == 'workflow_run' && github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == 'main' && github.event.workflow_run.head_repository.full_name == github.repository )",
  )
})

test('auto-tag holds the version it read to CalVer before anything is written to the job\'s environment', () => {
  const step = load('auto-tag.yml').jobs.tag?.steps?.find((candidate) => candidate.name === 'Read the version package.json carries')
  const attempt = (version: unknown) => {
    const cwd = temporaryDirectory('qare-auto-tag-')
    const env = join(cwd, 'github-env')
    writeFileSync(env, '')
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'x', version }))
    const ran = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step?.run ?? 'exit 99'], {
      cwd,
      env: { PATH: process.env.PATH ?? '', GITHUB_ENV: env },
      encoding: 'utf8',
    })
    return { status: ran.status, stdout: ran.stdout, written: readFileSync(env, 'utf8') }
  }
  expect(attempt('2026.10.44')).toMatchObject({ status: 0, written: 'version=2026.10.44\n' })
  for (const version of ['1.2.3', '2026.10', '2026.10.44-rc1', '2026.10.44\ntagged=true', '2026.10.44\nGH_TOKEN=x', ' 2026.10.44', '', undefined, 20261044]) {
    const refused = attempt(version)
    expect(refused.status, JSON.stringify(version)).toBe(1)
    expect(refused.written, JSON.stringify(version)).toBe('')
    expect(refused.stdout, JSON.stringify(version)).toMatch(/^::error::.*not a CalVer version/m)
  }
})
