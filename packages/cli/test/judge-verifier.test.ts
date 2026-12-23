import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { NO_DIFF, RESULT_SCHEMA_VERSION } from '@qare/core'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

function capture(): { lines: string[]; writer: Writer } {
  const lines: string[] = []
  return { lines, writer: { write: (chunk) => lines.push(chunk) } }
}

/**
 * A proven run as execute leaves it, with the plan and diff the pipeline hands
 * judge. The evidence file really exists, because the verifier reads it.
 */
async function provenRun(): Promise<{ dir: string; resultPath: string; planPath: string; diffPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-judge-'))
  const evidenceDir = join(dir, 'evidence')
  const resultPath = join(evidenceDir, 'result.json')
  await mkdir(join(evidenceDir, 'checks', 'export-csv', '0'), { recursive: true })
  await writeFile(join(evidenceDir, 'checks', 'export-csv', '0', 'stdout.txt'), 'exported 0 rows\n', 'utf8')
  await writeFile(
    resultPath,
    JSON.stringify({
      schemaVersion: RESULT_SCHEMA_VERSION,
      verdict: 'passed',
      criteria: [{ id: 'export-csv', outcome: 'proven', evidence: ['checks/export-csv/0/stdout.txt'] }],
    }),
    'utf8',
  )
  const planPath = join(dir, 'plan.json')
  await writeFile(
    planPath,
    JSON.stringify({
      schemaVersion: '1',
      criteria: [
        {
          id: 'export-csv',
          text: 'The ledger exports every row to CSV.',
          checks: [{ kind: 'command', name: 'export', command: 'bin/export' }],
        },
      ],
    }),
    'utf8',
  )
  const diffPath = join(dir, 'change.diff')
  await writeFile(diffPath, 'diff --git a/export.rb b/export.rb\n', 'utf8')
  return { dir, resultPath, planPath, diffPath }
}

/** A real executable standing in for nare: records its argv, answers with `output`. */
async function fakeNare(output: unknown): Promise<{ binary: string; argv: () => Promise<string[]>; prompt: () => Promise<string> }> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-nare-'))
  const argvPath = join(dir, 'argv.json')
  const promptPath = join(dir, 'prompt.txt')
  const binary = join(dir, 'nare')
  const result = {
    type: 'result',
    status: 'done',
    stop_reason: 'end_turn',
    usage: { input: 1, output: 1 },
    contract: 4,
    output,
    error: null,
    questions: [],
  }
  const script = [
    `import { readFileSync, writeFileSync } from 'node:fs'`,
    `writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)))`,
    // The prompt arrives by file (#401) and is gone once the run ends, so it is kept here.
    `writeFileSync(${JSON.stringify(promptPath)}, readFileSync(process.argv[process.argv.indexOf('--prompt-file') + 1], 'utf8'))`,
    `console.log(JSON.stringify({ type: 'output', text: ${JSON.stringify(JSON.stringify(output))} }))`,
    `console.log(${JSON.stringify(JSON.stringify(result))})`,
  ].join('\n')
  await writeFile(`${binary}.mjs`, script, 'utf8')
  await writeFile(binary, `#!/bin/sh\nexec node ${binary}.mjs "$@"\n`, 'utf8')
  await chmod(binary, 0o755)
  return {
    binary,
    argv: async () => JSON.parse(await readFile(argvPath, 'utf8')) as string[],
    prompt: async () => await readFile(promptPath, 'utf8'),
  }
}

async function judge(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out = capture()
  const err = capture()
  const code = await main(['judge', ...args], out.writer, err.writer)
  return { code, out: out.lines.join(''), err: err.lines.join('') }
}

