import { expect, test } from 'vitest'
import {
  holdUnasked,
  judgeExecuted,
  refusedHostsOf,
  renderComment,
  FakeAgentRunner,
  NO_DIFF,
  RESULT_SCHEMA_VERSION,
  type CriterionVerdict,
  type RunResult,
} from '../src/index.js'

// #496: no criterion is published proven without the verifier's say, whatever
// the verdict. Each early return in judging is pinned here: a run refused
// after its checks ran, one refused before anything ran, a waiver, a blocked
// run, a several-app run with one app refused, and the guard that holds any
// proven criterion the verifier was not asked about.

const HOST = 'status.uptime.test'
const HEARTBEAT = `While it runs, the web app sends a heartbeat to the uptime service at \`https://${HOST}/ping\` once a minute, starting when it starts.`
const REFUSAL = `refused: missing stub: ${HOST}:unknown (dns)`

const answers = (...outputs: unknown[]): FakeAgentRunner =>
  new FakeAgentRunner(
    outputs.map((output) => ({ status: 'completed' as const, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify(output) })),
  )

/** The proving ground's undeclared-host run as execute leaves it: refused from the egress record, after its checks proved everything. */
function undeclaredHostRun(extra: RunResult['criteria'] = []): RunResult {
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'refused',
    criteria: [
      { id: 'heartbeat', outcome: 'proven', evidence: ['checks/heartbeat/0/stdout.txt', 'checks/heartbeat/1/stdout.txt'] },
      ...extra,
    ],
    egress: { containment: 'contained', declared: ['db.internal.test'], undeclared: [HOST] },
  }
}

test('a criterion about the traffic a run refused is unverified with the refusal named, and the verifier is not asked about it (#496)', async () => {
  const verifier = answers()
  const { result } = await judgeExecuted(undeclaredHostRun(), { texts: { heartbeat: HEARTBEAT }, diff: NO_DIFF, verifier })

  expect(result.verdict).toBe('refused')
  expect(result.criteria[0]).toMatchObject({ id: 'heartbeat', outcome: 'unverified' })
  expect(result.criteria[0]).toHaveProperty('reason', expect.stringContaining(REFUSAL))
  expect(verifier.requests).toHaveLength(0)
  const comment = renderComment(result)
  expect(comment).toContain('Criteria: 0 proven, 0 failed, 1 unverified.')
  expect(comment).not.toMatch(/\*\*proven\*\*/i)
})

test('the refused traffic withholds proof even with no verifier at all (#496)', async () => {
  const { result } = await judgeExecuted(undeclaredHostRun(), { texts: { heartbeat: HEARTBEAT }, diff: NO_DIFF })
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified' })
  expect(result.verdict).toBe('refused')
})

test('a run refused after its checks ran puts its other proven criteria to the verifier, and is told what was refused (#496)', async () => {
  const executed = undeclaredHostRun([
    { id: 'boot', outcome: 'proven', evidence: ['checks/boot/0/stdout.txt'] },
    { id: 'banner', outcome: 'proven', evidence: ['checks/banner/0/stdout.txt'] },
  ])
  const { result, judgeUsage } = await judgeExecuted(executed, {
    texts: { heartbeat: HEARTBEAT, boot: 'The web app logs that it booted.', banner: 'The home page shows a banner.' },
    diff: NO_DIFF,
    verifier: answers({ findings: [{ criterionId: 'boot', problem: 'the log shows no boot line' }] }, { findings: [] }),
  })

  expect(result.verdict).toBe('refused')
  expect(result.criteria.map((criterion) => [criterion.id, criterion.outcome])).toEqual([
    ['heartbeat', 'unverified'],
    ['boot', 'unverified'],
    ['banner', 'proven'],
  ])
  expect(result.criteria[1]).toHaveProperty('reason', 'verifier: the log shows no boot line')
  expect(judgeUsage).toEqual({ inputTokens: 2, outputTokens: 2 })
})

test('the verifier of a refused run is told the hosts the run refused, so it can see a criterion about that traffic that names no host (#496)', async () => {
  const verifier = answers({ findings: [] })
  const executed = undeclaredHostRun()
  executed.criteria = [{ id: 'pulse', outcome: 'proven', evidence: ['checks/pulse/0/stdout.txt'] }]
  await judgeExecuted(executed, { texts: { pulse: 'The web app tells the uptime service it is alive once a minute.' }, diff: NO_DIFF, verifier })

  expect(verifier.requests).toHaveLength(1)
  expect(verifier.requests[0]?.prompt).toContain(HOST)
  expect(verifier.requests[0]?.prompt).toMatch(/refused/)
})

test('a verifier that does not answer on a refused run leaves its proven criteria unverified, never proven (#496)', async () => {
  const executed = undeclaredHostRun()
  executed.criteria = [{ id: 'banner', outcome: 'proven', evidence: ['checks/banner/0/stdout.txt'] }]
  const { result } = await judgeExecuted(executed, { texts: { banner: 'The home page shows a banner.' }, diff: NO_DIFF, verifier: new FakeAgentRunner([]) })
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('verifier did not answer') })
  expect(result.verdict).toBe('refused')
})

