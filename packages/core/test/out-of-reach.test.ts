import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { CellProcess } from '../src/client-cell.js'
import type { CommandCell, CommandCellOptions } from '../src/command-cell.js'
import {
  FakeAgentRunner,
  METRICS_SCHEMA_VERSION,
  REACH_CLASSES,
  RESULT_SCHEMA_VERSION,
  UNPLANNABLE_CLASSES,
  fleetRateOf,
  fleetRunOf,
  jobFromPlan,
  lockPlan,
  metricsSummaryLines,
  namesReachClass,
  outOfReachClassOf,
  outOfReachReason,
  parsePlan,
  planRun,
  renderCheckRun,
  renderComment,
  renderFleetReport,
  renderPlanSummary,
  renderReport,
  runJob,
  summarizeMetrics,
  unverifiedReasonClass,
  type AgentRunResult,
  type CriterionResult,
  type FleetRepositoryState,
  type QaProfile,
  type ReachClass,
  type RunMetricsRecord,
  type RunResult,
} from '../src/index.js'

// #546: a criterion only real CI, a release, a deployment, something after
// the merge or the pull request process can show ends unverified on every
// pull request run. Its class names why and counts it apart, and never
// changes its outcome.

function completed(output: unknown): AgentRunResult {
  return { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: typeof output === 'string' ? output : JSON.stringify(output) }
}

function unplannable(id: string, text: string, unplannableClass?: unknown, why = 'no check a pull request run makes can show it'): Record<string, unknown> {
  return { id, text, unplannable: why, ...(unplannableClass === undefined ? {} : { unplannableClass }) }
}

function answer(...criteria: Record<string, unknown>[]): unknown {
  return { schemaVersion: '1', criteria }
}

const COMMAND = { kind: 'command', name: 'unit', command: 'node --version' }

// Real criteria from qare's own issues, each with the class only CI, a
// release, a deployment, a later run or the process can show.
const OUT_OF_REACH: Array<[ReachClass, string]> = [
  ['ci', 'Every pull request builds the guest and boots it on `ubuntu-latest` under the jailer, as a user of its own, with no network interface'],
  ['ci', 'The guest reports in CI that it has no `/dev/kvm`, no network interface and no module loading'],
  ['ci', 'The image holds a size budget (`images/vm/size-budget`), enforced in CI'],
  ['ci', "A new example in `examples/` uses a custom subnet, static addresses and `extra_hosts`, and CI boots it contained, healthy, with its seed and a check passing"],
  ['ci', 'A QARE run on a pull request carries no Node.js deprecation annotation.'],
  ['release', 'The release publishes `ghcr.io/vividynamics/qare-vm:<version>` for amd64, holding the kernel, the root filesystem, Firecracker and its jailer'],
  ['release', 'The release boots the image before it publishes it, and then boots the published image by digest after verifying its attestation; a release whose guest does not boot is not released'],
  ['release', 'A qare release whose proving-ground score has any false "proven" is not published as latest until the owner overrides it, naming the scenario.'],
  ['release', 'A documented one-line command runs the released CLI, either an npm package or `docker run ghcr.io/vividynamics/qare-web:<release> qare ...`'],
  ['deployment', 'A criterion about a sent message is proven from a real provider on a deployment, with the same check text that is proven from the sink locally'],
  ['after-merge', 'The worker-job scenario is right in 3 of 3 runs on the release that ships this.'],
  ['after-merge', "The binary-output scenario proves its criterion in 3 of 3 runs, with the new test's name visible in the evidence."],
  ['after-merge', 'A qare pull request opened after this merges has at least one criterion `proven` by a `unit-test` check that executed vitest.'],
  ['after-merge', "On the proving ground's `worker-job` scenario, criterion 1 is proven in every run of a score."],
  ['after-merge', 'Three repositories of different kinds run qare on every pull request for two weeks'],
  ['process', 'The draft lands as a pull request in the proving ground that the owner approves and merges; nothing is merged without that approval.'],
  ['process', 'The pull request description names the issue it closes and the release it ships in.'],
]

