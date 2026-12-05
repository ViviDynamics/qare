import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

// #470: one check that printed NUL bytes stopped the sweep before the upload,
// so the run published no evidence and no verdict. The pipeline's order is
// run, redact (fail closed), upload, judge: the redact step passing is what
// lets the upload go, and judge writing judged-result.json is the verdict.

const HEALTH_URL = ['http:', '//localhost:3000/up'].join('')

function capture(): { text: () => string; writer: Writer } {
  const lines: string[] = []
  return { text: () => lines.join(''), writer: { write: (chunk) => lines.push(chunk) } }
}

const made: string[] = []
afterEach(async () => {
  await Promise.all(made.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function job(): Promise<{ jobPath: string; evidence: string }> {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-cli-binary-'))
  made.push(repoPath)
  const evidence = join(repoPath, 'evidence')
  const jobPath = join(repoPath, 'job.yml')
  await writeFile(
    jobPath,
    [
      'id: job-binary',
      `repoPath: ${repoPath}`,
      'baseRef: origin/main',
      'headRef: HEAD',
      'profile:',
      '  inline:',
      '    app:',
      '      boot: { compose: compose.qa.yaml, service: web }',
      `      health: { http: "${HEALTH_URL}", timeout: 5s }`,
      '      seed: { command: "true" }',
      '      login: { fixture: fixtures/users.yml, role: admin }',
      '    stubs: []',
      '    visual: { widths: [1440], themes: [light] }',
      '    suites: []',
      '    base: { criteria: none }',
      'criteria:',
      '  - id: noisy',
      '    text: the noisy check runs',
      '    checks:',
      '      - { kind: command, run: "head -c 32 /dev/zero" }',
      '  - id: quiet',
      '    text: the quiet check runs',
      '    checks:',
      '      - { kind: command, run: "echo still here" }',
      `evidenceDir: ${evidence}`,
      'post: none',
    ].join('\n') + '\n',
  )
  return { jobPath, evidence }
}

const boot = {
  runCompose: async () => ({ code: 0, stdout: '', stderr: '' }),
  probe: async () => ({ ok: true }),
  pollIntervalMs: 1,
}

test('a check that prints NUL bytes leaves evidence that redacts, and the verdict is written (#470)', async () => {
  const { jobPath, evidence } = await job()

  expect(await main(['run', '--job', jobPath], capture().writer, capture().writer, boot)).toBe(0)
  const redact = capture()
  expect(await main(['redact', '--evidence', evidence, '--profile', join(evidence, '..', '.qa')], redact.writer, capture().writer)).toBe(0)
  expect(await main(['judge', '--result', join(evidence, 'result.json'), '--runner', 'none'], capture().writer, capture().writer)).toBe(0)

  const stdout = await readFile(join(evidence, 'head', 'checks', 'noisy', '0', 'stdout.txt'), 'utf8')
  expect(stdout).toContain('[binary output: the command check at checks/noisy/0 (head -c 32 /dev/zero) wrote 32 bytes to stdout')
  expect(await readFile(join(evidence, 'head', 'checks', 'quiet', '0', 'stdout.txt'), 'utf8')).toBe('still here\n')
  const judged = JSON.parse(await readFile(join(evidence, 'judged-result.json'), 'utf8')) as { verdict: string; criteria: Array<{ id: string; outcome: string }> }
  expect(judged.verdict).toBe('passed')
  expect(judged.criteria.map((criterion) => [criterion.id, criterion.outcome])).toEqual([
    ['noisy', 'proven'],
    ['quiet', 'proven'],
  ])
})

test('an unrelated binary file in the evidence still makes redact refuse (#470)', async () => {
  const { jobPath, evidence } = await job()
  expect(await main(['run', '--job', jobPath], capture().writer, capture().writer, boot)).toBe(0)
  await writeFile(join(evidence, 'head', 'checks', 'quiet', '0', 'core.dump'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00, 0xff]))
  const err = capture()

  const code = await main(['redact', '--evidence', evidence, '--profile', join(evidence, '..', '.qa')], capture().writer, err.writer)

  expect(code).not.toBe(0)
  expect(err.text()).toContain(`${join('head', 'checks', 'quiet', '0', 'core.dump')} is neither text nor an image`)
})
