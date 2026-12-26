import { existsSync } from 'node:fs'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { FakeAgentRunner, SUITE_TAIL_BYTES, classifyMainRun, evidenceOf, judgeExecuted, prepareVerifierInputs, renderComment, runJob, runSuiteCheck, type Job, type QaProfile } from '../src/index.js'

// #272: two Cucumber suites exited 1 on a consumer's run and nothing they
// printed was kept. The only evidence was suite.txt (the command, the
// outcome, the exit code), so the failure could not be read, and a flaky
// suite could not be told from a real one.

const HEALTH_URL = ['http:', '//localhost:3000/up'].join('')
const BOOT = { runCompose: async () => ({ code: 0, stdout: '', stderr: '' }), probe: async () => ({ ok: true }), pollIntervalMs: 1 }

function profileWith(suiteCommand: string, redact?: QaProfile['redact']): QaProfile {
  return {
    app: {
      boot: { compose: 'compose.qa.yaml', service: 'web' },
      health: { http: HEALTH_URL, timeout: '120s' },
      seed: { command: 'true' },
      login: { fixture: 'fixtures/users.yml', role: 'admin' },
    },
    stubs: [],
    visual: { widths: [], themes: [] },
    suites: [{ name: 'sign-in', command: suiteCommand, kind: 'flow' }],
    ...(redact === undefined ? {} : { redact }),
  }
}

/** A job whose one criterion is proven by the suite, with `script` as the suite's program. */
async function suiteJob(script: string, redact?: QaProfile['redact']): Promise<Job> {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-suite-output-'))
  await writeFile(join(repoPath, 'suite.js'), script)
  return {
    id: 'job-suite-output',
    repoPath,
    baseRef: 'main',
    headRef: 'HEAD~1',
    profile: { inline: profileWith('node suite.js', redact) },
    criteria: [{ id: 'criterion-1', text: 'a member signs in', checks: [{ kind: 'flow', suite: 'sign-in' }] }],
    evidenceDir: join(repoPath, 'evidence'),
    post: 'none',
  }
}

const checkFile = (job: Job, name: string): string => join(job.evidenceDir, 'checks', 'criterion-1', '0', name)

// #463: a Before hook can fail a scenario and even write a failed JUnit
// testcase without exercising a single step of the behaviour.
test.each([
  ['a Before hook skipped every step', '1 scenario (1 failed)\n11 steps (11 skipped)'],
  ['a failed driver reported no steps', ''],
  ['a test run selected no scenario', '0 scenarios\n0 steps'],
])('a suite is an environment failure when %s, even against a proven base', async (_, summary) => {
  const job = await suiteJob('')
  const base = await mkdtemp(join(tmpdir(), 'qare-suite-base-'))
  const profile = profileWith('node qa-cucumber-junit {{test}}', { values: ['private-fixture'] })
  profile.base = { criteria: 'all' }
  Object.assign(profile.suites[0]!, { filter: 'test', report: 'junit-xml' })
  job.profile = { inline: profile }
  job.criteria[0]!.checks = [{ kind: 'flow', suite: 'sign-in', filter: 'features/login.feature:3' }]
  await writeFile(join(base, 'qa-cucumber-junit'), `console.log('1 step (1 passed)'); console.log('<testcase name="login"/>')`)
  await writeFile(join(job.repoPath, 'qa-cucumber-junit'), [
    `console.log(${JSON.stringify(summary)})`,
    `console.log('<testcase name="login"><failure/></testcase>')`,
    "console.error('driver unavailable for private-fixture\\nat setup\\nat startup\\nat main')",
    'process.exitCode = 1',
  ].join('\n'))

  const { result } = await runJob(job, { ...BOOT, base: { repoPath: base } })

  expect(result.verdict).toBe('blocked')
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', base: { outcome: 'proven' } })
  expect(result.criteria[0]).not.toHaveProperty('regression')
  const comment = renderComment(result)
  expect(comment).toContain('could not verify (environment)')
  expect(comment).toContain('no step passed or failed')
  expect(comment).toContain('driver unavailable for [redacted]')
  expect(comment).toContain('at main')
  expect(comment).not.toContain('private-fixture')
  expect(comment).not.toContain('failed (regression)')
  const saved = JSON.parse(await readFile(join(job.evidenceDir, 'head/checks/criterion-1/0/suite.txt'), 'utf8'))
  expect(saved).toMatchObject({ outcome: 'unverified', exit_code: 1, filter: 'features/login.feature:3' })
  expect(saved.reason).toContain('driver unavailable for [redacted]')
  expect(classifyMainRun(result, { entries: [], changes: [] })).toMatchObject({ findings: [], environment: { kind: 'environment' } })
})

