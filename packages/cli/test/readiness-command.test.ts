import { existsSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

const URL_LINE = `calls ${['http:', '//api.example.com/v1'].join('')} and ${['http:', '//api.example.com'].join('')}`

function capture(): { lines: string[]; writer: Writer } {
  const lines: string[] = []
  return { lines, writer: { write: (chunk) => lines.push(chunk) } }
}

async function repoWithCompose(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-cli-readiness-'))
  await writeFile(
    join(dir, 'docker-compose.yml'),
    'services:\n  admin:\n    image: admin:latest\n    healthcheck: {}\n',
    'utf8',
  )
  await writeFile(join(dir, 'config.ts'), `${URL_LINE}\n`, 'utf8')
  return dir
}

test('qare readiness prints a report and exits 0 with no verdict', async () => {
  const repo = await repoWithCompose()
  const { lines, writer } = capture()
  const code = await main(['readiness', repo], writer)
  expect(code).toBe(0)
  const report = lines.join('')
  expect(report).toContain('# QARE readiness report')
  expect(report).toContain('## Boot')
  expect(report).toContain('admin: admin:latest, healthcheck: yes')
  expect(report).toContain(['http:', '//api.example.com'].join(''))
  expect(report.toLowerCase()).not.toContain('verdict')
})

test('qare readiness --out writes the same report to a file', async () => {
  const repo = await repoWithCompose()
  const outPath = join(repo, 'docs', 'readiness.md')
  const { lines, writer } = capture()
  const code = await main(['readiness', repo, '--out', outPath], writer)
  expect(code).toBe(0)
  expect(lines.join('')).toContain(`report ${outPath}`)
  expect(existsSync(outPath)).toBe(true)
  const fileReport = await readFile(outPath, 'utf8')
  expect(fileReport).toContain('# QARE readiness report')
  expect(fileReport.toLowerCase()).not.toContain('verdict')
})

test('qare readiness defaults to the working directory', async () => {
  const repo = await repoWithCompose()
  const previousCwd = process.cwd()
  try {
    process.chdir(repo)
    // What the command reports is process.cwd(), which is the REAL path: on
    // macOS the temp directory is /var/..., a symlink to /private/var/..., and
    // chdir resolves it. Comparing against the unresolved path passed on Linux
    // and failed on every Mac.
    const reported = process.cwd()
    const { lines, writer } = capture()
    const code = await main(['readiness'], writer)
    expect(code).toBe(0)
    expect(lines.join('')).toContain(`Repo: ${reported}`)
  } finally {
    process.chdir(previousCwd)
  }
})

test('qare readiness exits 4 for a missing path', async () => {
  const errors = capture()
  const code = await main(['readiness', '/definitely/not/here'], capture().writer, errors.writer)
  expect(code).toBe(4)
  expect(errors.lines.join('')).toMatch(/does not exist/)
})

test('qare readiness exits 4 for an unknown flag', async () => {
  const repo = await repoWithCompose()
  const errors = capture()
  const code = await main(['readiness', repo, '--wat'], capture().writer, errors.writer)
  expect(code).toBe(4)
  expect(errors.lines.join('')).toMatch(/unknown readiness flag/)
})

test('qare readiness rejects more than one path', async () => {
  const repo = await repoWithCompose()
  const errors = capture()
  const code = await main(['readiness', repo, '/also/here'], capture().writer, errors.writer)
  expect(code).toBe(4)
  expect(errors.lines.join('')).toMatch(/at most one path/)
})

test('qare readiness unparseable compose exits 4 with a named error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qare-cli-readiness-'))
  await writeFile(join(dir, 'compose.yml'), 'services: [broken', 'utf8')
  const errors = capture()
  const code = await main(['readiness', dir], capture().writer, errors.writer)
  expect(code).toBe(4)
  expect(errors.lines.join('')).toMatch(/not valid YAML/)
})