test('a run refused before anything executed makes no model call and stays refused (#496)', async () => {
  const verifier = answers()
  const executed: RunResult = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'refused',
    criteria: [{ id: 'c1', outcome: 'unverified', reason: 'refused: unmet requirement: a macos host (requires.os): this host is linux. Nothing was provisioned.' }],
  }
  const { result, judgeUsage } = await judgeExecuted(executed, { texts: { c1: 'It works.' }, diff: NO_DIFF, verifier })
  expect(verifier.requests).toHaveLength(0)
  expect(judgeUsage).toBeUndefined()
  expect(result.verdict).toBe('refused')
})

test('a several-app run with one app refused puts the other app\'s proven criteria to the verifier (#496)', async () => {
  const verifier = answers({ findings: [{ criterionId: 'c2', problem: 'the screenshot is of the sign-in page' }] })
  const executed: RunResult = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'refused',
    criteria: [
      { id: 'c1', outcome: 'unverified', reason: 'refused: unmet requirement: a macos host (requires.os): this host is linux. Nothing was provisioned.' },
      { id: 'c2', outcome: 'proven', evidence: ['checks/c2/0/page.png'] },
    ],
    profiles: [
      { name: 'desktop', verdict: 'refused', criteria: ['c1'] },
      { name: 'web', verdict: 'passed', criteria: ['c2'] },
    ],
  }
  const { result } = await judgeExecuted(executed, { texts: { c1: 'The app opens.', c2: 'The dashboard lists orders.' }, diff: NO_DIFF, verifier })
  expect(verifier.requests).toHaveLength(1)
  expect(result.verdict).toBe('refused')
  expect(result.criteria[1]).toMatchObject({ id: 'c2', outcome: 'unverified' })
  expect(result.profiles?.map((profile) => profile.verdict)).toEqual(['refused', 'blocked'])
})

test('a blocked run puts its proven criteria to the verifier (#496)', async () => {
  const verifier = answers({ findings: [] })
  const executed: RunResult = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'blocked',
    criteria: [
      { id: 'c1', outcome: 'unverified', reason: 'compose up exited 1' },
      { id: 'c2', outcome: 'proven', evidence: ['checks/c2/0/stdout.txt'] },
    ],
  }
  const { result } = await judgeExecuted(executed, { texts: { c1: 'It boots.', c2: 'It exports.' }, diff: NO_DIFF, verifier })
  expect(verifier.requests).toHaveLength(1)
  expect(result.verdict).toBe('blocked')
})

test('a waived criterion is never published proven and is not put to the verifier (#496)', async () => {
  const verifier = answers()
  const executed: RunResult = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'waived',
    criteria: [{ id: 'c1', outcome: 'proven', evidence: ['checks/c1/0/stdout.txt'] }],
    waived: [{ criterionId: 'c1', by: 'someone' }],
  }
  const { result } = await judgeExecuted(executed, { texts: { c1: 'It exports.' }, diff: NO_DIFF, verifier })
  expect(verifier.requests).toHaveLength(0)
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: 'waived by human' })
  expect(result.verdict).toBe('waived')
})

test('the hosts a run refused are read from every record that can carry one (#496)', () => {
  const executed: RunResult = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    verdict: 'refused',
    criteria: [
      { id: 'c1', outcome: 'unverified', reason: 'refused: undeclared host: cdn.assets.test:443 (tcp), Fonts.Example.test:443 (tcp); the target profile does not list it in target.hosts' },
      { id: 'c2', outcome: 'unverified', reason: 'refused: missing stub: mail.relay.test:unknown (dns)' },
      { id: 'c3', outcome: 'unverified', reason: 'refused: undeclared host: unknown:unknown (tcp); the client profile does not list it in client.hosts' },
    ],
    egress: { containment: 'contained', declared: [], undeclared: [HOST] },
    base: { ref: 'origin/main', status: 'executed', egress: { containment: 'contained', declared: [], undeclared: ['base.only.test'] } },
    profiles: [{ name: 'api', verdict: 'refused', criteria: ['c1'], egress: { containment: 'contained', declared: [], undeclared: ['api.only.test'] } }],
  }
  expect(refusedHostsOf(executed)).toEqual([HOST, 'base.only.test', 'api.only.test', 'cdn.assets.test', 'fonts.example.test', 'mail.relay.test'])
})

test('a refused host withholds only a criterion that names that host, not one naming a longer host that contains it (#496)', async () => {
  const executed = undeclaredHostRun([{ id: 'other', outcome: 'proven', evidence: ['checks/other/0/stdout.txt'] }])
  const { result } = await judgeExecuted(executed, {
    texts: { heartbeat: `It pings ${HOST.toUpperCase()}.`, other: `It reads from eu.${HOST}-mirror.example.` },
    diff: NO_DIFF,
  })
  expect(result.criteria.map((criterion) => criterion.outcome)).toEqual(['unverified', 'proven'])
})

test('a proven criterion the verifier was not asked about is held unverified (#496)', () => {
  const criteria: CriterionVerdict[] = [
    { criterionId: 'asked', outcome: 'proven', regression: false, reason: 'proven at head' },
    { criterionId: 'unasked', outcome: 'proven', regression: false, reason: 'proven at head' },
    { criterionId: 'failed', outcome: 'failed', regression: false, reason: 'failed at head' },
  ]
  expect(holdUnasked(criteria, new Set(['asked']))).toEqual([
    criteria[0],
    { criterionId: 'unasked', outcome: 'unverified', regression: false, reason: 'the verifier was not asked about it, so nothing checked the proof' },
    criteria[2],
  ])
})