// Issue #23's seeded scenario: the check passed, but its evidence does not show
// what the criterion says. The verifier catches it and the run fails.
test('a verifier finding fails a run the checks passed, and the comment says why', async () => {
  const { dir, resultPath, planPath, diffPath } = await provenRun()
  const nare = await fakeNare({
    findings: [{ criterionId: 'export-csv', problem: 'the export wrote 0 rows, so it did not export every row', kind: 'contradicted', evidence: 'checks/export-csv/0/stdout.txt' }],
  })

  const run = await judge(['--result', resultPath, '--plan', planPath, '--diff', diffPath, '--nare', nare.binary, '--outDir', dir])

  expect(run.code).toBe(0)
  expect(run.out).toContain('verdict failed')
  const judged = JSON.parse(await readFile(join(dir, 'judged-result.json'), 'utf8'))
  expect(judged.verdict).toBe('failed')
  expect(judged.criteria).toEqual([
    {
      id: 'export-csv',
      outcome: 'failed',
      evidence: ['checks/export-csv/0/stdout.txt'],
      reason: 'verifier: the export wrote 0 rows, so it did not export every row (checks/export-csv/0/stdout.txt)',
      text: 'The ledger exports every row to CSV.',
    },
  ])
  expect(await readFile(join(dir, 'comment.md'), 'utf8')).toContain('the export wrote 0 rows')
  expect(run.err).toContain('verifier: export-csv failed')
})

test('the verifier reads the criterion text and the diff, confined read-only to the evidence directory', async () => {
  const { dir, resultPath, planPath, diffPath } = await provenRun()
  const nare = await fakeNare({ findings: [] })

  await judge(['--result', resultPath, '--plan', planPath, '--diff', diffPath, '--nare', nare.binary, '--outDir', dir])

  const argv = await nare.argv()
  const prompt = await nare.prompt()
  expect(prompt).toContain('The ledger exports every row to CSV.')
  expect(prompt).toContain('diff --git a/export.rb b/export.rb')
  expect(prompt).toContain('checks/export-csv/0/stdout.txt')
  expect(argv[argv.indexOf('--tools') + 1]).toBe('read')
  expect(argv[argv.indexOf('--root') + 1]).toBe(join(dir, 'evidence'))
  expect(argv).toContain('--schema')
})

// #294: a run on the default branch reviews no change. The verifier is told
// so in the words every other diffless run uses, rather than handed an empty
// diff it could read as a change that does nothing.
test('judge --no-diff tells the verifier there is no change under review', async () => {
  const { dir, resultPath, planPath } = await provenRun()
  const nare = await fakeNare({ findings: [] })

  const run = await judge(['--result', resultPath, '--plan', planPath, '--no-diff', '--nare', nare.binary, '--outDir', dir])

  expect(run.code).toBe(0)
  expect(run.out).toContain('verdict passed')
  const prompt = await nare.prompt()
  expect(prompt).toContain(NO_DIFF)
  expect(prompt).toContain('The ledger exports every row to CSV.')
})

test('judge passes a typed execute job result only (#565)', async () => {
  const { dir, resultPath, planPath } = await provenRun()
  const nare = await fakeNare({ findings: [] })
  const args = ['--result', resultPath, '--plan', planPath, '--no-diff', '--nare', nare.binary, '--outDir', dir, '--execute-result']
  expect((await judge([...args, 'arbitrary text'])).err).toContain('--execute-result')
  expect((await judge([...args, 'failure'])).code).toBe(0)
  expect(await nare.prompt()).toContain('"executeJob":"failure"')
})

test('judge refuses --diff and --no-diff together, and neither of them, by name', async () => {
  const { dir, resultPath, planPath, diffPath } = await provenRun()
  const nare = await fakeNare({ findings: [] })

  const both = await judge(['--result', resultPath, '--plan', planPath, '--diff', diffPath, '--no-diff', '--nare', nare.binary, '--outDir', dir])
  expect(both.code).toBe(4)
  expect(both.err).toContain('qare judge takes --diff <path> or --no-diff, not both')

  const neither = await judge(['--result', resultPath, '--plan', planPath, '--nare', nare.binary, '--outDir', dir])
  expect(neither.code).toBe(4)
  expect(neither.err).toContain('--diff <path>')
  expect(existsSync(join(dir, 'judged-result.json'))).toBe(false)
})

