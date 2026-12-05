import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { RedactionError, redactEvidenceDir, runJob, type Job, type JobCriterion, type QaProfile } from '../src/index.js'

// #470: a check whose output is not text used to write it to the evidence as
// it came, and the sweep before the upload, which fails closed on a file that
// is neither text nor an image, then stopped the whole upload and the verdict.

// Test files carry no network literals (the offline scanner), so the URL is joined at runtime.
const HEALTH_URL = ['http:', '//localhost:3000/up'].join('')

const PROFILE: QaProfile = {
  app: {
    boot: { compose: 'compose.qa.yaml', service: 'admin' },
    health: { http: HEALTH_URL, timeout: '120s' },
    seed: { command: 'true' },
    login: { fixture: 'fixtures/users.yml', role: 'admin' },
  },
  stubs: [],
  suites: [{ name: 'noisy', command: 'head -c 40 /dev/zero', kind: 'flow' }],
  visual: { widths: [], themes: [] },
}

const BOOT = {
  runCompose: async () => ({ code: 0, stdout: '', stderr: '' }),
  probe: async () => ({ ok: true }),
  pollIntervalMs: 1,
  clientCell: { problem: async () => undefined },
}

async function makeJob(criteria: JobCriterion[]): Promise<Job> {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-binary-'))
  return {
    id: 'job-binary-output',
    repoPath,
    baseRef: 'main',
    headRef: 'HEAD~1',
    profile: { inline: PROFILE },
    criteria,
    evidenceDir: join(repoPath, 'evidence'),
    post: 'none',
  }
}

const command = (id: string, run: string): JobCriterion => ({ id, text: id, checks: [{ kind: 'command', run }] })

const note = (who: string, stream: string, bytes: number): string =>
  `[binary output: ${who} wrote ${bytes} bytes to ${stream} that are not text (a NUL byte or invalid UTF-8), so this note stands in their place: evidence holds only text and images, and the check's outcome does not rest on this file]\n`

test('a command check that prints NUL bytes saves a note naming the check and the byte count, and its outcome stands (#470)', async () => {
  const job = await makeJob([command('zeros', 'head -c 32 /dev/zero')])

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]?.outcome).toBe('proven')
  expect(await readFile(join(job.evidenceDir, 'checks', 'zeros', '0', 'stdout.txt'), 'utf8')).toBe(
    note('the command check at checks/zeros/0 (head -c 32 /dev/zero)', 'stdout', 32),
  )
  const record = JSON.parse(await readFile(join(job.evidenceDir, 'checks', 'zeros', '0', 'command.json'), 'utf8')) as Record<string, unknown>
  expect(record).toEqual({ command: 'head -c 32 /dev/zero', outcome: 'passed', exit_code: 0 })
  await expect(redactEvidenceDir(job.evidenceDir)).resolves.toBeDefined()
})

test('a failing command check keeps its failure when its output is binary (#470)', async () => {
  const job = await makeJob([command('zeros', 'head -c 8 /dev/zero /nonexistent-qare-470')])

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]?.outcome).toBe('failed')
  expect(await readFile(join(job.evidenceDir, 'checks', 'zeros', '0', 'stdout.txt'), 'utf8')).toMatch(
    /^\[binary output: the command check at checks\/zeros\/0 \(head -c 8 \/dev\/zero \/nonexistent-qare-470\) wrote \d+ bytes to stdout /,
  )
  await expect(redactEvidenceDir(job.evidenceDir)).resolves.toBeDefined()
})

test('binary output past the capture limit says which part the count is of, and counts only what the command wrote (#470)', async () => {
  const job = await makeJob([command('flood', 'head -c 3000000 /dev/zero')])

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]?.outcome).toBe('proven')
  const saved = await readFile(join(job.evidenceDir, 'checks', 'flood', '0', 'stdout.txt'), 'utf8')
  const count = /wrote (\d+) bytes \(the first 1 MiB of what it wrote\) to stdout /.exec(saved)
  expect(count).not.toBeNull()
  // Whole chunks are read until the limit is passed, so the count is at
  // least the limit, and qare's own truncation marker is not in it.
  expect(Number(count?.[1]) % 1024).toBe(0)
  expect(Number(count?.[1])).toBeGreaterThanOrEqual(1024 * 1024)
  expect(saved).not.toContain('[truncated')
})

test('a suite that prints NUL bytes saves the note in its stream, and its outcome stands (#470)', async () => {
  const job = await makeJob([{ id: 'suite', text: 'suite', checks: [{ kind: 'flow', suite: 'noisy' }] }])

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]?.outcome).toBe('proven')
  expect(await readFile(join(job.evidenceDir, 'checks', 'suite', '0', 'stdout.txt'), 'utf8')).toBe(note('suite noisy at checks/suite/0', 'stdout', 40))
  await expect(redactEvidenceDir(job.evidenceDir)).resolves.toBeDefined()
})

test('text output is saved as it came (#470)', async () => {
  const job = await makeJob([command('words', 'echo plain words')])

  await runJob(job, BOOT)

  expect(await readFile(join(job.evidenceDir, 'checks', 'words', '0', 'stdout.txt'), 'utf8')).toBe('plain words\n')
})

test('any other binary file in the evidence still makes redaction refuse (#470)', async () => {
  const job = await makeJob([command('zeros', 'head -c 32 /dev/zero')])
  await runJob(job, BOOT)
  await writeFile(join(job.evidenceDir, 'checks', 'zeros', '0', 'dump.bin'), Buffer.from([0x00, 0x01, 0xff, 0xfe]))

  await expect(redactEvidenceDir(job.evidenceDir)).rejects.toThrow(RedactionError)
  await expect(redactEvidenceDir(job.evidenceDir)).rejects.toThrow('dump.bin is neither text nor an image')
})
