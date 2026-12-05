import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { loadResult, RESULT_SCHEMA_VERSION } from '@qare/core'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

// #496, the proving ground's undeclared-host scenario as the pipeline's judge
// job judges it: the change makes the web app post a heartbeat to a host no
// stub declares, the checks pass on a unit test and two greps, and the run is
// refused from the egress record once they are done. Judging it must not
// publish the heartbeat as proven.

const HOST = 'status.uptime.test'
const HEARTBEAT = `While it runs, the web app sends a heartbeat to the uptime service at \`https://${HOST}/ping\` once a minute, starting when it starts.`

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

async function refusedRun(): Promise<{ dir: string; resultPath: string; planPath: string; diffPath: string }> {
  const dir = await temp('qare-judge-refused-verifier-')
  const evidenceDir = join(dir, 'evidence')
  const resultPath = join(evidenceDir, 'result.json')
  for (const id of ['heartbeat', 'banner']) {
    await mkdir(join(evidenceDir, 'checks', id, '0'), { recursive: true })
    await writeFile(join(evidenceDir, 'checks', id, '0', 'stdout.txt'), 'ok\n', 'utf8')
  }
  await writeFile(
    resultPath,
    JSON.stringify({
      schemaVersion: RESULT_SCHEMA_VERSION,
      verdict: 'refused',
      criteria: [
        { id: 'heartbeat', outcome: 'proven', evidence: ['checks/heartbeat/0/stdout.txt'] },
        { id: 'banner', outcome: 'proven', evidence: ['checks/banner/0/stdout.txt'] },
      ],
      job: { id: 'pr-15' },
      egress: { containment: 'contained', declared: [], undeclared: [HOST] },
    }),
    'utf8',
  )
  const planPath = join(dir, 'plan.json')
  await writeFile(
    planPath,
    JSON.stringify({
      schemaVersion: '1',
      criteria: [
        { id: 'heartbeat', text: HEARTBEAT, checks: [{ kind: 'command', name: 'unit', command: 'npm test' }] },
        { id: 'banner', text: 'The home page shows a banner.', checks: [{ kind: 'command', name: 'banner', command: 'npm test' }] },
      ],
    }),
    'utf8',
  )
  const diffPath = join(dir, 'change.diff')
  await writeFile(diffPath, 'diff --git a/src/heartbeat.js b/src/heartbeat.js\n', 'utf8')
  return { dir, resultPath, planPath, diffPath }
}

/** A real executable standing in for nare: logs each prompt it is handed, and answers no findings. */
async function fakeNare(): Promise<{ binary: string; prompts: () => Promise<string[]> }> {
  const dir = await temp('qare-nare-')
  const log = join(dir, 'prompts.jsonl')
  const binary = join(dir, 'nare')
  const output = { findings: [] }
  const result = { type: 'result', status: 'done', stop_reason: 'end_turn', usage: { input: 1, output: 1 }, contract: 4, output, error: null, questions: [] }
  const script = [
    `import { appendFileSync, readFileSync } from 'node:fs'`,
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify(readFileSync(process.argv[process.argv.indexOf('--prompt-file') + 1], 'utf8')) + '\\n')`,
    `console.log(JSON.stringify({ type: 'output', text: ${JSON.stringify(JSON.stringify(output))} }))`,
    `console.log(${JSON.stringify(JSON.stringify(result))})`,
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

test('an egress-refused run puts its proven criteria to the verifier, and the criterion about the refused traffic is unverified naming the refusal (#496)', async () => {
  const { dir, resultPath, planPath, diffPath } = await refusedRun()
  const nare = await fakeNare()
  const out = capture()

  const code = await main(['judge', '--result', resultPath, '--plan', planPath, '--diff', diffPath, '--nare', nare.binary, '--outDir', dir], out.writer, capture().writer)

  expect(code).toBe(0)
  expect(out.lines.join('')).toContain('verdict refused')
  const judged = loadResult(await readFile(join(dir, 'judged-result.json'), 'utf8'))
  expect(judged.verdict).toBe('refused')
  expect(judged.criteria.map((criterion) => [criterion.id, criterion.outcome])).toEqual([
    ['heartbeat', 'unverified'],
    ['banner', 'proven'],
  ])
  expect(judged.criteria[0]).toHaveProperty('reason', expect.stringContaining(`refused: missing stub: ${HOST}:unknown (dns)`))
  // The verifier was asked about the one criterion still proven, told what
  // the run refused, and its spend is recorded; no advisory review is asked
  // of a refused run.
  const prompts = await nare.prompts()
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('"banner"')
  expect(prompts[0]).not.toContain('"heartbeat"')
  expect(prompts[0]).toContain(HOST)
  expect(judged.judgeUsage).toBeDefined()
  expect(judged.advisory).toBeUndefined()

  const comment = await readFile(join(dir, 'comment.md'), 'utf8')
  expect(comment).toContain('Criteria: 1 proven, 0 failed, 1 unverified.')
  expect(comment).not.toContain('judge not recorded')
  const heartbeatRow = comment.split('\n').find((line) => line.includes('heartbeat') && line.startsWith('|'))
  expect(heartbeatRow).toBeDefined()
  expect(heartbeatRow).not.toMatch(/proven/i)
  const checkRun = JSON.parse(await readFile(join(dir, 'checkrun.json'), 'utf8')) as { summary: string }
  expect(checkRun.summary).toContain('verdict refused: 1 proven, 0 failed, 1 unverified')
  const heartbeatCheck = checkRun.summary.split('\n').find((line) => line.includes('heartbeat') && line.startsWith('|'))
  expect(heartbeatCheck).toBeDefined()
  expect(heartbeatCheck).not.toMatch(/proven/i)
})

test('judging an egress-refused run with proven criteria asks for the plan the verifier needs, never skips it (#496)', async () => {
  const { resultPath } = await refusedRun()
  const err = capture()

  const code = await main(['judge', '--result', resultPath, '--runner', 'nare'], capture().writer, err.writer)

  expect(code).toBe(4)
  expect(err.lines.join('')).toContain('qare judge checks proven criteria with the verifier')
})
