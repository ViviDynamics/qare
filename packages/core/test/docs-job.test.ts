import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { loadJobFromText } from '../src/index.js'

// #450: SPEC's "A job handed in" showed a job parseJob does not read (a
// nested repo block, criteria with proof and check but no checks), which
// read as if qare run --job planned plain criteria. The example is held to
// the loader here, so it cannot drift again.

const SPEC = readFileSync(new URL('../../../docs/SPEC.md', import.meta.url), 'utf8')
const ORCHESTRATOR = readFileSync(new URL('../../../docs/orchestrator.md', import.meta.url), 'utf8')

function section(doc: string, heading: string): string {
  const start = doc.indexOf(heading)
  if (start === -1) throw new Error(`no section "${heading}"`)
  const lines = doc.slice(start + heading.length).split('\n')
  let fenced = false
  const kept: string[] = []
  for (const line of lines) {
    if (line.startsWith('```')) fenced = !fenced
    else if (!fenced && /^#{2,3} /.test(line)) break
    kept.push(line)
  }
  return kept.join('\n')
}

test('the job SPEC shows loads through parseJob, and every criterion carries the checks that prove it (#450)', () => {
  const block = /```yaml\n([\s\S]*?)```/.exec(section(SPEC, '### A job handed in'))?.[1]
  expect(block).toBeDefined()
  const job = loadJobFromText(block ?? '')
  expect(job.id).toBe('card-4821')
  expect(job.repoPath).toBe('/work/repo')
  expect(job.post).toBe('none')
  expect(job.criteria?.length).toBe(2)
  for (const criterion of job.criteria ?? []) expect(criterion.checks.length, criterion.id).toBeGreaterThan(0)
})

test('SPEC and the orchestrator contract say plain criteria are planned first, by qare plan (#450)', () => {
  for (const doc of [section(SPEC, '### A job handed in'), section(ORCHESTRATOR, '## Invocation')]) {
    expect(doc).toContain('qare plan --criteria')
    expect(doc).toContain('qare run --plan')
    expect(doc).toContain('no checks were given for this criterion, so nothing ran')
  }
})
