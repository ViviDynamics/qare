import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { RESULT_SCHEMA_VERSION } from '@qare/core'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

// `qare job-summary` (#472): the markdown the plan and execute jobs append to
// their run summaries, read from the files those jobs already hold.

function capture(): { text: () => string; writer: Writer } {
  const chunks: string[] = []
  return { text: () => chunks.join(''), writer: { write: (chunk) => chunks.push(chunk) } }
}

async function file(name: string, data: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-job-summary-'))
  const path = join(dir, name)
  await writeFile(path, JSON.stringify(data), 'utf8')
  return path
}

const ARTIFACT = ['https:', '//github.com/octocat/app/actions/runs/1/artifacts/3'].join('')

test('job-summary plan prints each criterion by its words with the kind of check planned or why it is unplannable', async () => {
  const plan = await file('plan.json', {
    schemaVersion: '1',
    criteria: [
      { id: 'c-1', text: 'The ledger exports to CSV', checks: [{ kind: 'command', name: 'export', command: 'node export.js' }] },
      { id: 'c-2', text: 'The export is pleasant', unplannable: 'pleasant is not something a check can show' },
    ],
  })
  const out = capture()
  expect(await main(['job-summary', 'plan', '--plan', plan], out.writer, capture().writer)).toBe(0)
  expect(out.text()).toContain('## QARE plan: 2 criteria, 1 planned, 1 unplannable')
  expect(out.text()).toContain('| 1 | `The ledger exports to CSV` (`c-1`) | command `export` |  |')
  expect(out.text()).toContain('| 2 | `The export is pleasant` (`c-2`) | none: unplannable | `pleasant is not something a check can show` |')
})

test('job-summary run prints the counts and each criterion with its reason, linking the evidence artifact when given', async () => {
  const result = await file('result.json', {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'blocked',
    criteria: [{ id: 'c-2', text: 'The export is pleasant', outcome: 'unverified', reason: 'the planner could not plan it: pleasant is not something a check can show', evidence: ['checks/c-2/0/plan.txt'] }],
  })
  const out = capture()
  expect(await main(['job-summary', 'run', '--result', result, '--artifact-url', ARTIFACT], out.writer, capture().writer)).toBe(0)
  expect(out.text()).toContain('## QARE run, before the judge reviews it: blocked')
  expect(out.text()).toContain('Criteria: 0 proven, 0 failed, 1 unverified.')
  expect(out.text()).toContain('| `The export is pleasant` (`c-2`) | unverified | `the planner could not plan it: pleasant is not something a check can show`<br>**Next** Identify a runnable check and declare it in the QA profile. | [1 file](<')
  // An empty artifact URL is what a workflow expression gives for no upload: no link.
  const bare = capture()
  expect(await main(['job-summary', 'run', '--result', result, '--artifact-url', ''], bare.writer, capture().writer)).toBe(0)
  expect(bare.text()).not.toContain('](<')
})

test('job-summary refuses what it cannot read, and an artifact URL that is not https, writing nothing to the summary', async () => {
  for (const argv of [
    ['job-summary'],
    ['job-summary', 'plan'],
    ['job-summary', 'run', '--result', await file('result.json', { verdict: 'nope' })],
    ['job-summary', 'run', '--result', await file('result.json', { schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'passed', criteria: [] }), '--artifact-url', 'javascript:alert(1)'],
    ['job-summary', 'judge'],
  ]) {
    const out = capture()
    const err = capture()
    expect(await main(argv, out.writer, err.writer), argv.join(' ')).toBe(4)
    expect(out.text(), argv.join(' ')).toBe('')
    expect(err.text()).not.toBe('')
  }
})
