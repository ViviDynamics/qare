import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, onTestFinished, test } from 'vitest'
import { evidenceOf, loadProfile, loadResult, prepareVerifierInputs, redactEvidenceDir, runJob, type Job } from '../src/index.js'
import { redactText } from '../src/redact.js'

const exec = promisify(execFile)
const checkout = fileURLToPath(new URL('../../../', import.meta.url))
const script = fileURLToPath(new URL('../../../.qa/checks/mail-evidence.mjs', import.meta.url))

// The self-run must exercise the changed source, not the image's base build
// or a grep over the implementation. A missing assertion or a loader that
// cannot execute the source makes one of these checks fail.
test.each(['quoted-auth', 'missing-code'])('the raw-checkout mail self-check executes %s and reports observed evidence', async (check) => {
  const { stdout } = await exec(process.execPath, [script, check], { cwd: checkout })
  const observed = JSON.parse(redactText(stdout))
  expect(observed.check).toBe(check)
  if (check === 'quoted-auth') {
    expect(observed.reason).toBe('policy = reject; spf = pass')
    expect(observed.selector).toBe('key = one')
  } else {
    expect(observed.nestedRun).toMatchObject({
      job: 'mail-self-check', resultFile: 'result.json',
      check: { kind: 'mail', name: 'welcome', requestedCode: true },
      criterion: 'mail', outcome: 'unverified', evidence: ['checks/mail/0/message.json'],
    })
    expect(observed.nestedRun.reason).toContain('carries no one-time code')
    expect(observed.nestedRun.check.name).toBe(observed.proof.check)
    expect(observed.readBack.path).toBe(observed.nestedRun.evidence[0])
    expect(observed.readBack.path).toBe('checks/mail/0/message.json')
    expect(observed.readBack.bytes).toBeGreaterThan(0)
    expect(stdout).not.toContain('.qa/checks/scratch')
    expect(observed.message.evaluatedResults).toEqual([{ method: 'dkim', result: 'pass', domain: 'example.test', aligned: true }])
    expect(observed.message.placement).toBe('inbox')
    expect(observed.message.receiver).toBe('mx.receiver.example')
    expect(observed.proof.delivery).toContain('dkim=pass')
  }
})

test('the mail suite links message.json after cleanup with inbox placement, DKIM pass and the missing code still unverified', async ({ task }) => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'qare-mail-suite-'))
  onTestFinished(() => rm(evidenceDir, { recursive: true, force: true }))
  // Keep the actual suites, without provisioning the unrelated command cells.
  const { suites, target, stubs, visual } = await loadProfile(join(checkout, '.qa'))
  const job: Job = {
    id: 'outer', repoPath: checkout, baseRef: 'main', headRef: 'HEAD', profile: { inline: { suites, target, stubs, visual } }, evidenceDir, post: 'none',
    criteria: [{ id: 'delivery', text: 'mail retains delivery evidence', checks: [{ kind: 'flow', suite: 'mail-missing-code' }] }],
  }
  await runJob(job, { probe: async () => ({ ok: true }) })
  // The judge gets the uploaded result, after cleanup and the redaction sweep.
  const uploaded = await redactEvidenceDir(evidenceDir)
  const result = loadResult(await readFile(join(evidenceDir, 'result.json'), 'utf8'))
  const criterion = result.criteria[0]!
  expect(criterion.outcome, criterion.reason).toBe('proven')
  const { claims } = prepareVerifierInputs({
    criteria: [{ criterionId: criterion.id, outcome: criterion.outcome, regression: false }],
    texts: { delivery: job.criteria[0]!.text }, evidence: { delivery: evidenceOf(criterion) }, diff: '',
  })
  const message = claims[0]?.evidence.find((file) => file.endsWith('/message.json'))
  if (message === undefined) throw new Error('missing message link')
  expect(message).toBe('checks/delivery/0/message.json')
  expect(uploaded.files).toContain(message)
  const stdout = await readFile(join(evidenceDir, 'checks/delivery/0/stdout.txt'), 'utf8')
  expect(stdout).toBe('Saved as message.json\n')
  const bytes = await readFile(join(evidenceDir, message))
  const saved = JSON.parse(bytes.toString())
  expect(saved).toMatchObject({
    placement: 'inbox',
    authentication: { authserv: 'mx.receiver.example', results: [{ method: 'dkim', result: 'pass', aligned: true }] },
  })
  const diagnostics = await readFile(join(evidenceDir, 'checks/delivery/0/stderr.txt'), 'utf8')
  const observed = JSON.parse(diagnostics.split('\n').find((line) => line.startsWith('{'))!)
  expect(observed.attachment).toBe('message.json')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  expect(observed.sha256).toBe(sha256)
  expect(observed.readBack).toEqual({ path: 'checks/mail/0/message.json', bytes: bytes.length })
  expect(observed.nestedRun).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('carries no one-time code') })

  // Keep the checkout runner's observations in the selected Vitest result.
  // A separate flow may use an older runner that only saves the streams.
  const { outcome, reason } = observed.nestedRun
  Object.assign(task.meta, {
    checkoutSuite: {
      verifierLink: message, stdout: stdout.trim(), sha256, readBack: observed.readBack,
      placement: saved.placement, results: saved.authentication.results, nestedRun: { outcome, reason },
    },
  })
})

test('the mail self-check refuses an unknown check rather than passing without assertions', async () => {
  await expect(exec(process.execPath, [script, 'unknown'], { cwd: checkout })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('unknown mail self-check') })
})

// The http check self-checks (#378) run the checkout's source the same way,
// and each prints what it observed under its own name.
const httpScript = fileURLToPath(new URL('../../../.qa/checks/http-check.mjs', import.meta.url))
test.each(['plan', 'record', 'judge', 'planner'])('the raw-checkout http self-check executes %s and reports what it observed', async (check) => {
  const { stdout } = await exec(process.execPath, [httpScript, check], { cwd: checkout })
  expect(stdout.replace(/\s+/g, '')).toContain(`"check":"${check}"`)
  if (check === 'judge') expect(stdout).toContain('the response status was 422, expected 201')
  if (check === 'record') expect(stdout).toContain('"set-cookie": "[redacted]"')
})