// Real criteria from qare's own issues that a pull request run can check
// (each was planned, or was a real gap the plan should close), several with
// words that sit near an out-of-reach class without naming it.
const WITHIN_REACH: string[] = [
  'On a pull request, when the run is blocked and every unverified criterion is a planning gap or a check that ran nothing, execute ends green, and it prints one `::warning::` annotation per criterion whose check ran nothing, naming the criterion and the reason. A run with a failed criterion still ends red.',
  "The criterion's reason reaches the result's evidence and the pull request comment unchanged.",
  "A run that boots a compose stack starts every service compose would start by default (every service not held back by a compose `profiles:` entry), including services `app.boot.service` does not depend on.",
  'The caller workflow init writes has a `concurrency` group keyed on the pull request with `cancel-in-progress: true`',
  'The standing report gives the proven-or-failed rate over the same window and the same counting as the fleet report (the latest run of each pull request), naming the window, beside the all-time count.',
  'It also gives the rate for runs on the latest released version that has at least five runs, naming the version.',
  "The screenshots a run pushes to `qa-assets` are under a path that names the workflow run's id and attempt.",
  'When the verdict is blocked, the publish job emits one warning annotation that names the verdict and the outcome counts and links the PR comment.',
  'Every action in `.github/workflows/` is pinned by full commit SHA to a release that runs on Node 24, with the version in the trailing comment.',
  "The credential's value never reaches the planner, the verifier or any published file.",
  "A score per release lists each criterion's expected and actual outcome, counts right, wrong and undecided, and names every false \"proven\" first.",
  'When containment cannot be set up on a daemon, the run is reported uncontained with the reason, never booted half contained',
  "When a check's output is partly binary, the evidence keeps the readable text lines and replaces only the binary spans with a note giving the byte count of each span.",
]

test('the classes are the fixed list the issue names, and gap is the one a pull request run could reach (#546)', () => {
  expect([...REACH_CLASSES]).toEqual(['ci', 'release', 'deployment', 'after-merge', 'process'])
  expect([...UNPLANNABLE_CLASSES]).toEqual(['ci', 'release', 'deployment', 'after-merge', 'process', 'gap'])
})

test('the plan loads an unplannable answer with any class from the list, and refuses one outside it (#546)', () => {
  for (const unplannableClass of UNPLANNABLE_CLASSES) {
    const plan = parsePlan(answer(unplannable('c1', 'x', unplannableClass)))
    expect(plan.criteria[0]).toEqual({ id: 'c1', text: 'x', unplannable: 'no check a pull request run makes can show it', unplannableClass })
  }
  // An answer written before classes were has none, and is a gap.
  expect(parsePlan(answer(unplannable('c1', 'x'))).criteria[0]).not.toHaveProperty('unplannableClass')
  expect(() => parsePlan(answer(unplannable('c1', 'x', 'hardware')))).toThrow(/criteria\[0\]\.unplannableClass.*one of ci, release, deployment, after-merge, process, gap/)
  expect(() => parsePlan(answer(unplannable('c1', 'x', 7)))).toThrow(/unplannableClass/)
  // A class belongs to an unplannable answer only.
  expect(() => parsePlan(answer({ id: 'c1', text: 'x', checks: [COMMAND], unplannableClass: 'ci' }))).toThrow(/criteria\[0\]\.unplannableClass.*unplannable/)
})

test('a class outside the list is corrected once, then refused, like other plan gaps (#546)', async () => {
  const text = 'The image holds a size budget, enforced in CI'
  const fixed = new FakeAgentRunner([completed(answer(unplannable('c1', text, 'hardware'))), completed(answer(unplannable('c1', text, 'ci')))])
  const plan = await planRun(fixed, { criteria: [{ id: 'c1', text }], diff: 'diff --git a/a b/a' })
  expect(fixed.requests).toHaveLength(2)
  expect(fixed.requests[1]?.prompt).toContain('unplannableClass')
  expect(plan.criteria[0]).toMatchObject({ id: 'c1', unplannableClass: 'ci' })

  const held = new FakeAgentRunner([completed(answer(unplannable('c1', text, 'hardware'))), completed(answer(unplannable('c1', text, 'hardware')))])
  await expect(planRun(held, { criteria: [{ id: 'c1', text }], diff: 'diff --git a/a b/a' })).rejects.toThrow(/the model could not produce a usable plan: .*unplannableClass/)
  expect(held.requests).toHaveLength(2)
})

