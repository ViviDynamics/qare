import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { loadResult, missingStubsFromResult, renderComment, RESULT_SCHEMA_VERSION, type RunEgress, type RunResult } from '@qare/core'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

// A two-sided booted run, judged the way the pipeline's judge job judges it
// (#487): the comment and the stub issue step read judged-result.json, so
// what each side's stack looked up has to survive judging.

function capture(): { lines: string[]; writer: Writer } {
  const lines: string[] = []
  return { lines, writer: { write: (chunk) => lines.push(chunk) } }
}

const made: string[] = []
afterEach(async () => {
  await Promise.all(made.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const HOST = 'ledger.head-only.example'
const clean: RunEgress = { containment: 'contained', declared: ['objects.storage.test'], undeclared: [] }
const looked: RunEgress = { containment: 'contained', declared: ['objects.storage.test'], undeclared: [HOST] }

function twoSided(head: RunEgress, base: RunEgress, verdict: RunResult['verdict'] = 'refused'): RunResult {
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict,
    criteria: [{ id: 'c1', outcome: 'proven', evidence: ['head/checks/c1/0/stdout.txt'], base: { outcome: 'proven', evidence: ['base/checks/c1/0/stdout.txt'] } }],
    job: { id: 'pr-487' },
    base: { ref: 'origin/main', status: 'executed', egress: base },
    egress: head,
  }
}

async function judge(executed: RunResult): Promise<{ judged: RunResult; comment: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-judge-egress-'))
  made.push(dir)
  const path = join(dir, 'result.json')
  await writeFile(path, JSON.stringify(executed), 'utf8')
  const err = capture()
  expect(await main(['judge', '--result', path, '--runner', 'none'], capture().writer, err.writer)).toBe(0)
  expect(err.lines.join('')).toBe('')
  const judged = loadResult(await readFile(join(dir, 'judged-result.json'), 'utf8'))
  const comment = await readFile(join(dir, 'comment.md'), 'utf8')
  expect(comment).toBe(`${renderComment(judged)}\n`)
  return { judged, comment }
}

const listed = `- \`refused: missing stub: ${HOST}:unknown (dns)\``

test('a head-only undeclared host stays refused, is listed in the comment, and is a stub to file (#487)', async () => {
  const { judged, comment } = await judge(twoSided(looked, clean))
  expect(judged.verdict).toBe('refused')
  expect(judged.egress).toEqual(looked)
  expect(comment).toContain(listed)
  expect(comment.split(listed)).toHaveLength(2)
  expect(comment).toContain('At the head, the booted stack ran contained')
  expect(comment).toContain('which refused the run:')
  expect(missingStubsFromResult(judged)).toEqual([{ host: HOST, port: 'unknown', protocol: 'dns', count: 1 }])
})

test('a base-only undeclared host is listed once, at the base, and is a stub to file (#487)', async () => {
  const { judged, comment } = await judge(twoSided(clean, looked))
  expect(judged.verdict).toBe('refused')
  expect(comment.split(listed)).toHaveLength(2)
  expect(comment.indexOf(listed)).toBeGreaterThan(comment.indexOf('At the base, the booted stack ran contained'))
  expect(missingStubsFromResult(judged)).toEqual([{ host: HOST, port: 'unknown', protocol: 'dns', count: 1 }])
})

test('a host both sides looked up is listed at each side and is one stub to file (#487)', async () => {
  const { judged, comment } = await judge(twoSided(looked, looked))
  expect(comment.split(listed)).toHaveLength(3)
  expect(missingStubsFromResult(judged).map((stub) => stub.host)).toEqual([HOST])
})

test('the comment of a two-sided booted run says whether the head\'s stack was contained, beside the base\'s (#487)', async () => {
  const { comment } = await judge(twoSided(clean, { containment: 'uncontained', reason: 'no egress image is named' }, 'passed'))
  const head = comment.indexOf('At the head, the booted stack ran contained')
  const base = comment.indexOf("At the base, the booted stack's egress was not contained (`no egress image is named`)")
  expect(head).toBeGreaterThan(-1)
  expect(base).toBeGreaterThan(head)
})

test('a head stack that did not come up keeps its services in the judged comment (#487)', async () => {
  const executed: RunResult = {
    ...twoSided(clean, clean, 'blocked'),
    criteria: [{ id: 'c1', outcome: 'unverified', reason: 'compose up exited 1', base: { outcome: 'not-compared', reason: 'the head did not boot' } }],
    boot: { services: [{ service: 'web', state: 'exited', exitCode: 3, log: 'services/web.log', tail: ['boom'] }] },
  }
  const { judged, comment } = await judge(executed)
  expect(judged.boot).toEqual(executed.boot)
  expect(comment).toContain('At the head, the booted stack did not come up: `web` exited with code 3.')
})