test('a coloured step summary on stderr can show a whole suite ran nothing (#463)', async () => {
  const job = await suiteJob("console.error('1 scenario (1 failed)\\r\\n1 step (\\x1b[36m1 skipped\\x1b[0m)'); process.exitCode = 1")
  const { result } = await runJob(job, BOOT)
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('1 step (1 skipped)') })
})

test('a suite explicitly reporting only skipped steps proves nothing even on a zero exit (#463)', async () => {
  const job = await suiteJob("console.log('1 scenario (1 skipped)\\n2 steps (2 skipped)')")
  const { result } = await runJob(job, BOOT)
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('2 steps (2 skipped)') })
})

test.each(['1 scenario (1 failed)', '2 scenarios (2 failed)\n0 steps'])('a wrapper reporting failed scenarios without any exercised step is unverified (#463) %s', async (summary) => {
  const job = await suiteJob(`console.log(${JSON.stringify(summary)}); process.exitCode = 1`)
  const { result } = await runJob(job, BOOT)
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('no step passed or failed') })
  expect(classifyMainRun(result, { entries: [], changes: [] })).toMatchObject({ findings: [], environment: { kind: 'environment' } })
})

test('explicit skipped counts take precedence over the step text a formatter printed (#463)', async () => {
  const job = await suiteJob("console.log('  Given a user\\n1 scenario (1 failed)\\n1 step (1 skipped)'); process.exitCode = 1")
  const { result } = await runJob(job, BOOT)
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('1 step (1 skipped)') })
})

test.each([
  ['a silent exit', '', ''],
  ['no steps', '0 steps', ''],
  ['a driver error before any step', '', 'failed to start driver for private-fixture'],
  ['a hook error on stdout', 'Before hook failed: browser unavailable', ''],
  ['a skipped TAP test', 'ok 1 - login # SKIP missing driver', ''],
])('a non-Cucumber wrapper with %s is unverified even against a proven base (#463)', async (_, stdout, stderr) => {
  const job = await suiteJob(`process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = 1`)
  job.profile = { inline: { ...profileWith('node suite.js', { values: ['private-fixture'] }), base: { criteria: 'all' } } }
  const base = await suiteJob("console.log('1 step (1 passed)')")
  const { result } = await runJob(job, { ...BOOT, base: { repoPath: base.repoPath } })
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', base: { outcome: 'proven' } })
  expect(result.criteria[0]).not.toHaveProperty('regression')
  const comment = renderComment(result)
  expect(comment).toContain('could not verify (environment)')
  expect(comment).not.toContain('private-fixture')
  if (stderr) expect(comment).toContain('failed to start driver for [redacted]')
  if (stdout) expect(comment).toContain(stdout)
  expect(classifyMainRun(result, { entries: [], changes: [] })).toMatchObject({ findings: [], environment: { kind: 'environment' } })
})

test.each([
  'not ok 1 - login rejected\n0 steps',
  'AssertionError: missing dashboard',
  '3 tests, 1 failed',
])('a non-Cucumber suite that reports a test failure keeps its regression (#463) %s', async (message) => {
  const job = await suiteJob(`console.error(${JSON.stringify(message)}); process.exitCode = 1`)
  job.profile = { inline: { ...profileWith('node suite.js'), base: { criteria: 'all' } } }
  const base = await suiteJob("console.log('ok 1 - login')")
  const { result } = await runJob(job, { ...BOOT, base: { repoPath: base.repoPath } })
  expect(result.criteria[0]).toMatchObject({ outcome: 'failed', regression: true, reason: expect.stringContaining('suite sign-in exited 1') })
})