test('the planner is told to mark a criterion of the first five classes unplannable rather than plan a static check of the text that configures it (#546)', async () => {
  const runner = new FakeAgentRunner([completed(answer({ id: 'c1', text: 'x', checks: [COMMAND] }))])
  await planRun(runner, { criteria: [{ id: 'c1', text: 'x' }], diff: 'diff --git a/a b/a' })
  const prompt = runner.requests[0]?.prompt ?? ''
  for (const unplannableClass of UNPLANNABLE_CLASSES) expect(prompt).toContain(`"${unplannableClass}"`)
  expect(prompt).toContain('mark it unplannable with that class rather than plan a static check of the text that configures it')
  expect(prompt).toContain('A criterion a pull request run could check is never given one of those classes')
  // The answer schema offers the classes, and the plan step still holds them in code.
  const schema = JSON.parse(runner.requests[0]?.outputSchema ?? '{}')
  expect(schema.properties.criteria.items.properties.unplannableClass).toEqual({ type: 'string', enum: [...UNPLANNABLE_CLASSES] })
})

test('the wording rule holds for real criteria from qare\'s own runs: each out-of-reach criterion names its class, and none within reach names any (#546)', () => {
  for (const [reachClass, text] of OUT_OF_REACH) expect([reachClass, text, namesReachClass(reachClass, text)]).toEqual([reachClass, text, true])
  for (const text of WITHIN_REACH) for (const reachClass of REACH_CLASSES) expect([reachClass, text, namesReachClass(reachClass, text)]).toEqual([reachClass, text, false])
})

test('an out-of-reach class stands at once when the criterion\'s own words name it (#546)', async () => {
  for (const [reachClass, text] of OUT_OF_REACH) {
    const runner = new FakeAgentRunner([completed(answer(unplannable('c1', text, reachClass)))])
    const plan = await planRun(runner, { criteria: [{ id: 'c1', text }], diff: 'diff --git a/a b/a' })
    expect([text, runner.requests.length, plan.criteria[0]]).toEqual([text, 1, expect.objectContaining({ unplannableClass: reachClass })])
  }
})

test('a criterion a pull request run could check cannot escape into an out-of-reach class: corrected once, then counted as a gap (#546)', async () => {
  const text = WITHIN_REACH[0] as string
  // Corrected once, and the planner plans it.
  const planned = new FakeAgentRunner([completed(answer(unplannable('c1', text, 'ci'))), completed(answer({ id: 'c1', text, checks: [COMMAND] }))])
  const plan = await planRun(planned, { criteria: [{ id: 'c1', text }], diff: 'diff --git a/a b/a' })
  expect(planned.requests).toHaveLength(2)
  expect(planned.requests[1]?.prompt).toContain('criterion c1 is marked unplannable as "ci"')
  expect(planned.requests[1]?.prompt).toContain("its words name nothing only real CI, a hosted runner or hardware shows")
  expect(plan.criteria[0]).toHaveProperty('checks')

  // Held after the correction: the criterion stays unplannable, and counts as a gap.
  for (const text of WITHIN_REACH) {
    for (const reachClass of REACH_CLASSES) {
      const held = new FakeAgentRunner([completed(answer(unplannable('c1', text, reachClass))), completed(answer(unplannable('c1', text, reachClass)))])
      const kept = await planRun(held, { criteria: [{ id: 'c1', text }], diff: 'diff --git a/a b/a' })
      expect(held.requests).toHaveLength(2)
      expect(kept.criteria[0]).toMatchObject({ id: 'c1', unplannableClass: 'gap' })
      expect((kept.criteria[0] as { unplannable: string }).unplannable).toContain(`marked "${reachClass}", which its words do not name, so it counts as a gap`)
    }
  }

  // The words are read from the criterion as asked, never from the model's copy of it.
  const rewritten = new FakeAgentRunner([completed(answer(unplannable('c1', 'enforced in CI', 'ci'))), completed(answer(unplannable('c1', 'enforced in CI', 'ci')))])
  const read = await planRun(rewritten, { criteria: [{ id: 'c1', text }], diff: 'diff --git a/a b/a' })
  expect(read.criteria[0]).toMatchObject({ unplannableClass: 'gap' })
})

test('the escape check costs only the criterion that escaped: the others in its answer keep their plan (#546)', async () => {
  const within = WITHIN_REACH[1] as string
  const ci = 'The image holds a size budget (`images/vm/size-budget`), enforced in CI'
  const both = answer({ id: 'c1', text: 'planned', checks: [COMMAND] }, unplannable('c2', within, 'process'), unplannable('c3', ci, 'ci'))
  const runner = new FakeAgentRunner([completed(both), completed(both)])
  const plan = await planRun(runner, { criteria: [{ id: 'c1', text: 'planned' }, { id: 'c2', text: within }, { id: 'c3', text: ci }], diff: 'diff --git a/a b/a', batchSize: 3 })
  expect(plan.criteria.map((criterion) => ('checks' in criterion ? 'checks' : criterion.unplannableClass))).toEqual(['checks', 'gap', 'ci'])
})

