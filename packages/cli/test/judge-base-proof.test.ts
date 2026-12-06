import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { loadResult, RESULT_SCHEMA_VERSION } from '@qare/core'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

// #493, the proving ground's real-fix scenario as the pipeline's judge job
// judges it: the change makes the API refuse an impossible due date, which
// the base saves. Both criteria's checks pass at both sides, on a unit suite
// that cannot tell the criterion from a passing test file. Neither may be
// reported proven at the base.

const C1 = 'The API answers 422 for a due date of 2026-02-30 and saves no task.'
const C2 = 'test/tasks.test.js asserts that 2026-02-30 and 2027-13-01 are refused, and the file passes.'

function capture(): { lines: string[]; writer: Writer } {
  const lines: string[] = []
  return { lines, writer: { write: (chunk) => lines.push(chunk) } }
}

const made: string[] = []
afterEach(async () => {
  await Promise.all(made.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function temp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}

async function realFixRun(): Promise<{ dir: string; resultPath: string; planPath: string; diffPath: string }> {
  const dir = await temp('qare-judge-base-proof-')
  const evidenceDir = join(dir, 'evidence')
  const resultPath = join(evidenceDir, 'result.json')
  const criteria = []
  for (const id of ['c1', 'c2']) {
    for (const side of ['head', 'base']) {
      await mkdir(join(evidenceDir, side, 'checks', id, '0'), { recursive: true })
      await writeFile(join(evidenceDir, side, 'checks', id, '0', 'stdout.txt'), 'ok 12 tests\n', 'utf8')
    }
    criteria.push({ id, outcome: 'proven', evidence: [`head/checks/${id}/0/stdout.txt`], base: { outcome: 'proven', evidence: [`base/checks/${id}/0/stdout.txt`] } })
  }
  await writeFile(
    resultPath,
    JSON.stringify({ schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'passed', criteria, job: { id: 'pr-9' }, base: { ref: 'abc123', status: 'executed' } }),
    'utf8',
  )
  const planPath = join(dir, 'plan.json')
  await writeFile(
    planPath,
    JSON.stringify({
      schemaVersion: '1',
      criteria: [
        { id: 'c1', text: C1, checks: [{ kind: 'command', name: 'unit', command: 'npm test' }] },
        { id: 'c2', text: C2, checks: [{ kind: 'command', name: 'unit', command: 'npm test' }] },
      ],
    }),
    'utf8',
  )
  const diffPath = join(dir, 'change.diff')
  await writeFile(diffPath, 'diff --git a/src/tasks.js b/src/tasks.js\n+  if (!validDate(due)) return res.status(422)\n', 'utf8')
  return { dir, resultPath, planPath, diffPath }
}

/**
 * A real executable standing in for nare. Asked about c1, it finds the head's
 * evidence too thin; asked about c2, it upholds the head and finds the base's
 * evidence shows no such test.
 */
async function fakeNare(): Promise<{ binary: string; prompts: () => Promise<string[]> }> {
  const dir = await temp('qare-nare-')
  const log = join(dir, 'prompts.jsonl')
  const binary = join(dir, 'nare')
  const answer = (output: unknown): string[] => [
    `console.log(JSON.stringify({ type: 'output', text: ${JSON.stringify(JSON.stringify(output))} }))`,
    `console.log(${JSON.stringify(JSON.stringify({ type: 'result', status: 'done', stop_reason: 'end_turn', usage: { input: 1, output: 1 }, contract: 4, output, error: null, questions: [] }))})`,
  ]
  const script = [
    `import { appendFileSync, readFileSync } from 'node:fs'`,
    `const prompt = readFileSync(process.argv[process.argv.indexOf('--prompt-file') + 1], 'utf8')`,
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify(prompt) + '\\n')`,
    `if (prompt.includes('"criterionId":"c1"')) {`,
    ...answer({ findings: [{ criterionId: 'c1', problem: 'the unit suite does not show the API answer' }] }),
    `} else {`,
    ...answer({ findings: [{ criterionId: 'c2', side: 'base', problem: 'the base file passes but holds no test for those dates' }] }),
    `}`,
  ].join('\n')
  await writeFile(`${binary}.mjs`, script, 'utf8')
  await writeFile(binary, `#!/bin/sh\nexec node ${binary}.mjs "$@"\n`, 'utf8')
  await chmod(binary, 0o755)
  return {
    binary,
    prompts: async () =>
      (await readFile(log, 'utf8').catch(() => ''))
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as string),
  }
}

test('on the real-fix scenario neither criterion is reported proven at the base, at one verifier turn a criterion (#493)', async () => {
  const { dir, resultPath, planPath, diffPath } = await realFixRun()
  const nare = await fakeNare()
  const err = capture()

  const code = await main(
    ['judge', '--result', resultPath, '--plan', planPath, '--diff', diffPath, '--nare', nare.binary, '--outDir', dir, '--no-advisory'],
    capture().writer,
    err.writer,
  )

  expect(code).toBe(0)
  const judged = loadResult(await readFile(join(dir, 'judged-result.json'), 'utf8'))
  expect(judged.criteria.map((criterion) => [criterion.id, criterion.outcome, criterion.base?.outcome])).toEqual([
    ['c1', 'unverified', 'not-compared'],
    ['c2', 'proven', 'not-compared'],
  ])
  expect(judged.criteria[0]?.base?.reason).toBe('verifier: the same checks left it unverified at the head: the unit suite does not show the API answer')
  expect(judged.criteria[1]?.base?.reason).toBe('verifier: the base file passes but holds no test for those dates')
  // One turn a criterion: each asked about its head and base claims together.
  const prompts = await nare.prompts()
  expect(prompts).toHaveLength(2)
  for (const prompt of prompts) {
    expect(prompt).toContain('"side":"base"')
    expect(prompt).toMatch(/head\/checks\/c\d\/0\/stdout\.txt/)
    expect(prompt).toMatch(/base\/checks\/c\d\/0\/stdout\.txt/)
  }
  const said = err.lines.join('')
  expect(said).toContain('base: c1 not-compared: verifier: the same checks left it unverified at the head')
  expect(said).toContain('base: c2 not-compared: verifier: the base file passes but holds no test for those dates')
  const comment = await readFile(join(dir, 'comment.md'), 'utf8')
  expect(comment).toContain('not compared with the base: verifier: the base file passes but holds no test for those dates')
})

test('a refused run with only a base proof still asks for the plan the verifier needs (#493)', async () => {
  const { resultPath } = await realFixRun()
  const loaded = JSON.parse(await readFile(resultPath, 'utf8')) as { verdict: string; criteria: Array<{ outcome: string; reason?: string; evidence?: string[] }> }
  loaded.verdict = 'refused'
  // Refused before the head's checks ran; only the base's proofs remain.
  loaded.criteria = loaded.criteria.map((criterion) => {
    const unverified = { ...criterion, outcome: 'unverified', reason: 'refused: undeclared host: api.example.test:443 (tcp)' }
    delete unverified.evidence
    return unverified
  })
  await writeFile(resultPath, JSON.stringify(loaded), 'utf8')
  const err = capture()

  const code = await main(['judge', '--result', resultPath, '--runner', 'nare'], capture().writer, err.writer)

  expect(code).toBe(4)
  expect(err.lines.join('')).toContain('qare judge checks proven criteria with the verifier')
})