test.each([
  '<testcase name="sign-in"><failure/></testcase>',
  JSON.stringify({ testResults: [{ assertionResults: [{ status: 'failed', fullName: 'sign-in' }] }] }),
])('a non-Cucumber suite can demonstrate a test ran with a machine-readable report (#463) %s', async (report) => {
  const job = await suiteJob(`console.log(${JSON.stringify(report)}); process.exitCode = 1`)
  const { result } = await runJob(job, BOOT)
  expect(result.criteria[0]).toMatchObject({ outcome: 'failed' })
})

test.each(['', 'file does not exist'])('a command suite can fail an ordinary check without a step report (#463) %s', async (message) => {
  const job = await suiteJob(`process.stderr.write(${JSON.stringify(message)}); process.exitCode = 1`)
  const profile = profileWith('node suite.js')
  profile.suites[0]!.kind = 'command'
  job.profile = { inline: profile }
  const { result } = await runJob(job, BOOT)
  expect(result.criteria[0]).toMatchObject({ outcome: 'failed', reason: expect.stringContaining('suite sign-in exited 1') })
  if (message) expect(result.criteria[0]?.reason).toContain(message)
})

test('a failed step still regresses even if another scenario ran nothing (#463)', async () => {
  const job = await suiteJob("console.log('3 steps (1 failed, 2 skipped)'); console.error('1 step (1 skipped)'); process.exitCode = 1")
  job.profile = { inline: { ...profileWith('node suite.js'), base: { criteria: 'all' } } }
  const base = await suiteJob("console.log('3 steps (3 passed)')")
  const { result } = await runJob(job, { ...BOOT, base: { repoPath: base.repoPath } })
  expect(result.criteria[0]).toMatchObject({ outcome: 'failed', regression: true, base: { outcome: 'proven' } })
  expect(renderComment(result)).toContain('failed (regression)')
})

const FAILING = [
  "console.log('Feature: Sign in')",
  "console.log('  Scenario: A member signs in with a password')",
  "console.log('    Then they land on the dashboard')",
  "console.log('      expected to find text \"Dashboard\" but there were no matches (RSpec::Expectations::ExpectationNotMetError)')",
  "console.log('1 scenario (1 failed)')",
  "console.error('warning: the browser closed while a request was in flight')",
  'process.exitCode = 1',
].join('\n')

test('a failed suite saves what it wrote to stdout and stderr beside suite.txt, and lists both as evidence', async () => {
  const job = await suiteJob(FAILING)

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]).toMatchObject({ id: 'criterion-1', outcome: 'failed' })
  expect(result.criteria[0]?.evidence).toEqual(['checks/criterion-1/0/suite.txt', 'checks/criterion-1/0/stdout.txt', 'checks/criterion-1/0/stderr.txt'])
  const stdout = await readFile(checkFile(job, 'stdout.txt'), 'utf8')
  expect(stdout).toContain('Scenario: A member signs in with a password')
  expect(stdout).toContain('1 scenario (1 failed)')
  expect(await readFile(checkFile(job, 'stderr.txt'), 'utf8')).toContain('warning: the browser closed while a request was in flight')
  // suite.txt still says what ran and how it ended, and now what it closed with.
  expect(JSON.parse(await readFile(checkFile(job, 'suite.txt'), 'utf8'))).toMatchObject({ suite: 'sign-in', command: 'node suite.js', outcome: 'failed', exit_code: 1 })
})

test("a failed suite's reason carries the last lines of its output, so the comment says what failed", async () => {
  const job = await suiteJob(FAILING)

  const { result } = await runJob(job, BOOT)

  const reason = (result.criteria[0] as { reason?: string }).reason ?? ''
  expect(reason).toMatch(/^suite sign-in exited 1; its output ended: /)
  expect(reason).toContain('expected to find text "Dashboard" but there were no matches')
  expect(reason).toContain('1 scenario (1 failed)')
  expect(reason).toContain('stderr ended: warning: the browser closed while a request was in flight')
  // One line in the comment's table: the lines are joined, not left as line breaks.
  expect(reason).not.toContain('\n')
})

