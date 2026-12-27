import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import './source.mjs'

// Its compose is a stand-in, so the stack is booted uncontained: containment
// is exercised by stack-egress.mjs (#382), and the run's image is not named here.
delete process.env.QARE_IMAGE_REF
// The ref and digest are a pair (environment.ts), so both go: main runs set both.
delete process.env.QARE_IMAGE_DIGEST
delete process.env.QARE_IMAGE_TAG

const check = process.argv[2]
const attachMessage = check === 'missing-code' && process.argv[3] === '--message-json'
if (process.argv.length > (attachMessage ? 4 : 3)) throw new Error('unexpected mail self-check option')
if (check === 'quoted-auth') {
  const { parseAuthenticationResults } = await import('../../packages/core/src/mail-auth.ts')
  const parsed = parseAuthenticationResults('mx.receiver.example; dkim = fail reason = "policy = reject; spf = pass" header.s = "key = one" header.d = sender.example')
  assert.equal(parsed.results.length, 1)
  const observed = parsed.results[0]
  assert.equal(observed.reason, 'policy = reject; spf = pass')
  assert.equal(observed.selector, 'key = one')
  assert.equal(observed.result, 'fail')
  console.log(JSON.stringify({ check, ...observed }))
} else if (check === 'missing-code') {
  const { runJob } = await import('../../packages/core/src/run.ts')
  const scratch = fileURLToPath(new URL('./scratch/', import.meta.url))
  await mkdir(scratch, { recursive: true })
  const repo = await mkdtemp(join(scratch, 'mail-'))
  try {
    const url = ['http:', '//mailbox.example.test'].join('')
    const profile = {
      app: {
        boot: { compose: 'compose.qa.yaml', service: 'app' },
        health: { http: ['http:', '//localhost:3000/up'].join(''), timeout: '120s' },
        seed: { command: 'true' },
        login: { fixture: 'fixtures/users.yml', role: 'admin' },
      },
      stubs: [], visual: { widths: [], themes: [] }, suites: [],
      mail: { source: { kind: 'inbox', url, authserv: 'mx.receiver.example' } },
    }
    const job = {
      id: 'mail-self-check', repoPath: repo, baseRef: 'main', headRef: 'HEAD',
      profile: { inline: profile }, evidenceDir: join(repo, 'evidence'), post: 'none',
      criteria: [{
        id: 'mail', text: 'a missing code retains delivery evidence',
        checks: [{ kind: 'mail', name: 'welcome', address: 'qa@localhost', code: {}, authentication: { require: ['dkim'] }, placement: 'inbox' }],
      }],
    }
    const { result } = await runJob(job, {
      runCompose: async () => ({ code: 0, stdout: '', stderr: '' }),
      probe: async () => ({ ok: true }),
      readMail: async () => [{
        from: 'App <no-reply@example.test>', subject: 'Welcome', body: 'A message with no code.',
        received_at: new Date(Date.now() + 5).toISOString(),
        headers: { 'authentication-results': ['mx.receiver.example; dkim=pass header.d=example.test'] },
        placement: 'inbox',
      }],
    })
    // Follow the result of this one synthetic job. A file left on disk
    // without a link from its mail criterion cannot establish ownership.
    const resultFile = 'result.json'
    const saved = JSON.parse(await readFile(join(job.evidenceDir, resultFile), 'utf8'))
    assert.equal(saved.job.id, job.id)
    assert.equal(saved.criteria.length, 1)
    const criterion = saved.criteria[0]
    assert.deepEqual(criterion, result.criteria[0])
    assert.equal(criterion.id, job.criteria[0].id)
    assert.equal(criterion.outcome, 'unverified')
    assert.match(criterion.reason, /carries no one-time code/)
    const mailCheck = job.criteria[0].checks[0]
    assert.deepEqual(criterion.evidence, [`checks/${criterion.id}/0/message.json`])
    const [messagePath] = criterion.evidence
    const bytes = await readFile(join(job.evidenceDir, messagePath))
    const message = JSON.parse(bytes.toString('utf8'))
    assert.deepEqual(message.authentication.results, [{ method: 'dkim', result: 'pass', domain: 'example.test', aligned: true }])
    assert.equal(message.placement, 'inbox')
    const proof = criterion.mail[0]
    assert.equal(proof.check, mailCheck.name)
    assert.equal(proof.address, message.address)
    assert.equal(proof.subject, message.subject)
    assert.match(proof.delivery, /dkim=pass/)
    const observed = {
      check,
      nestedRun: {
        job: saved.job.id, resultFile,
        check: { kind: mailCheck.kind, name: mailCheck.name, requestedCode: mailCheck.code !== undefined },
        criterion: criterion.id, outcome: criterion.outcome, reason: criterion.reason, evidence: criterion.evidence,
      },
      readBack: { path: messagePath, bytes: bytes.length },
      proof,
    }
    if (attachMessage) {
      // Hand the runner the bytes read from this job's link before cleanup.
      console.error(JSON.stringify({ ...observed, attachment: 'message.json', sha256: createHash('sha256').update(bytes).digest('hex') }))
      process.stdout.write(bytes)
    } else {
      // Plain stream redaction treats keys starting with "auth" as credentials.
      const { authentication, ...record } = message
      console.log(JSON.stringify({ ...observed, message: { ...record, receiver: authentication.authserv, evaluatedResults: authentication.results } }))
    }
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
} else {
  throw new Error(`unknown mail self-check: ${check}`)
}
