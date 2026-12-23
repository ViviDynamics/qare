import { expect, test } from 'vitest'
import { FakeAgentRunner, judgeExecuted, RESULT_SCHEMA_VERSION, type RunBoundary, type RunResult } from '../src/index.js'

async function verify(boundary?: RunBoundary) {
  const verifier = new FakeAgentRunner([{ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify({ findings: [] }) }])
  const run: RunResult = {
    schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'failed',
    criteria: [
      { id: 'tested', outcome: 'proven', evidence: ['head/a'], base: { outcome: 'proven', evidence: ['base/a'] } },
      { id: 'future', outcome: 'unverified', reason: 'cannot see the outcome' },
      { id: 'broken', outcome: 'failed', evidence: ['head/failure.txt'] },
    ],
    environment: { execution: 'containerised', versions: { qare: '2026.12.0', node: '22.0.0', nareContract: 1 }, ...(boundary ? { boundary } : {}) },
  }
  const { result } = await judgeExecuted(run, {
    verifier, diff: 'd', texts: { tested: 'the configuration matches', future: 'this workflow succeeds', broken: 'a failed assertion' },
    executeJob: 'success', rules: [{ name: 'secret', pattern: /hidden/g, replacement: '***' }],
  })
  const prompt = verifier.requests[0]!.prompt
  expect(prompt).toContain('both revisions')
  expect(prompt).toContain('never the final workflow')
  expect(prompt).not.toContain('hidden')
  expect(result.environment?.boundary?.observations?.allowed ?? []).not.toContain('hidden.example')
  expect(result.criteria.map((c) => c.outcome)).toEqual(['proven', 'unverified', 'failed'])
  expect(result.verdict).toBe('failed')
  const input = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1))
  expect(input.criteria.map((claim: { evidence: string[] }) => claim.evidence)).toEqual([['head/a'], ['base/a']])
  expect(input.runEvidence.executeJob).toBe('success')
  return input.runEvidence.vm
}

test('a successful execute job and approving verifier cannot promote failed or unverified criteria or predict final CI (#565)', async () => {
  expect(await verify()).toBeNull()
  expect(await verify({ mode: 'block', boundary: 'vm', network: 'allow-list' })).toMatchObject({ observations: null, complete: false })
})

test('the verifier receives only bounded, redacted names and explicit record limits (#565)', async () => {
  const observations = { allowed: ['hidden.example'], lookups: ['SRV cdn.example'], proxied: [], truncated: false }
  const vm = { mode: 'block', boundary: 'vm', network: 'allow-list', observations } as const
  expect(await verify(vm)).toMatchObject({ complete: true, observations: { allowed: ['***.example'], lookups: observations.lookups }, refused: [] })
  expect(await verify({ ...vm, incomplete: ['hidden'], refused: ['hidden.example (dns)'] })).toMatchObject({ complete: false, refused: ['***.example (dns)'] })
  expect(await verify({ ...vm, observations: { ...observations, truncated: true } })).toMatchObject({ complete: false })
})