test('the reason is bounded: a long run gives its last lines only, without the colour codes a test runner prints', async () => {
  const script = [
    "for (let i = 1; i <= 400; i += 1) console.log('step ' + i + ' passed ' + 'x'.repeat(300))",
    "console.log('\\u001b[31mFailing Scenarios:\\u001b[0m')",
    "console.log('\\u001b[31mcucumber features/sign_in.feature:12\\u001b[0m')",
    'process.exitCode = 1',
  ].join('\n')
  const job = await suiteJob(script)

  const { result } = await runJob(job, BOOT)

  const reason = (result.criteria[0] as { reason?: string }).reason ?? ''
  expect(reason).toContain('Failing Scenarios: / cucumber features/sign_in.feature:12')
  expect(reason).not.toContain('\u001b')
  expect(reason).not.toContain('step 1 passed')
  expect(reason.length).toBeLessThan(1500)
  // The file keeps everything, and keeps it as the suite wrote it.
  const stdout = await readFile(checkFile(job, 'stdout.txt'), 'utf8')
  expect(stdout).toContain('step 1 passed')
  expect(stdout).toContain('\u001b[31mFailing Scenarios:')
})

test('a suite that passes saves its output too, and the verifier is given the files as evidence for the criterion', async () => {
  const job = await suiteJob("console.log('1 scenario (1 passed)')")

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]).toMatchObject({ outcome: 'proven' })
  expect(await readFile(checkFile(job, 'stdout.txt'), 'utf8')).toContain('1 scenario (1 passed)')
  expect(await readFile(checkFile(job, 'stderr.txt'), 'utf8')).toBe('')
  const inputs = prepareVerifierInputs({
    criteria: [{ criterionId: 'criterion-1', outcome: 'proven', regression: false }],
    texts: { 'criterion-1': 'a member signs in' },
    evidence: { 'criterion-1': evidenceOf(result.criteria[0]!) },
    diff: '',
  })
  expect(inputs.claims[0]?.evidence).toEqual(['checks/criterion-1/0/suite.txt', 'checks/criterion-1/0/stdout.txt', 'checks/criterion-1/0/stderr.txt'])
})

test('the saved output and the reason are swept for secrets, by the built-in rules and the profile\'s own', async () => {
  const script = [
    "console.log('signing in as fixture-member-7781')",
    "console.log('API_TOKEN=hunter2-live-value')",
    "console.error('fixture-member-7781 was refused')",
    'process.exitCode = 1',
  ].join('\n')
  const job = await suiteJob(script, { values: ['fixture-member-7781'] })

  const { result } = await runJob(job, BOOT)

  const stdout = await readFile(checkFile(job, 'stdout.txt'), 'utf8')
  const stderr = await readFile(checkFile(job, 'stderr.txt'), 'utf8')
  const reason = (result.criteria[0] as { reason?: string }).reason ?? ''
  for (const text of [stdout, stderr, reason]) {
    expect(text).not.toContain('hunter2-live-value')
    expect(text).not.toContain('fixture-member-7781')
  }
  expect(stdout).toContain('API_TOKEN=[redacted]')
  expect(reason).toContain('[redacted] was refused')
})

test('the output is bounded with the tail kept: the end of a test run is where the failure is', async () => {
  // About 1.5 MiB of passing steps, then the failure.
  const script = [
    "const line = 'step passed ' + 'x'.repeat(1000) + '\\n'",
    "process.stdout.write('FIRST LINE OF THE RUN\\n')",
    'for (let i = 0; i < 1500; i += 1) process.stdout.write(line)',
    "process.stdout.write('LAST LINE: 1 scenario (1 failed)\\n')",
    'process.exitCode = 1',
  ].join('\n')
  const job = await suiteJob(script)

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]).toMatchObject({ outcome: 'failed' })
  const stdout = await readFile(checkFile(job, 'stdout.txt'), 'utf8')
  expect(stdout).toContain('LAST LINE: 1 scenario (1 failed)')
  expect(stdout).not.toContain('FIRST LINE OF THE RUN')
  expect(stdout).toMatch(/^\[the start was dropped: only the last 1 MiB is kept\]\n/)
  expect((await stat(checkFile(job, 'stdout.txt'))).size).toBeLessThan(1024 * 1024 + 200)
  expect((result.criteria[0] as { reason?: string }).reason).toContain('LAST LINE: 1 scenario (1 failed)')
})