test('the job carries the class in the reason code writes, opening as every planning gap does; a gap keeps the reason it had (#546)', () => {
  const plan = parsePlan(answer(unplannable('c1', 'x', 'release', 'only the release workflow publishes it'), unplannable('c2', 'y', 'gap', 'no suite runs it'), unplannable('c3', 'z')))
  const { job } = jobFromPlan(plan, { id: 'job-546', repoPath: '/work', baseRef: 'a', headRef: 'b', profile: { path: '.qa' }, evidenceDir: 'e' })
  expect(job.criteria.map((criterion) => criterion.unrunnable)).toEqual([
    "the planner could not plan it (outside a pull request's reach: release): only the release workflow publishes it",
    'the planner could not plan it: no suite runs it',
    'the planner could not plan it: no check a pull request run makes can show it',
  ])
})

test('the plan summary names the class, and a locked plan keeps it (#546)', () => {
  const plan = parsePlan(answer(unplannable('c1', 'The release publishes the image', 'release', 'only the release workflow publishes it'), unplannable('c2', 'y', 'gap', 'no suite runs it')))
  const summary = renderPlanSummary(plan)
  expect(summary).toContain("| none: outside a pull request's reach (release) | `only the release workflow publishes it` |")
  expect(summary).toContain('| none: unplannable | `no suite runs it` |')
  expect(lockPlan(plan).locked.criteria.map((criterion) => ('unplannableClass' in criterion ? criterion.unplannableClass : undefined))).toEqual(['release', 'gap'])
})

const PROFILE: QaProfile = {
  app: {
    boot: { compose: 'compose.qa.yaml', service: 'admin' },
    health: { http: ['http:', '//localhost:3000/up'].join(''), timeout: '120s' },
    seed: { command: 'true' },
    login: { fixture: 'fixtures/users.yml', role: 'admin' },
  },
  stubs: [],
  suites: [],
  visual: { widths: [], themes: [] },
}

function cell(): (opts: Omit<CommandCellOptions, 'image'>) => Promise<CommandCell> {
  return async (opts) => ({
    run: (argv, env) => spawn(argv[0] ?? '', argv.slice(1), { cwd: opts.checkout, env, stdio: ['ignore', 'pipe', 'pipe'] }) as unknown as CellProcess,
    record: () => ({ reached: [] }),
    dispose: async () => undefined,
    reap: () => undefined,
  })
}

test('the class never changes the outcome: an out-of-reach criterion runs nothing and is unverified, and the run stays blocked (#546)', async () => {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-out-of-reach-'))
  try {
    const plan = parsePlan(answer({ id: 'c-ok', text: 'node runs', checks: [COMMAND] }, unplannable('c-ci', 'The image holds a size budget, enforced in CI', 'ci', 'only the CI job builds the image')))
    const { job } = jobFromPlan(plan, { id: 'job-546', repoPath, baseRef: 'HEAD', headRef: 'HEAD', profile: { inline: PROFILE }, evidenceDir: join(repoPath, 'evidence') })
    const { result } = await runJob(job, {
      runCompose: async () => ({ code: 0, stdout: '', stderr: '' }),
      probe: async () => ({ ok: true }),
      pollIntervalMs: 1,
      clientCell: { problem: async () => undefined },
      commandCell: { start: cell() },
    })
    expect(result.verdict).toBe('blocked')
    expect(result.criteria.find((criterion) => criterion.id === 'c-ok')?.outcome).toBe('proven')
    expect(result.criteria.find((criterion) => criterion.id === 'c-ci')).toMatchObject({
      outcome: 'unverified',
      reason: "the planner could not plan it (outside a pull request's reach: ci): only the CI job builds the image",
    })
    expect(result.criteria.find((criterion) => criterion.id === 'c-ci')?.evidence ?? []).toEqual([])
  } finally {
    await rm(repoPath, { recursive: true, force: true })
  }
})