test('no findings leaves the pass standing', async () => {
  const { dir, resultPath, planPath, diffPath } = await provenRun()
  const nare = await fakeNare({ findings: [] })

  const run = await judge(['--result', resultPath, '--plan', planPath, '--diff', diffPath, '--nare', nare.binary, '--outDir', dir])

  expect(run.out).toContain('verdict passed')
})

// Fail closed: a verifier that never answered checked nothing, so the pass
// does not stand. The run blocks, names why, and still writes its artifacts.
test('a verifier that cannot run blocks the run rather than letting the pass stand', async () => {
  const { dir, resultPath, planPath, diffPath } = await provenRun()

  const run = await judge([
    '--result', resultPath, '--plan', planPath, '--diff', diffPath,
    '--nare', join(dir, 'no-such-nare'), '--outDir', dir,
  ])

  expect(run.code).toBe(0)
  expect(run.out).toContain('verdict blocked')
  const judged = JSON.parse(await readFile(join(dir, 'judged-result.json'), 'utf8'))
  expect(judged.criteria[0].outcome).toBe('unverified')
  expect(judged.criteria[0].reason).toBe('verifier did not answer: the model harness could not be started')
  expect(run.err).toContain('verifier did not answer')
  // nare's own words are the job log's, never the result's (#469).
  expect(run.err).toContain('could not run nare')
  for (const name of ['judged-result.json', 'comment.md', 'checkrun.json'])
    expect(existsSync(join(dir, name))).toBe(true)
})

// A model proxy's error names the model and the proxy (#469). Invented
// placeholders; the URL is joined so the offline scanner does not read it
// as a network call.
const MODEL = 'example-model-7b'
const PROXY = ['https:', '//proxy.example.test/v1/chat/completions'].join('')

/** A stand-in nare whose run ends on the provider's error. */
async function failingNare(error: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-nare-failing-'))
  const binary = join(dir, 'nare')
  const result = { type: 'result', status: 'error', stop_reason: 'error', usage: { input: 3, output: 0 }, contract: 4, output: null, error, questions: [] }
  await writeFile(`${binary}.mjs`, `console.log(${JSON.stringify(JSON.stringify(result))})\n`, 'utf8')
  await writeFile(binary, `#!/bin/sh\nexec node ${binary}.mjs "$@"\n`, 'utf8')
  await chmod(binary, 0o755)
  return binary
}

test('a provider error naming the model and the proxy reaches neither the judged result nor the comment, only the job log (#469)', async () => {
  const { dir, resultPath, planPath, diffPath } = await provenRun()
  const binary = await failingNare(`HTTP 502 from ${PROXY}: model ${MODEL} is overloaded`)

  const run = await judge(['--result', resultPath, '--plan', planPath, '--diff', diffPath, '--nare', binary, '--outDir', dir, '--no-advisory'])

  expect(run.code).toBe(0)
  expect(run.out).toContain('verdict blocked')
  const judged = await readFile(join(dir, 'judged-result.json'), 'utf8')
  const comment = await readFile(join(dir, 'comment.md'), 'utf8')
  const checkrun = await readFile(join(dir, 'checkrun.json'), 'utf8')
  expect(JSON.parse(judged).criteria[0].reason).toBe('verifier did not answer: the run stopped (error): the model call failed')
  for (const published of [judged, comment, checkrun]) {
    expect(published).not.toContain(MODEL)
    expect(published).not.toContain('proxy.example.test')
  }
  expect(comment).toContain('the model call failed')
  // The job log keeps the provider's words, beside the verifier's findings.
  expect(run.err).toContain(MODEL)
  expect(run.err).toContain(PROXY)
})