test('a long value the profile redacts is swept before the reason shortens its line, so no part of it is published', async () => {
  const secret = `fixture-${'k'.repeat(300)}-end`
  const job = await suiteJob(`console.log(${JSON.stringify(`the session cookie was ${secret}`)})\nprocess.exitCode = 1`, { values: [secret] })

  const { result } = await runJob(job, BOOT)

  const reason = (result.criteria[0] as { reason?: string }).reason ?? ''
  expect(reason).toContain('the session cookie was [redacted]')
  expect(reason).not.toContain('kkkk')
  expect(await readFile(checkFile(job, 'suite.txt'), 'utf8')).not.toContain('kkkk')
})

test('the bound is in bytes: a megabyte and a half of three-byte characters is saved as one mebibyte', async () => {
  const script = [
    "const line = '\\u754c'.repeat(1000) + '\\n'",
    'for (let i = 0; i < 600; i += 1) process.stdout.write(line)',
    "process.stdout.write('LAST LINE\\n')",
    'process.exitCode = 1',
  ].join('\n')
  const job = await suiteJob(script)

  await runJob(job, BOOT)

  const stdout = await readFile(checkFile(job, 'stdout.txt'), 'utf8')
  expect((await stat(checkFile(job, 'stdout.txt'))).size).toBeLessThan(1024 * 1024 + 200)
  expect(stdout).toMatch(/^\[the start was dropped: only the last 1 MiB is kept\]\n/)
  expect(stdout.endsWith('LAST LINE\n')).toBe(true)
  // The cut fell inside a line, and the line it fell in is gone: every line kept is whole.
  expect(stdout.split('\n').slice(1, -2).every((line) => line.length === 1000)).toBe(true)
  expect(stdout).not.toContain('\ufffd')
})

test('a cut with no whole line after it keeps nothing: a fragment may be the rest of a secret', async () => {
  const secret = `fixture-${'k'.repeat(300)}-end`
  // One line longer than the bound, with no line break anywhere, ending in a value the profile redacts.
  const script = `process.stdout.write('y'.repeat(1024 * 1024 + 4096 - 150) + ${JSON.stringify(secret)})\nprocess.exitCode = 1`
  const job = await suiteJob(script, { values: [secret] })

  const { result } = await runJob(job, BOOT)

  expect(await readFile(checkFile(job, 'stdout.txt'), 'utf8')).toBe('[the start was dropped: only the last 1 MiB is kept]\n[the kept part held no complete line, so nothing of it is shown]\n')
  expect((result.criteria[0] as { reason?: string }).reason).toBe('suite sign-in exited 1')

  // The same with carriage returns for line ends, as a progress display writes: the whole lines after the cut are kept.
  const carriage = await suiteJob("process.stdout.write('z'.repeat(1024 * 1024 + 4096) + '\\rprogress 99%\\rprogress 100%')\nprocess.exitCode = 1")
  await runJob(carriage, BOOT)
  expect(await readFile(checkFile(carriage, 'stdout.txt'), 'utf8')).toBe('[the start was dropped: only the last 1 MiB is kept]\nprogress 99%\rprogress 100%')
})

test('a suite that could not start still records what there is, and stays unverified', async () => {
  const job = await suiteJob('')
  job.profile = { inline: profileWith('no-such-suite-runner-xyz features') }

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified' })
  expect(await readFile(checkFile(job, 'stdout.txt'), 'utf8')).toBe('')
})

test('runSuiteCheck hands back what the suite wrote and what it closed with', async () => {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-suite-output-'))
  await writeFile(join(repoPath, 'suite.js'), "console.log('out'); console.error('err'); process.exitCode = 3")

  const outcome = await runSuiteCheck({ name: 'cucumber', command: 'node suite.js' }, { cwd: repoPath })

  expect(outcome).toMatchObject({ outcome: 'failed', reason: 'suite cucumber exited 3', code: 3, stdout: 'out\n', stderr: 'err\n' })
})