test('init and readiness name workflow, browser and outbound setup gaps without changing the profile', async () => {
  const repo = await repoWithCompose()
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(repo, '.github/workflows'), { recursive: true })
  const yaml = [
    'services:',
    '  web:',
    '    build: { context: ., dockerfile: Dockerfile.qa }',
    '    ports: ["3000:3000"]',
    '    environment: { CHROME_BIN: /usr/bin/chromium, SE_CHROMEDRIVER: /usr/bin/chromedriver }',
    '  storage:',
    '    image: rustfs/rustfs:1.0.0',
  ].join('\n')
  await writeFile(join(repo, 'docker-compose.yml'), yaml)
  await writeFile(join(repo, 'Dockerfile.qa'), 'FROM node\n# RUN apt-get install chromium-driver\nRUN chromedriver --version\nENV CHROME_BIN=/usr/bin/chromium\n')
  const workflow = join(repo, '.github/workflows/qare.yml')
  const broken = 'on: push\njobs:\n  verify:\n    uses: ViviDynamics/qare/.github/workflows/pipeline.yml@2026.12.1\n    with: { qare-ref: 2026.12.2 }\n'
  await writeFile(workflow, broken)
  for (const cmd of ['init', 'readiness']) {
    const run = capture()
    expect(await main([cmd, repo], run.writer)).toBe(0)
    const report = run.lines.join('')
    expect(report).toContain('add a pull_request trigger')
    expect(report).toContain('match qare-ref')
    expect(report).toContain('pass model-key')
    expect(report).toContain('install chromium-driver')
    expect(report).toContain('install the browser')
    expect(report).toContain('outbound.hosts')
    expect(report).toContain('chromium-headless-shell')
    expect(report).toContain('version.rustfs.com')
    expect(report).toContain('RUSTFS_CHECK_UPDATE')
    expect(report).toContain('qare rehearse')
    expect(await readFile(workflow, 'utf8')).toBe(broken)
  }
  await writeFile(workflow, broken.replace('on: push', 'on: [pull_request]').replace('2026.12.2', '2026.12.1') +
    '    secrets: inherit\n')
  await writeFile(join(repo, 'docker-compose.yml'), yaml.replace('/usr/bin/chromium,', '/usr/bin/chromium-headless-shell,') +
    '\n    environment: ["RUSTFS_CHECK_UPDATE=false"]\n')
  await writeFile(join(repo, 'Dockerfile.qa'), 'FROM node\nRUN apt-get install -y chromium-headless-shell chromium-driver\n')
  const fixed = capture()
  expect(await main(['readiness', repo], fixed.writer)).toBe(0)
  expect(fixed.lines.join('')).not.toMatch(/add a pull_request trigger|match qare-ref|pass model-key|install chromium-driver|version\.rustfs\.com|background requests/)
})

test('readiness ignores a commented caller and detects a job-level caller under a different name', async () => {
  const { mkdir } = await import('node:fs/promises')
  const repo = await repoWithCompose()
  await mkdir(join(repo, '.github/workflows'), { recursive: true })
  const path = join(repo, '.github/workflows/other.yaml')
  await writeFile(path, '# uses: ViviDynamics/qare/.github/workflows/pipeline.yml@2026.12.1')
  const absent = capture()
  expect(await main(['readiness', repo], absent.writer)).toBe(0)
  expect(absent.lines.join('')).toContain('no QARE caller')
  await writeFile(path, 'on: pull_request\njobs:\n  verify:\n    uses: ViviDynamics/qare/.github/workflows/pipeline.yml@2026.12.1\n')
  const present = capture()
  expect(await main(['readiness', repo], present.writer)).toBe(0)
  expect(present.lines.join('')).not.toContain('no QARE caller')
  expect(present.lines.join('')).toContain('match qare-ref')
})

test('readiness checks a Compose checkout before init writes a profile', async () => {
  const repo = await repoWithCompose()
  await writeFile(join(repo, 'docker-compose.yml'), [
    'services:', '  web:', '    environment: ["CHROME_BIN=/usr/bin/chromium"]',
    '  storage:', '    image: rustfs/rustfs:1',
  ].join('\n'))
  const { lines, writer } = capture()
  expect(await main(['readiness', repo], writer)).toBe(0)
  expect(lines.join('')).toContain('install chromium-driver')
  expect(lines.join('')).toContain('RUSTFS_CHECK_UPDATE')
  expect(existsSync(join(repo, '.qa'))).toBe(false)
})

test('init recognizes an inline job under another workflow name and avoids a duplicate run', async () => {
  const repo = await repoWithCompose()
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(repo, '.github/workflows'), { recursive: true })
  await writeFile(join(repo, '.github/workflows/build.yml'),
    'on: pull_request\njobs:\n  verify: {uses: ViviDynamics/qare/.github/workflows/pipeline.yml@2026.12.1}\n')
  const { writer } = capture()
  expect(await main(['init', repo], writer)).toBe(0)
  expect(existsSync(join(repo, '.github/workflows/qare.yml'))).toBe(false)
})