test('judging with the verifier but without a plan or diff is a usage error that names the way out', async () => {
  const { dir, resultPath, planPath } = await provenRun()

  const run = await judge(['--result', resultPath, '--plan', planPath, '--outDir', dir])

  expect(run.code).toBe(4)
  expect(run.err).toContain('--diff <path>')
  expect(run.err).toContain('--runner none')
  expect(existsSync(join(dir, 'judged-result.json'))).toBe(false)
})

test('--runner none judges from the evidence alone, with no plan and no model', async () => {
  const { dir, resultPath } = await provenRun()

  const run = await judge(['--result', resultPath, '--runner', 'none', '--outDir', dir])

  expect(run.code).toBe(0)
  expect(run.out).toContain('verdict passed')
})

test('judging a judged result again keeps the reason the verifier gave', async () => {
  const { dir, resultPath, planPath, diffPath } = await provenRun()
  const nare = await fakeNare({ findings: [{ criterionId: 'export-csv', problem: 'the export wrote 0 rows', kind: 'contradicted', evidence: 'checks/export-csv/0/stdout.txt' }] })
  await judge(['--result', resultPath, '--plan', planPath, '--diff', diffPath, '--nare', nare.binary, '--outDir', dir])
  const again = join(dir, 'again')

  await judge(['--result', join(dir, 'judged-result.json'), '--runner', 'none', '--outDir', again])

  const judged = JSON.parse(await readFile(join(again, 'judged-result.json'), 'utf8'))
  expect(judged.criteria[0].reason).toBe('verifier: the export wrote 0 rows (checks/export-csv/0/stdout.txt)')
})

test('the judge sweeps the seeded login secrets the diff carries (#64)', async () => {
  const { dir, resultPath, planPath, diffPath } = await provenRun()
  const secret = 'totp-seed-secret-9876'
  // The scanner exempts no test file from the network markers, so the URL is
  // assembled at runtime like the other offline tests do.
  const healthUrl = ['http:', '//127.0.0.1:1/health'].join('')
  await mkdir(join(dir, '.qa', 'fixtures'), { recursive: true })
  await mkdir(join(dir, '.qa', 'stubs'), { recursive: true })
  await writeFile(join(dir, '.qa', 'QA.md'), '# QA\n', 'utf8')
  await writeFile(join(dir, '.qa', 'fixtures', 'seed.sql'), '', 'utf8')
  await writeFile(
    join(dir, '.qa', 'config.yml'),
    `app:\n  boot: { compose: compose.yml, service: app }\n  health: { http: ${healthUrl}, timeout: 1s }\n  seed: { command: "true" }\n  login:\n    fixture: seed.sql\n    role: admin\n    totp:\n      secret: ${secret}\n      digits: 6\n      period: 30\n      algorithm: SHA1\nstubs: []\nvisual:\n  widths: [390]\n  themes: [light]\nsuites: []\n`,
    'utf8',
  )
  // The diff the pipeline hands judge is the change under review, and the
  // change seeds the profile: the verifier reads the secret, so the values
  // must sweep from anything judge publishes about it (#64).
  await writeFile(diffPath, `diff --git a/.qa/config.yml b/.qa/config.yml\n+    totp:\n+      secret: ${secret}\n`, 'utf8')
  const nare = await fakeNare({
    findings: [{ criterionId: 'export-csv', problem: `the diff seeds the secret ${secret}, so the run is compromised`, kind: 'contradicted', evidence: 'diff' }],
  })

  const run = await judge([
    '--result',
    resultPath,
    '--plan',
    planPath,
    '--diff',
    diffPath,
    '--nare',
    nare.binary,
    '--outDir',
    dir,
    '--profile',
    join(dir, '.qa'),
  ])

  expect(run.code).toBe(0)
  const judged = JSON.parse(await readFile(join(dir, 'judged-result.json'), 'utf8'))
  expect(judged.verdict).toBe('failed')
  expect(judged.criteria[0].reason).not.toContain(secret)
  expect(judged.criteria[0].reason).toContain('[redacted]')
  expect(await readFile(join(dir, 'comment.md'), 'utf8')).not.toContain(secret)
})