// #275: a megabyte of suite output is evidence for people, and far more than a
// verifier turn can read inside its budget.
test('the verifier gets both ends of a long stream and the saved report remains available', async () => {
  const script = [
    "process.stdout.write('FIRST LINE OF THE RUN\\n')",
    "for (let i = 1; i <= 2000; i += 1) process.stdout.write('  step ' + i + ' passed ' + 'x'.repeat(80) + '\\n')",
    "process.stdout.write('4 scenarios (4 passed)\\n')",
    "console.error('one short warning')",
  ].join('\n')
  const job = await suiteJob(script)

  const { result } = await runJob(job, BOOT)

  expect(result.criteria[0]).toMatchObject({ outcome: 'proven' })
  // The whole output is still saved and still listed: it is what a person opens.
  expect(result.criteria[0]?.evidence).toEqual([
    'checks/criterion-1/0/suite.txt',
    'checks/criterion-1/0/stdout.txt',
    'checks/criterion-1/0/stderr.txt',
    'checks/criterion-1/0/stdout.head.txt',
    'checks/criterion-1/0/stdout.tail.txt',
  ])
  const whole = await readFile(checkFile(job, 'stdout.txt'), 'utf8')
  expect(whole).toContain('FIRST LINE OF THE RUN')
  const tail = await readFile(checkFile(job, 'stdout.tail.txt'), 'utf8')
  expect(SUITE_TAIL_BYTES).toBe(16 * 1024)
  expect(Buffer.byteLength(tail)).toBeLessThan(SUITE_TAIL_BYTES + 300)
  expect(tail).toMatch(/^\[the last 16 KiB of stdout\.txt, which is \d+ bytes: the end of a test run is where its result is\]\n/)
  expect(tail.endsWith('4 scenarios (4 passed)\n')).toBe(true)
  expect(tail).not.toContain('FIRST LINE OF THE RUN')
  // Whole lines only after the note.
  expect(tail.split('\n')[1]).toMatch(/^ {2}step \d+ passed x+$/)
  // A stream inside the bound has no stand-in.
  expect(existsSync(checkFile(job, 'stderr.tail.txt'))).toBe(false)

  const head = await readFile(checkFile(job, 'stdout.head.txt'), 'utf8')
  expect(Buffer.byteLength(head)).toBeLessThan(SUITE_TAIL_BYTES + 300)
  expect(head).toContain('FIRST LINE OF THE RUN')
  expect(head).not.toContain('4 scenarios')
  const opening = head.slice(0, head.lastIndexOf('['))
  const ending = tail.slice(tail.indexOf('\n') + 1)
  expect(whole.startsWith(opening)).toBe(true)
  expect(whole.endsWith(ending)).toBe(true)
  expect(head).toContain(`${Buffer.byteLength(whole) - Buffer.byteLength(opening + ending)} bytes omitted`)

  // Both excerpts reach the verifier, alongside the short stream.
  const verifier = new FakeAgentRunner([{ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: '{"findings":[]}' }])
  await judgeExecuted(result, { texts: { 'criterion-1': 'a member signs in' }, diff: '', verifier })
  const payload = JSON.parse(verifier.requests[0]!.prompt.slice(verifier.requests[0]!.prompt.indexOf('\n\n') + 2)) as { criteria: Array<{ evidence: string[] }> }
  expect(payload.criteria[0]?.evidence).toEqual(['checks/criterion-1/0/suite.txt', 'checks/criterion-1/0/stderr.txt', 'checks/criterion-1/0/stdout.head.txt', 'checks/criterion-1/0/stdout.tail.txt'])
})

test('the bounded end is cut from the swept stream, so it holds nothing the whole file does not', async () => {
  const script = [
    "for (let i = 1; i <= 2000; i += 1) process.stdout.write('  step ' + i + ' passed ' + 'x'.repeat(80) + '\\n')",
    "process.stdout.write('signed in as fixture-member-7781 with API_TOKEN=hunter2-live-value\\n')",
  ].join('\n')
  const job = await suiteJob(script, { values: ['fixture-member-7781'] })

  await runJob(job, BOOT)

  const tail = await readFile(checkFile(job, 'stdout.tail.txt'), 'utf8')
  expect(tail).not.toContain('fixture-member-7781')
  expect(tail).not.toContain('hunter2-live-value')
  expect(tail).toContain('signed in as [redacted] with API_TOKEN=[redacted]')
})

