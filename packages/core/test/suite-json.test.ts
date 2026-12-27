import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'

import { evidenceOf, prepareVerifierInputs, redactEvidenceDir, runJob, validateProfileConfig, type Job, type ProfileSuite, type QaProfile } from '../src/index.js'

const suite = { name: 'receipt', kind: 'command', command: 'node receipt.js', stdoutJson: 'receipt.json' } as const

function profile(declared: ProfileSuite): QaProfile {
  const url = ['http:', '//shop.example.test'].join('')
  return {
    target: { url, health: { http: url, timeout: '30s' }, hosts: [] },
    stubs: [], visual: { widths: [], themes: [] }, suites: [declared],
    redact: { values: ['private-fixture'] },
  }
}

async function run(script: string, declared: ProfileSuite = suite) {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-suite-json-'))
  onTestFinished(() => rm(repoPath, { recursive: true, force: true }))
  await writeFile(join(repoPath, 'receipt.js'), script)
  const job: Job = {
    id: 'receipt-job', repoPath, baseRef: 'main', headRef: 'HEAD',
    profile: { inline: profile(declared) }, evidenceDir: join(repoPath, 'evidence'), post: 'none',
    criteria: [{ id: 'sale', text: 'a purchase produces a receipt', checks: [{ kind: 'flow', suite: 'receipt' }] }],
  }
  const { result } = await runJob(job, { probe: async () => ({ ok: true }) })
  const dir = join(job.evidenceDir, 'checks', 'sale', '0')
  const files = await readdir(dir)
  const contents = await Promise.all(files.map((name) => readFile(join(dir, name), 'utf8')))
  return { criterion: result.criteria[0]!, evidenceDir: job.evidenceDir, files, contents: contents.join(''), read: (name: string) => readFile(join(dir, name), 'utf8') }
}

test('suite JSON redacts secrets throughout the saved evidence and keeps the receipt', async ({ task }) => {
  const record = { approved: true, nested: [{ accessToken: 'hidden-value', customer: 'private-fixture' }] }
  const saved = await run(`console.log(JSON.stringify(${JSON.stringify(record)}))`)
  expect(saved.criterion).toMatchObject({ outcome: 'proven', evidence: expect.arrayContaining(['checks/sale/0/receipt.json']) })
  const { claims } = prepareVerifierInputs({
    criteria: [{ criterionId: 'sale', outcome: saved.criterion.outcome, regression: false }],
    texts: { sale: 'a purchase produces a receipt' }, evidence: { sale: evidenceOf(saved.criterion) }, diff: '',
  })
  const uploaded = await redactEvidenceDir(saved.evidenceDir)
  const link = claims[0]?.evidence.find((path) => path.endsWith('/receipt.json'))
  if (!link) throw new Error('missing receipt link')
  expect(uploaded.files).toContain(link)
  const stdout = await saved.read('stdout.txt')
  expect(stdout).toBe('Saved as receipt.json\n')
  const receipt = JSON.parse(await readFile(join(saved.evidenceDir, link), 'utf8'))
  expect(receipt).toEqual({ approved: true, nested: [{ accessToken: '[redacted]', customer: '[redacted]' }] })
  expect(saved.contents).not.toMatch(/hidden-value|private-fixture/)
  // Report only the fields checked above, after the upload sweep.
  const { accessToken, customer } = receipt.nested[0]
  Object.assign(task.meta, { receipt: { link, stdout: stdout.trim(), approved: receipt.approved, redactions: [accessToken, customer] } })
})

test.each([
  ['missing', ''],
  ['empty', 'console.log("{}")'],
  ['malformed', 'console.log("hidden-value")'],
  ['a truncated JSON object', `process.stdout.write('{"ok":')`],
  ['a sensitive key', 'console.log(JSON.stringify({"private-fixture": "hidden-value"}))'],
  ['too deeply nested', 'console.log(JSON.stringify({items: JSON.parse("[".repeat(40) + "0" + "]".repeat(40))}))'],
  ['a list', 'console.log("[1]")'],
  ['invalid UTF-8', 'process.stdout.write(Buffer.from([123,34,120,34,58,34,255,34,125]))'],
  ['oversized', 'console.log(JSON.stringify({text:"x".repeat(16384)}))'],
])('suite JSON left unverified when output is %s', async (_, script) => {
  const saved = await run(script)
  expect(saved.criterion).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('receipt.json') })
  expect(saved.files).not.toContain('receipt.json')
  expect(saved.contents).not.toMatch(/hidden-value|private-fixture/)
  const record = JSON.parse(await saved.read('suite.txt'))
  expect(record.exit_code).toBe(0)
  expect(record.reason).not.toContain('stdout was truncated')
})