test('the class is read only from the opening code writes: a planner reason cannot claim one (#546)', () => {
  expect(outOfReachClassOf(outOfReachReason('after-merge', 'it counts later runs'))).toBe('after-merge')
  expect(outOfReachClassOf("the planner could not plan it: (outside a pull request's reach: ci): it names CI")).toBeUndefined()
  expect(outOfReachClassOf("the planner could not plan it (outside a pull request's reach: hardware): x")).toBeUndefined()
  expect(outOfReachClassOf('the planner could not plan it: no suite runs it')).toBeUndefined()
  expect(outOfReachClassOf(undefined)).toBeUndefined()
})

test('the reason class from #547 counts an out-of-reach criterion apart from a planning gap (#546)', () => {
  expect(unverifiedReasonClass(outOfReachReason('ci', 'only a hosted runner boots the guest'))).toBe('out-of-reach')
  expect(unverifiedReasonClass(outOfReachReason('process', 'the model call failed is what the description says'))).toBe('out-of-reach')
  expect(unverifiedReasonClass('the planner could not plan it: no suite runs it')).toBe('planning')
})

const CI_REASON = outOfReachReason('ci', 'only a hosted runner with /dev/kvm boots the guest')
const RELEASE_REASON = outOfReachReason('release', 'only the release workflow publishes the image')

function result(criteria: CriterionResult[]): RunResult {
  return { schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'blocked', criteria }
}

const MIXED = result([
  { id: 'c-ci', text: 'The guest reports in CI that it has no /dev/kvm', outcome: 'unverified', reason: CI_REASON },
  { id: 'c-ok', text: 'The loader refuses a bad field', outcome: 'proven', evidence: ['checks/c-ok/0/command.json'] },
  { id: 'c-rel', text: 'The release publishes the image', outcome: 'unverified', reason: RELEASE_REASON },
  { id: 'c-gap', text: 'The step prints a warning', outcome: 'unverified', reason: 'the planner could not plan it: no suite runs it' },
])

function rows(markdown: string): string[] {
  return markdown.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| ---') && !line.startsWith('| criterion'))
}

test('the comment lists out-of-reach criteria together, each with its class, unverified and never proven (#546)', () => {
  for (const links of [{ kind: 'relative' as const }, { kind: 'artifact' as const }]) {
    const comment = renderComment(MIXED, links)
    expect(comment).toContain("Criteria: 1 proven, 0 failed, 3 unverified, 2 of them outside a pull request's reach.")
    const table = rows(comment)
    // The criteria within reach first, then the ones outside it, together.
    expect(table.map((row) => /c-(ci|ok|rel|gap)/.exec(row)?.[0])).toEqual(['c-ok', 'c-gap', 'c-ci', 'c-rel'])
    expect(table[2]).toContain("unverified, outside a pull request's reach (ci)")
    expect(table[3]).toContain("unverified, outside a pull request's reach (release)")
    // The planner's own reason, without the opening the class already says.
    expect(table[2]).toContain('only a hosted runner with /dev/kvm boots the guest')
    expect(table[2]).not.toContain('the planner could not plan it')
    expect(table[1]).toContain('the planner could not plan it: no suite runs it')
    expect(comment).toContain(
      "Criteria outside a pull request's reach (ci 1, release 1) can be shown only by real CI, a release, a deployment, something after the merge or the pull request process, so no check this run makes can show them. They stay unverified and are never proven here: keep them in the issue's done-when list.",
    )
    expect(table.filter((row) => row.includes('outside')).every((row) => !row.includes('proven'))).toBe(true)
  }
  // A run with none says nothing of the kind.
  const plain = renderComment(result([{ id: 'c-gap', text: 'x', outcome: 'unverified', reason: 'the planner could not plan it: no suite runs it' }]))
  expect(plain).not.toContain('outside a pull request')
  expect(plain).toContain('Criteria: 0 proven, 0 failed, 1 unverified.')
})

test('the report and the check run read the same as the comment, and the verdict is untouched (#546)', () => {
  const report = renderReport(MIXED, { kind: 'artifact' })
  expect(report).toContain("Criteria: 1 proven, 0 failed, 3 unverified, 2 of them outside a pull request's reach.")
  expect(rows(report).map((row) => /c-(ci|ok|rel|gap)/.exec(row)?.[0])).toEqual(['c-ok', 'c-gap', 'c-ci', 'c-rel'])
  const check = renderCheckRun(MIXED)
  expect(check.conclusion).toBe('neutral')
  expect(check.summary).toContain("verdict blocked: 1 proven, 0 failed, 3 unverified, 2 of them outside a pull request's reach")
  expect(rows(check.summary).map((row) => /c-(ci|ok|rel|gap)/.exec(row)?.[0])).toEqual(['c-ok', 'c-gap', 'c-ci', 'c-rel'])
})