test('a report just over the bound keeps every observation once across the two excerpts', async () => {
  const job = await suiteJob("process.stderr.write('first private-fixture\\r\\n' + 'one step passed\\r\\n'.repeat(1100) + 'summary')", { values: ['private-fixture'] })
  await runJob(job, BOOT)
  const whole = await readFile(checkFile(job, 'stderr.txt'), 'utf8')
  const head = await readFile(checkFile(job, 'stderr.head.txt'), 'utf8')
  const tail = await readFile(checkFile(job, 'stderr.tail.txt'), 'utf8')
  expect(head).toContain('first [redacted]')
  expect(head).not.toContain('private-fixture')
  expect(head).not.toContain('bytes omitted')
  expect(head.slice(0, head.lastIndexOf('[')) + tail.slice(tail.indexOf('\n') + 1)).toBe(whole)
})

test('one long line keeps UTF-8 at both ends and marks the partial line', async () => {
  const job = await suiteJob("process.stdout.write('start:' + '🍐'.repeat(10000) + ':end')")
  await runJob(job, BOOT)
  const head = await readFile(checkFile(job, 'stdout.head.txt'), 'utf8')
  const tail = await readFile(checkFile(job, 'stdout.tail.txt'), 'utf8')
  expect(head).toMatch(/^start:🍐/)
  expect(tail).toMatch(/🍐:end$/u)
  for (const excerpt of [head, tail]) {
    expect(excerpt).toContain('partial line')
    expect(excerpt).not.toContain('�')
    expect(Buffer.byteLength(excerpt)).toBeLessThan(SUITE_TAIL_BYTES + 300)
  }
})

test('a stream of exactly 16 KiB goes to the verifier whole', async () => {
  const job = await suiteJob("process.stdout.write('x'.repeat(16384))")
  const { result } = await runJob(job, BOOT)
  expect(result.criteria[0]?.evidence?.filter((name) => name.includes('/stdout'))).toEqual(['checks/criterion-1/0/stdout.txt'])
})

test('a long observation between short lines is not dropped when it fits the combined budget', async () => {
  const job = await suiteJob("process.stdout.write('begin\\n' + 'a'.repeat(27000) + ' final observation\\nend\\n')")
  await runJob(job, BOOT)
  const head = await readFile(checkFile(job, 'stdout.head.txt'), 'utf8')
  const tail = await readFile(checkFile(job, 'stdout.tail.txt'), 'utf8')
  expect(head).not.toContain('bytes omitted')
  expect(tail).toContain('final observation')
  expect((head.match(/a{100,}/)?.[0].length ?? 0) + (tail.match(/a{100,}/)?.[0].length ?? 0)).toBe(27000)
})

test('a middle excerpt keeps a complete observation that falls between the opening and summary', async () => {
  const script = [
    "process.stdout.write('start\\n' + 'a'.repeat(99).concat('\\n').repeat(170))",
    "process.stdout.write('saved private-fixture for the owner\\n')",
    "process.stdout.write('b'.repeat(99).concat('\\n').repeat(170) + 'summary\\n')",
  ].join('\n')
  const job = await suiteJob(script, { values: ['private-fixture'] })
  const { result } = await runJob(job, BOOT)
  const reports = result.criteria[0]!.evidence.filter((path) => path.includes('/stdout.'))
  expect(reports.map((path) => path.split('/').pop())).toEqual(['stdout.txt', 'stdout.head.txt', 'stdout.middle.txt', 'stdout.tail.txt'])
  const read = (file: string) => readFile(checkFile(job, file), 'utf8')
  const head = await read('stdout.head.txt')
  const middle = await read('stdout.middle.txt')
  const tail = await read('stdout.tail.txt')
  expect(head).not.toContain('bytes omitted')
  expect(middle).toContain('saved [redacted] for the owner')
  expect(Buffer.byteLength(middle)).toBeLessThanOrEqual(SUITE_TAIL_BYTES)
  expect(head.slice(0, head.lastIndexOf('[')) + middle + tail.slice(tail.indexOf('\n') + 1)).toBe(await read('stdout.txt'))
})
