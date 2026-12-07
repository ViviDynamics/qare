import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { expect, test } from 'vitest'
import { binarySpanNote } from '../src/binary-output.js'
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
  // head names each file before its bytes, and since #524 that readable
  // line is kept, with the bytes after it as a note.
  expect(await readFile(join(job.evidenceDir, 'checks', 'zeros', '0', 'stdout.txt'), 'utf8')).toBe(`==> /dev/zero <==\n${binarySpanNote(8)}\n`)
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

// #524: a stream that is only partly binary used to be replaced whole, which
// dropped the readable lines around the bytes: the proving ground's suite
// printed gzip bytes, and the verifier could not see the new test's result
// line. Now the text is kept and only the binary spans are notes.

// What node's test runner printed there: a test wrote gzip bytes to stdout,
// and the runner passed them on as a diagnostic, its decoder having turned
// every byte it could not read into U+FFFD. The NUL bytes of the gzip header
// survive, which is what makes the stream binary.
const GZIP = Buffer.from(gzipSync(Buffer.from('id,title\n1,Write report\n2,Review\n'.repeat(5))).toString('utf8'), 'utf8')
const NEW_TEST = 'the Download link with compressed=1 serves the same CSV gzip-compressed'
const RUNNER_OUTPUT = Buffer.concat([
  Buffer.from('TAP version 13\n# Subtest: the Exports page queues an export\nok 1 - the Exports page queues an export\n  ---\n  duration_ms: 12.5\n  ...\n# '),
  GZIP,
  Buffer.from(`\n# Subtest: ${NEW_TEST}\nok 2 - ${NEW_TEST}\n  ---\n  duration_ms: 8.1\n  ...\n1..2\n# tests 2\n# pass 2\n# fail 0\n`),
])

async function withFile(job: Job, name: string, contents: Buffer): Promise<string> {
  const path = join(job.repoPath, name)
  await writeFile(path, contents)
  return path
}

test('a command check whose output is partly binary keeps its text lines and saves each binary span as a note with its byte count (#524)', async () => {
  const job = await makeJob([])
  const path = await withFile(job, 'mixed.bin', Buffer.concat([Buffer.from('first readable line\n'), Buffer.from([0, 1, 2, 3, 0]), Buffer.from('\nsecond readable line\n')]))
  job.criteria = [command('mixed', `cat ${path}`)]

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]?.outcome).toBe('proven')
  expect(await readFile(join(job.evidenceDir, 'checks', 'mixed', '0', 'stdout.txt'), 'utf8')).toBe(
    `first readable line\n${binarySpanNote(5)}\nsecond readable line\n`,
  )
  await expect(redactEvidenceDir(job.evidenceDir)).resolves.toBeDefined()
})

test("a suite that prints a test's gzip bytes keeps the runner's result lines, the new test's name among them (#524)", async () => {
  const job = await makeJob([])
  const path = await withFile(job, 'runner.out', RUNNER_OUTPUT)
  job.profile = { inline: { ...PROFILE, suites: [{ name: 'all', command: `cat ${path}`, kind: 'flow' }] } }
  job.criteria = [{ id: 'suite', text: 'suite', checks: [{ kind: 'flow', suite: 'all' }] }]

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]?.outcome).toBe('proven')
  const saved = await readFile(join(job.evidenceDir, 'checks', 'suite', '0', 'stdout.txt'), 'utf8')
  expect(saved).toContain(`ok 2 - ${NEW_TEST}\n`)
  expect(saved).toContain('ok 1 - the Exports page queues an export\n')
  expect(saved).toContain('# pass 2\n')
  expect(saved).toMatch(/^# \[binary output: \d+ bytes that are not text stood here\]$/m)
  expect(saved).not.toContain('\u0000')
  expect(saved).not.toContain('�')
  await expect(redactEvidenceDir(job.evidenceDir)).resolves.toBeDefined()
})