const NOW = new Date('2026-12-07T12:00:00.000Z')

function record(runId: string, pr: number, outcomes: Array<string | [string, string]>, qareVersion = '2026.12.44'): RunMetricsRecord {
  const selected = outcomes.map((outcome, index) => (typeof outcome === 'string' ? { id: `c${index}`, outcome } : { id: `c${index}`, outcome: outcome[0], reason: outcome[1] }))
  const counts: Record<string, number> = {}
  for (const criterion of selected) counts[criterion.outcome] = (counts[criterion.outcome] ?? 0) + 1
  return {
    schemaVersion: METRICS_SCHEMA_VERSION,
    runId,
    recordedAt: '2026-12-05T10:00:00.000Z',
    startedAt: '2026-12-05T09:50:00.000Z',
    finishedAt: '2026-12-05T10:00:00.000Z',
    wallMs: 600000,
    verdict: 'blocked',
    criteria: { selected, counts },
    context: { pr },
    qareVersion,
  }
}

const RUNS = [
  record('pr-1', 1, ['proven', 'failed', ['unverified', CI_REASON], ['unverified', 'the planner could not plan it: no suite runs it']]),
  record('pr-2', 2, ['proven', ['unverified', RELEASE_REASON], ['unverified', outOfReachReason('after-merge', 'it counts three runs of a release')]]),
  record('pr-3', 3, ['proven', 'proven']),
  record('pr-4', 4, ['proven']),
  record('pr-5', 5, ['unverified']),
]

test('the standing report gives the rate as today and over the criteria a pull request can reach, on the window and the version (#546)', () => {
  const lines = metricsSummaryLines(summarizeMetrics({ runs: RUNS, notes: [], malformed: 0 }, NOW))
  expect(lines).toContain(
    'proven or failed over the last 30 days (2026-11-08 to 2026-12-07): 6 of 11 criteria (54.5%), over 5 pull requests, counting the latest run of each',
  )
  expect(lines).toContain(
    "proven or failed within a pull request's reach over the last 30 days (2026-11-08 to 2026-12-07): 6 of 8 criteria (75.0%), leaving out 3 criteria outside a pull request's reach",
  )
  expect(lines).toContain(
    "proven or failed within a pull request's reach on 2026.12.44: 6 of 8 criteria (75.0%), leaving out 3 criteria outside a pull request's reach",
  )
  expect(lines.find((line) => line.startsWith('unverified over the last 30 days'))).toContain(
    "planning gap 1, outside a pull request's reach 3 (ci 1, release 1, after-merge 1)",
  )
})

test('the fleet report gives the same two rates, counted by the same shared function (#546)', () => {
  const summary = summarizeMetrics({ runs: RUNS, notes: [], malformed: 0 }, NOW)
  const fleet = fleetRateOf(RUNS.map((run) => fleetRunOf(run)).filter((run) => run !== undefined), summary.rates.window)
  expect(fleet).toMatchObject({ criteria: 11, decided: 6, outOfReach: 3 })
  expect(summary.rates.windowed).toMatchObject({ criteria: fleet.criteria, decided: fleet.decided, outOfReach: fleet.outOfReach })
  const state: FleetRepositoryState = { repository: 'acme/web', rate: fleet, ledger: 'absent', runs: [], issues: { regression: [], environment: [], failure: [] } }
  const page = renderFleetReport([state], '2026-12-07T12:00:00.000Z')
  expect(page).toContain("| repository | latest run | open regressions | ledger | coverage | stale | proven or failed | within a pull request's reach | needs attention |")
  expect(page).toMatch(/\| `acme\/web` \|.*\| 54% \| 75% \|/)
  expect(page).toContain(
    "- Proven or failed within a pull request's reach from 2026-11-08 to 2026-12-07: 6 of 8 criteria (75.0%), leaving out 3 criteria outside a pull request's reach.",
  )
  // A record written before reasons were counts every criterion within reach.
  expect(fleetRunOf({ ...(RUNS[0] as RunMetricsRecord), criteria: { selected: [], counts: { proven: 1, unverified: 2 } } })).not.toHaveProperty('outOfReach')
})