test('suite JSON leaves missing stdout unverified even when a diagnostic names a real message file', async ({ task }) => {
  // The mail suite names its attachment on stderr. Only stdout can supply the record.
  const saved = await run(`
    require('node:fs').writeFileSync('message.json', JSON.stringify({ placement: 'inbox' }))
    console.error(JSON.stringify({ attachment: 'message.json' }))
  `, { ...suite, stdoutJson: 'message.json' })
  const { exit_code, outcome, reason } = JSON.parse(await saved.read('suite.txt'))
  expect(exit_code).toBe(0)
  expect(outcome).toBe('unverified')
  expect(reason).toContain('stdout for message.json')
  expect(saved.criterion).toMatchObject({ outcome, reason })
  expect(JSON.parse(await saved.read('stderr.txt'))).toEqual({ attachment: 'message.json' })
  expect(await saved.read('stdout.txt')).toBe('No complete JSON record saved.\n')
  expect(saved.files).not.toContain('message.json')
  expect(evidenceOf(saved.criterion)).not.toContain('checks/sale/0/message.json')
  Object.assign(task.meta, { missingMessage: { exit_code, outcome, reason } })
})

test('suite JSON left unverified when stdout is truncated to a valid tail by the capture limit', async ({ task }) => {
  // Exceed the 1 MiB stream capture, independently of the 16 KiB record limit.
  const saved = await run('console.log(" ".repeat(1100000) + JSON.stringify({ok:true}))')
  expect(saved.criterion).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('receipt.json') })
  expect(saved.files).not.toContain('receipt.json')
  const { exit_code, outcome, reason } = JSON.parse(await saved.read('suite.txt'))
  expect(exit_code).toBe(0)
  expect(outcome).toBe('unverified')
  expect(reason).toContain('stdout was truncated')
  expect(await saved.read('stdout.txt')).toBe('No complete JSON record saved.\n')
  Object.assign(task.meta, { capture: { exit_code, outcome, reason } })
})

test('suite JSON keeps a complete compact record that would exceed the limit with indentation', async () => {
  const saved = await run('console.log(JSON.stringify({items:Array(3000).fill(1)}))')
  expect(JSON.parse(await saved.read('receipt.json')).items).toHaveLength(3000)
})

test('suite JSON never turns a nonzero exit into proof or repeats unsafe output in the reason', async () => {
  const saved = await run('console.log("hidden-value");process.exitCode = 2')
  expect(saved.criterion).toMatchObject({ outcome: 'failed', reason: expect.stringContaining('exited 2') })
  expect(JSON.stringify(saved.criterion) + saved.contents).not.toContain('hidden-value')
})

test.each(['../outside.json', 'result.json', 'stdout.txt', '/tmp/receipt.json', 'sub/receipt.json', 'a\\b.json', ''])(
  'the profile refuses unsafe suite JSON name %j', (stdoutJson) => {
    expect(() => validateProfileConfig(profile({ ...suite, stdoutJson }))).toThrow(/stdoutJson/)
  },
)

test('the profile reserves stdout for the runner report on filtered suites', () => {
  expect(() => validateProfileConfig(profile({ ...suite, filter: 'test', command: 'node receipt.js {{test}}', report: 'vitest-json' }))).toThrow(/stdoutJson/)
  expect(() => validateProfileConfig(profile({ ...suite, kind: 'flow' }))).toThrow(/stdoutJson/)
})

test('an ordinary suite still keeps the original stream without creating a JSON attachment', async () => {
  const saved = await run('console.log("receipt printed")', { name: suite.name, command: suite.command, kind: suite.kind })
  expect(saved.criterion?.outcome).toBe('proven')
  expect(await saved.read('stdout.txt')).toContain('receipt printed')
  expect(saved.files).not.toContain('receipt.json')
})