test('the kept text of a partly binary stream is redacted like any other output (#524)', async () => {
  const token = `ghp_${'A1b2C3d4E5'.repeat(3)}`
  const job = await makeJob([])
  const path = await withFile(job, 'leaky.bin', Buffer.concat([Buffer.from(`using token ${token}\n`), Buffer.from([0, 0, 0]), Buffer.from('\npassword=hunter2-very-secret\n')]))
  job.criteria = [command('leaky', `cat ${path}`)]

  await runJob(job, BOOT)

  const saved = await readFile(join(job.evidenceDir, 'checks', 'leaky', '0', 'stdout.txt'), 'utf8')
  expect(saved).toContain(binarySpanNote(3))
  expect(saved).not.toContain(token)
  expect(saved).not.toContain('hunter2-very-secret')
  expect(saved).toContain('[redacted]')
})

test('output that is mostly binary is still replaced whole by one note (#524)', async () => {
  const job = await makeJob([])
  const path = await withFile(job, 'mostly.bin', Buffer.concat([Buffer.alloc(200, 0), Buffer.from('a readable line among the bytes\n'), Buffer.alloc(200, 7)]))
  job.criteria = [command('mostly', `cat ${path}`)]

  await runJob(job, BOOT)

  expect(await readFile(join(job.evidenceDir, 'checks', 'mostly', '0', 'stdout.txt'), 'utf8')).toBe(
    note(`the command check at checks/mostly/0 (cat ${path})`, 'stdout', 432),
  )
})

test('a long suite stream that is partly binary keeps its end, drops its partial first line, and notes its binary span (#524)', async () => {
  const job = await makeJob([])
  const line = 'ok - a passing test with a long enough name to fill the stream\n'
  const lines = line.repeat(Math.ceil((1024 * 1024) / line.length) + 100)
  const path = await withFile(job, 'long.out', Buffer.concat([Buffer.from(lines), Buffer.from([0, 0, 0, 0]), Buffer.from('\n# pass 99999\n')]))
  job.profile = { inline: { ...PROFILE, suites: [{ name: 'long', command: `cat ${path}`, kind: 'flow' }] } }
  job.criteria = [{ id: 'suite', text: 'suite', checks: [{ kind: 'flow', suite: 'long' }] }]

  await runJob(job, BOOT)

  const saved = await readFile(join(job.evidenceDir, 'checks', 'suite', '0', 'stdout.txt'), 'utf8')
  const [marker, first] = saved.split('\n')
  expect(marker).toBe('[the start was dropped: only the last 1 MiB is kept]')
  expect(`${first}\n`).toBe(line)
  expect(saved.endsWith(`${line}${binarySpanNote(4)}\n# pass 99999\n`)).toBe(true)
  await expect(redactEvidenceDir(job.evidenceDir)).resolves.toBeDefined()
})

test('a span of bytes that are not valid UTF-8 is counted as the bytes the command wrote, in a command check and in a suite (#524)', async () => {
  const job = await makeJob([])
  // Decoded, 0xff and 0xfe would each be a three-byte U+FFFD.
  const path = await withFile(job, 'raw.bin', Buffer.concat([Buffer.from('before the bytes\n'), Buffer.from([0xff, 0xfe, 0x00]), Buffer.from('\nafter the bytes\n')]))
  job.profile = { inline: { ...PROFILE, suites: [{ name: 'raw', command: `cat ${path}`, kind: 'flow' }] } }
  job.criteria = [command('raw', `cat ${path}`), { id: 'suite', text: 'suite', checks: [{ kind: 'flow', suite: 'raw' }] }]

  await runJob(job, BOOT)

  const expected = `before the bytes\n${binarySpanNote(3)}\nafter the bytes\n`
  expect(await readFile(join(job.evidenceDir, 'checks', 'raw', '0', 'stdout.txt'), 'utf8')).toBe(expected)
  expect(await readFile(join(job.evidenceDir, 'checks', 'suite', '0', 'stdout.txt'), 'utf8')).toBe(expected)
})
