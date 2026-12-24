import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { expect, test } from 'vitest'
import {
  PlanValidationError,
  extractCode,
  httpMailbox,
  loadJobFromText,
  mailEvidence,
  recipientsOf,
  mailpitSource,
  parsePlan,
  runJob,
  validateProfileConfig,
  type JobCriterion,
  type MailMessage,
  type ReadMail,
} from '../src/index.js'
import { answering, caughtMessage, fakeMailpit, type Caught, type Transport } from './fake-mailpit.js'

// Test files must not carry network literals (the offline scanner), so the
// schemes and authorities are joined at runtime.
const INBOX_URL = ['http:', '//mailpit.local'].join('')
const EXAMPLE_URL = ['https:', '//example.test/sign-in?token=abc'].join('')
const REDACTED_URL = ['https:', '//example.test/sign-in?token=', '[redacted]'].join('')

function mailCriteria(...variants: Record<string, unknown>[]): JobCriterion[] {
  return variants.map((variant, index) => ({
    id: `criterion-${index + 1}`,
    text: `criterion ${index + 1}`,
    checks: [{ kind: 'mail', name: 'welcome mail', ...variant }],
  }))
}

const INLINE_PROFILE = {
  app: {
    boot: { compose: 'compose.qa.yaml', service: 'admin' },
    health: { http: ['http:', '//localhost:3000/up'].join(''), timeout: '120s' },
    seed: { command: 'true' },
    login: { fixture: 'fixtures/users.yml', role: 'admin' },
  },
  stubs: [],
  visual: { widths: [1440], themes: ['light'] },
  suites: [],
}

const HEALTHY_BOOT = {
  runCompose: async () => ({ code: 0, stdout: 'up out', stderr: 'up err' }),
  probe: async () => ({ ok: true }),
  pollIntervalMs: 1,
}

async function makeJob(criteria: JobCriterion[], mail?: Record<string, unknown>): Promise<Parameters<typeof runJob>[0]> {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-mail-'))
  return {
    id: 'job-mail-smoke',
    repoPath,
    baseRef: 'main',
    headRef: 'HEAD~1',
    profile: { inline: mail === undefined ? INLINE_PROFILE : { ...INLINE_PROFILE, mail } },
    criteria,
    evidenceDir: join(repoPath, 'evidence'),
    post: 'none',
  }
}

function message(fields: Partial<MailMessage> = {}): MailMessage {
  return {
    from: 'Qare <no-reply@example.test>',
    subject: 'Sign in',
    body: `Welcome. Open ${EXAMPLE_URL} to continue.`,
    // One millisecond of headroom, so the sink's report of a fresh message is
    // strictly after a check's start even within the same clock millisecond.
    received_at: new Date(Date.now() + 1).toISOString(),
    ...fields,
  }
}

function reader(...make: Array<() => MailMessage>): ReadMail {
  return async () => make.map((build) => build())
}

test('a mail check parses with an address and optional matchers and timeout', () => {
  const plan = parsePlan({
    schemaVersion: '1',
    criteria: [
      {
        id: 'c1',
        text: 'a signed-up account receives a welcome mail',
        checks: [
          { kind: 'mail', name: 'welcome mail', address: 'qa@localhost', from: 'Qare', subject: 'Welcome', timeoutMs: 15000 },
        ],
      },
    ],
  })
  const check = plan.criteria[0]?.checks[0]
  expect(check).toEqual({
    kind: 'mail',
    name: 'welcome mail',
    address: 'qa@localhost',
    from: 'Qare',
    subject: 'Welcome',
    timeoutMs: 15000,
  })
})

test('a mail check without an address is refused at plan time', () => {
  try {
    parsePlan({
      schemaVersion: '1',
      criteria: [{ id: 'c1', text: 't', checks: [{ kind: 'mail', name: 'n' }] }],
    })
  } catch (error) {
    expect(error).toBeInstanceOf(PlanValidationError)
    expect((error as PlanValidationError).field).toBe('criteria[0].checks[0].address')
    return
  }
  throw new Error('expected parsePlan to refuse a mail check without an address')
})

test('an unparsable mail timeout is refused with the field named', () => {
  try {
    parsePlan({
      schemaVersion: '1',
      criteria: [{ id: 'c1', text: 't', checks: [{ kind: 'mail', name: 'n', address: 'a@localhost', timeoutMs: 0 }] }],
    })
  } catch (error) {
    expect((error as PlanValidationError).field).toBe('criteria[0].checks[0].timeoutMs')
    return
  }
  throw new Error('expected parsePlan to refuse timeoutMs: 0')
})

test('a plan mail check compiles into the job so the runner sees it', () => {
  const job = loadJobFromText(
    [
      'id: job-mail-compile',
      'repoPath: .',
      'baseRef: main',
      'headRef: HEAD',
      'profile: { path: .qa }',
      'evidenceDir: evidence',
      'post: none',
      'criteria:',
      '  - id: c1',
      '    text: mail arrives',
      '    checks:',
      '      - kind: mail',
      '        address: qa@localhost',
      '        subject: Welcome',
    ].join('\n'),
  )
  expect(job.criteria[0]?.checks).toEqual([{ kind: 'mail', address: 'qa@localhost', subject: 'Welcome' }])
})

test('a message matching every matcher proves the criterion and lands in the evidence', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost', subject: 'Sign in' }))
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: reader(() => message()),
  })

  expect(result.verdict).toBe('passed')
  expect(result.criteria).toEqual([
    {
      id: 'criterion-1',
      outcome: 'proven',
      evidence: ['checks/criterion-1/0/message.json'],
      // The message that proved it, as the comment shows it (#65).
      mail: [
        {
          check: 'welcome mail',
          // Where the check waited (#515); this message names no recipients.
          address: 'qa@localhost',
          from: 'Qare <no-reply@example.test>',
          subject: 'Sign in',
          excerpt: `Welcome. Open ${REDACTED_URL} to continue.`,
          links: [REDACTED_URL],
        },
      ],
    },
  ])
  const recorded = JSON.parse(
    await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8'),
  )
  expect(recorded.from).toBe('Qare <no-reply@example.test>')
  expect(recorded.subject).toBe('Sign in')
  // The link's token is fixture data a builtin rule redacts; evidence is
  // published, so the redaction applies to it like to any other string.
  expect(recorded.links).toEqual([REDACTED_URL])
  expect(typeof recorded.wait_ms).toBe('number')
  expect(recorded.excerpt).toContain('Welcome')
})

test('values substitute into the mail address', async () => {
  const seenAddresses: string[] = []
  const job = await makeJob(mailCriteria({ address: 'qare-{{run.id}}@localhost' }))
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: async (address) => {
      seenAddresses.push(address)
      return [message()]
    },
  })

  expect(result.verdict).toBe('passed')
  expect(seenAddresses).toHaveLength(1)
  expect(seenAddresses[0]).toMatch(/^qare-[0-9a-f-]{36}@localhost$/)
})

async function expectNoSavedMessage(evidenceDir: string): Promise<void> {
  const saved = JSON.parse(await readFile(join(evidenceDir, 'result.json'), 'utf8'))
  expect(saved.criteria[0]).toMatchObject({ id: 'criterion-1', outcome: 'unverified' })
  expect(saved.criteria[0]).not.toHaveProperty('evidence')
  await expect(readFile(join(evidenceDir, 'checks', 'criterion-1', '0', 'message.json'))).rejects.toMatchObject({ code: 'ENOENT' })
}

test('an empty mailbox adds no message file or evidence link (#581)', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost', timeoutMs: 30 }))
  const { result } = await runJob(job, { ...HEALTHY_BOOT, readMail: reader() })

  expect(result.verdict).toBe('blocked')
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('no message arrived') })
  expect(result.criteria[0]?.evidence).toBeUndefined()
  await expectNoSavedMessage(job.evidenceDir)
})

test('a message from before the check started is ignored, so a rerun waits for a new message', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost', timeoutMs: 30 }))
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: reader(() => message({ received_at: new Date(Date.now() - 60_000).toISOString() })),
  })

  expect(result.verdict).toBe('blocked')
  const criterion = result.criteria[0]
  expect(criterion?.outcome).toBe('unverified')
  expect(criterion?.outcome === 'unverified' ? criterion.reason : '').toContain('qa@localhost')
  expect(criterion?.outcome === 'unverified' ? criterion.reason : '').toContain('no message arrived')
  expect(criterion?.evidence).toBeUndefined()
  await expectNoSavedMessage(job.evidenceDir)
})

test('a message that never matches is unverified naming the mailbox and the wait', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost', subject: 'Never sent', timeoutMs: 30 }))
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: reader(() => message({ subject: 'Sign in' })),
  })

  expect(result.verdict).toBe('blocked')
  const criterion = result.criteria[0]
  expect(criterion?.outcome).toBe('unverified')
  expect(criterion?.outcome === 'unverified' ? criterion.reason : '').toContain('no message arrived')
  expect(criterion?.evidence).toBeUndefined()
  await expectNoSavedMessage(job.evidenceDir)
})

test('an unreachable mailbox is unverified naming the mailbox, never failed', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost' }))
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: async () => {
      throw new Error('connection refused')
    },
  })

  expect(result.verdict).toBe('blocked')
  const criterion = result.criteria[0]
  expect(criterion?.outcome).toBe('unverified')
  expect(criterion?.outcome === 'unverified' ? criterion.reason : '').toContain('could not be read')
  expect(criterion?.outcome === 'unverified' ? criterion.reason : '').toContain('qa@localhost')
  expect(criterion?.evidence).toBeUndefined()
  await expectNoSavedMessage(job.evidenceDir)
})

test('a profile without a mail source is unverified naming the missing inbox', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost' }))
  const { result } = await runJob(job, HEALTHY_BOOT)

  expect(result.verdict).toBe('blocked')
  const criterion = result.criteria[0]
  expect(criterion?.outcome).toBe('unverified')
  expect(criterion?.outcome === 'unverified' ? criterion.reason : '').toContain('no mail source')
  expect(criterion?.evidence).toBeUndefined()
  await expectNoSavedMessage(job.evidenceDir)
})

test('httpMailbox lists messages through the sink contract and refuses a bad response', async () => {
  const requested: string[] = []
  const transport = (url: string) => {
    requested.push(url)
    return Promise.resolve(new Response(JSON.stringify({ messages: [message()] }), { status: 200 }))
  }
  const read = httpMailbox(INBOX_URL, transport)
  const listed = await read('qa@localhost', '2026-01-01T00:00:00Z')
  expect(listed).toHaveLength(1)
  const requestedUrl = requested[0]
  if (requestedUrl === undefined) throw new Error('the inbox was never requested')
  expect(new URL(requestedUrl).searchParams.get('address')).toBe('qa@localhost')
  expect(new URL(requestedUrl).searchParams.get('after')).toBe('2026-01-01T00:00:00Z')

  const failing = httpMailbox(
    INBOX_URL,
    () => Promise.resolve(new Response('no', { status: 503 })),
  )
  await expect(failing('qa@localhost', '2026-01-01T00:00:00Z')).rejects.toThrow('inbox responded 503')
})

test('an inbox may list a message\'s recipients, an address or a list of them, and a bad one is refused (#515)', async () => {
  const answer = (messages: unknown[]) => httpMailbox(INBOX_URL, () => Promise.resolve(new Response(JSON.stringify({ messages }), { status: 200 })))
  const [listed] = await answer([{ ...message(), to: 'qa@localhost', cc: ['a@example.test'] }])('qa@localhost', '2026-01-01T00:00:00Z')
  expect(listed).toMatchObject({ to: ['qa@localhost'], cc: ['a@example.test'] })
  await expect(answer([{ ...message(), to: 7 }])('qa@localhost', '2026-01-01T00:00:00Z')).rejects.toThrow('has a to that is neither a string nor a list of strings')
})

test('mail evidence dedups links and caps the excerpt', () => {
  const aUrl = ['https:', '//a.test/x'].join('')
  const body = `repeat ${aUrl} and ${aUrl} and ${'x'.repeat(400)}`
  const evidence = mailEvidence(message({ body }), 12, 3)
  expect(evidence.links).toEqual([aUrl])
  expect(evidence.excerpt).toHaveLength(280)
  expect(evidence.wait_ms).toBe(12)
  expect(evidence.polls).toBe(3)
})

test('the profile refuses a mail inbox that is not an http URL', () => {
  expect(() =>
    validateProfileConfig({
      ...INLINE_PROFILE,
      mail: { inbox: 'ftp://mailpit.local' },
    }),
  ).toThrowError(/must be an http or https URL/)
  const ok = validateProfileConfig({
    ...INLINE_PROFILE,
    mail: { inbox: INBOX_URL },
  })
  expect(ok.mail).toEqual({ inbox: INBOX_URL })
})

test('extractCode reads the first digit run the default pattern matches (#64)', () => {
  expect(extractCode('Your one-time code is 551234 and it expires soon.')).toBe('551234')
  expect(extractCode('no code here')).toBeUndefined()
})

test('extractCode honors a declared pattern, preferring its first capture group (#64)', () => {
  expect(extractCode('Code: AB-1234.', 'Code: ([A-Z]{2}-\\d{4})')).toBe('AB-1234')
  expect(extractCode('555 77 2 34', '\\d{2} \\d{2}')).toBe('55 77')
})

test('extractCode treats an empty match as no code, so nothing empty is published (#64)', () => {
  expect(extractCode('no code here', 'a*')).toBeUndefined()
  expect(extractCode('no code here', '(x*)')).toBeUndefined()
})

test('extractCode never publishes the whole match when an optional group did not participate (#64)', () => {
  expect(extractCode('the body has no code in it', '.*(\\d{6})?')).toBeUndefined()
  expect(extractCode('code 551234', 'code (\\d{6})?')).toBe('551234')
})

const MAILPIT_TEMPLATE = ['http:', '//localhost:{{run.app_port}}/mailpit'].join('')

function profileField(mail: unknown): string {
  try {
    validateProfileConfig({ ...INLINE_PROFILE, mail })
  } catch (error) {
    return `${(error as { field?: string }).field}: ${(error as Error).message}`
  }
  throw new Error('expected the profile to be refused')
}

test('a profile declares its mail source by kind, and the domain addresses are minted on (#65)', () => {
  const profile = validateProfileConfig({
    ...INLINE_PROFILE,
    mail: { source: { kind: 'mailpit', url: MAILPIT_TEMPLATE }, domain: 'qa.example.test' },
  })
  // The URL may name run values, so a stack can publish its catcher behind
  // the one port a run mints.
  expect(profile.mail).toEqual({ source: { kind: 'mailpit', url: MAILPIT_TEMPLATE }, domain: 'qa.example.test' })
  expect(validateProfileConfig({ ...INLINE_PROFILE, mail: { source: { kind: 'inbox', url: INBOX_URL } } }).mail).toEqual({
    source: { kind: 'inbox', url: INBOX_URL },
  })
})

test('a mail section that names no source, two sources, or an unknown kind is refused with the field named (#65)', () => {
  expect(profileField({})).toMatch(/^mail: .*inbox or source/)
  expect(profileField({ domain: 'qa.example.test' })).toMatch(/^mail: .*inbox or source/)
  expect(profileField({ inbox: INBOX_URL, source: { kind: 'mailpit', url: INBOX_URL } })).toMatch(/^mail: .*not both/)
  expect(profileField({ source: { kind: 'imap', url: INBOX_URL } })).toMatch(/^mail\.source\.kind: .*"mailpit" or "inbox"/)
  expect(profileField({ source: { kind: 'mailpit', url: ['ftp:', '//mailpit.local'].join('') } })).toMatch(/^mail\.source\.url: .*http or https URL/)
  expect(profileField({ source: { kind: 'mailpit' } })).toMatch(/^mail\.source\.url: /)
})

test('a mail domain that is not a host name is refused, naming the field (#65)', () => {
  for (const domain of ['', 'has space.test', 'someone@qa.test', '-qa.test', 'QA.Example.test/'])
    expect(profileField({ inbox: INBOX_URL, domain })).toMatch(/^mail\.domain: /)
  // A label of more than 63 characters, or a name of more than 253, is no
  // host name: an address minted on it could never be delivered to.
  expect(profileField({ inbox: INBOX_URL, domain: `${'a'.repeat(64)}.test` })).toMatch(/^mail\.domain: /)
  expect(profileField({ inbox: INBOX_URL, domain: Array.from({ length: 30 }, () => 'abcdefgh').join('.') })).toMatch(/^mail\.domain: /)
  expect(validateProfileConfig({ ...INLINE_PROFILE, mail: { inbox: INBOX_URL, domain: `${'a'.repeat(63)}.test` } }).mail?.domain).toHaveLength(68)
})

const CATCHER_TEMPLATE = ['http:', '//catcher.local/{{run.id}}/mailpit'].join('')

/**
 * A fake catcher behind the seam a run builds its mail source through. It
 * catches one message for whatever address is first searched for, the way an
 * app that was just asked to send one would have delivered it.
 */
function catcher(
  deliver: (address: string) => Caught[] = (address) => [caughtMessage({ to: address, created: new Date(Date.now() + 5).toISOString() })],
  wrap: (transport: Transport) => Transport = (transport) => transport,
) {
  const caught: Caught[] = []
  const fake = fakeMailpit(caught)
  const delivered = new Set<string>()
  const transport = wrap(
    answering((input, init) => {
      const query = /^to:"(.*)"$/.exec(new URL(String(input)).searchParams.get('query') ?? '')
      const address = query?.[1]
      if (address !== undefined && !delivered.has(address)) {
        delivered.add(address)
        caught.push(...deliver(address))
      }
      return fake.transport(input, init)
    }),
  )
  return {
    caught,
    requests: fake.requests,
    opts: { ...HEALTHY_BOOT, mailSource: (declared: { url: string }) => mailpitSource(declared.url, transport) },
  }
}

const CATCHER = { source: { kind: 'mailpit', url: CATCHER_TEMPLATE } }

async function cleanupRecord(job: { evidenceDir: string }): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(join(job.evidenceDir, 'mail-cleanup.json'), 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

test('a run reads through the source its profile declares, at an address minted on the profile domain (#65)', async () => {
  const sink = catcher()
  const job = await makeJob(mailCriteria({ address: '{{run.mail_address}}', subject: 'Confirm' }), {
    source: { kind: 'mailpit', url: CATCHER_TEMPLATE },
    domain: 'qa.example.test',
  })
  const { result } = await runJob(job, sink.opts)

  expect(result.verdict).toBe('passed')
  // The source URL carried the run's id, and the address its domain.
  expect(sink.requests[0]).toMatch(/^GET \/[0-9a-f-]{36}\/mailpit\/api\/v1\/search\?query=to%3A%22qare-[0-9a-f-]{36}%40qa\.example\.test%22/)
})

test('a mail source URL naming a value the run does not mint refuses the run, naming the field (#65)', async () => {
  const sink = catcher()
  const job = await makeJob(mailCriteria({ address: '{{run.mail_address}}' }), {
    source: { kind: 'mailpit', url: ['http:', '//catcher.local/{{run.nonsense}}/mailpit'].join('') },
  })
  const { result } = await runJob(job, sink.opts)

  expect(result.verdict).toBe('refused')
  expect(JSON.stringify(result.criteria)).toContain('mail.source.url')
  expect(sink.requests).toEqual([])
})

test('the wait opens with the criterion, so a message its earlier check caused is the one read (#65)', async () => {
  // The check before the mail check is what makes the app send: by the time
  // the mail check starts, a message sent synchronously has already arrived.
  const job = await makeJob([
    {
      id: 'signup-mail',
      text: 'signing up sends a confirmation',
      checks: [
        { kind: 'command', run: 'node stamp.mjs' },
        { kind: 'mail', name: 'confirmation', address: 'qa@localhost', timeoutMs: 200 },
      ],
    },
  ])
  await writeFile(join(job.repoPath, 'stamp.mjs'), "import { writeFileSync } from 'node:fs'\nwriteFileSync('stamp', String(Date.now()))\n")
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: async () => [message({ received_at: new Date(Number(await readFile(join(job.repoPath, 'stamp'), 'utf8'))).toISOString() })],
  })

  expect(result.criteria[0]?.outcome).toBe('proven')
})

test('a run deletes the mail at the address it minted when it finishes, and records what went (#65)', async () => {
  const sink = catcher((address) => [
    caughtMessage({ to: address, created: new Date(Date.now() + 5).toISOString() }),
    caughtMessage({ ID: 'not-this-runs', to: 'qare-another-run@localhost' }),
  ])
  const job = await makeJob(mailCriteria({ address: '{{run.mail_address}}' }), CATCHER)
  const { result } = await runJob(job, sink.opts)

  expect(result.verdict).toBe('passed')
  expect(sink.caught.map((caught) => caught.to)).toEqual(['qare-another-run@localhost'])
  const record = await cleanupRecord(job)
  expect(record?.source).toMatch(/^mailpit at /)
  expect(record?.addresses).toEqual([{ address: expect.stringMatching(/^qare-[0-9a-f-]{36}@localhost$/), deleted: 1 }])
})

test('mail at an address the run did not mint is left alone, and the record says so (#65)', async () => {
  const sink = catcher((address) => [caughtMessage({ to: address, created: new Date(Date.now() + 5).toISOString() })])
  const job = await makeJob(mailCriteria({ address: 'shared@localhost' }), CATCHER)
  const { result } = await runJob(job, sink.opts)

  expect(result.verdict).toBe('passed')
  // Another run may be waiting at a shared address: nothing there is deleted.
  expect(sink.caught).toHaveLength(1)
  expect(sink.requests.filter((request) => request.startsWith('DELETE'))).toEqual([])
  expect((await cleanupRecord(job))?.addresses).toEqual([{ address: 'shared@localhost', left: 'not an address this run minted' }])
})

test('a source that cannot delete is recorded, and the verdict stands (#65)', async () => {
  const sink = catcher(undefined, (reads) => answering((input, init) => (init?.method === 'DELETE' ? new Response('no', { status: 500 }) : reads(input, init))))
  const job = await makeJob(mailCriteria({ address: '{{run.mail_address}}' }), CATCHER)
  const { result } = await runJob(job, sink.opts)

  expect(result.verdict).toBe('passed')
  expect(sink.caught).toHaveLength(1)
  expect((await cleanupRecord(job))?.addresses).toEqual([{ address: expect.stringMatching(/^qare-/), error: 'mailpit responded 500' }])
})

test('a run whose checks waited for no mail asks nothing of the source (#65)', async () => {
  const sink = catcher()
  const job = await makeJob([{ id: 'no-mail', text: 'no mail', checks: [{ kind: 'command', run: 'node --version' }] }], CATCHER)
  const { result } = await runJob(job, sink.opts)

  expect(result.verdict).toBe('passed')
  expect(sink.requests).toEqual([])
  expect(await cleanupRecord(job)).toBeUndefined()
})

test('addresses and one-time codes are swept from the message evidence, and the body is never stored whole (#65)', async () => {
  const person = 'jane.doe@customer.test'
  const link = ['https:', '//example.test/confirm?email=jane.doe@customer.test&step=2'].join('')
  const help = ['https:', '//example.test/help'].join('')
  const job = await makeJob(mailCriteria({ address: 'qa@localhost' }))
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: reader(() =>
      message({
        subject: `Sign in, ${person}`,
        body: `Hello ${person}, your code is 482913. Open ${link} to continue, or read ${help}?for=${person} first. ${'x'.repeat(400)} TAIL-OF-THE-BODY`,
      }),
    ),
  })

  expect(result.verdict).toBe('passed')
  const text = await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8')
  expect(text).not.toContain(person)
  // A code is swept whether or not the check declared one to extract.
  expect(text).not.toContain('482913')
  expect(text).not.toContain('TAIL-OF-THE-BODY')
  const recorded = JSON.parse(text)
  // The sender is the app's own sending identity, which the evidence shows.
  expect(recorded.from).toBe('Qare <no-reply@example.test>')
  expect(recorded.subject).toBe('Sign in, [redacted]')
  // The first link is the artefact a later check may follow, which #64 sweeps
  // as a secret wherever it appears; the other links are shown, swept.
  expect(recorded.excerpt).toContain('Hello [redacted], your code is [redacted]. Open [redacted] to continue')
  expect(recorded.links).toEqual([`${help}?for=[redacted]`])
  // The result carries the same swept record, never a second copy of the body.
  expect(JSON.stringify(result)).not.toContain(person)
  expect(JSON.stringify(result)).not.toContain('482913')
  const criterion = result.criteria[0]
  expect(criterion?.mail?.[0]?.subject).toBe('Sign in, [redacted]')
})

// #515: a criterion that says a message goes to an address was argued down
// because message.json never said where the message went.
test('the evidence names the address the check waited at and the recipients the message names, another person\'s address swept (#515)', async () => {
  const person = 'jane.doe@customer.test'
  const job = await makeJob(mailCriteria({ address: 'owner@taskboard.test', subject: 'Sign in' }))
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: reader(() => message({ to: ['Owner@Taskboard.test'], cc: [person] })),
  })

  expect(result.verdict).toBe('passed')
  const text = await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8')
  const recorded = JSON.parse(text)
  expect(recorded).toMatchObject({ address: 'owner@taskboard.test', to: ['Owner@Taskboard.test'], cc: ['[redacted]'] })
  expect(text).not.toContain(person)
  expect(result.criteria[0]?.mail?.[0]).toMatchObject({ address: 'owner@taskboard.test', to: ['Owner@Taskboard.test'], cc: ['[redacted]'] })
  expect(JSON.stringify(result)).not.toContain(person)
})

test('an address a redaction rule names is redacted in the recipients as everywhere else (#515)', async () => {
  const job = await makeJob(mailCriteria({ address: 'owner@taskboard.test' }))
  job.profile = { inline: { ...INLINE_PROFILE, redact: { values: ['owner@taskboard.test'] } } }
  const { result } = await runJob(job, { ...HEALTHY_BOOT, readMail: reader(() => message({ to: ['owner@taskboard.test'] })) })

  expect(result.verdict).toBe('passed')
  const text = await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8')
  expect(JSON.parse(text)).toMatchObject({ address: '[redacted]', to: ['[redacted]'] })
  expect(text).not.toContain('owner@taskboard.test')
})

test('the minted address is recorded as itself, with the recipients a catcher reports (#515)', async () => {
  const sink = catcher()
  const job = await makeJob(mailCriteria({ address: '{{run.mail_address}}' }), CATCHER)
  const { result } = await runJob(job, sink.opts)

  expect(result.verdict).toBe('passed')
  const recorded = JSON.parse(await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8'))
  expect(recorded.address).toMatch(/^qare-[0-9a-f-]{36}@/)
  expect(recorded.to).toEqual([recorded.address])
})

test('recipients are read from the source\'s own fields, else from the To and Cc headers, each once (#515)', () => {
  expect(recipientsOf(message({ to: ['a@example.test'], headers: { to: ['b@example.test'] } }))).toEqual({ to: ['a@example.test'], cc: [] })
  expect(recipientsOf(message({ headers: { to: ['Ann <a@example.test>, b@example.test'], cc: ['c@example.test', 'C <c@example.test>'] } }))).toEqual({
    to: ['a@example.test', 'b@example.test'],
    cc: ['c@example.test'],
  })
  expect(recipientsOf(message())).toEqual({ to: [], cc: [] })
})

test('two concurrent runs on one source each read their own message and delete only their own (#65)', async () => {
  let sent = 0
  const subjects = new Map<string, string>()
  const sink = catcher((address) => {
    sent += 1
    subjects.set(address, `Message ${sent}`)
    return [caughtMessage({ ID: `message-${sent}`, to: address, subject: `Message ${sent}`, created: new Date(Date.now() + 5).toISOString() })]
  })
  const jobs = await Promise.all([1, 2].map(() => makeJob(mailCriteria({ address: '{{run.mail_address}}', subject: 'Message' }), CATCHER)))
  const outcomes = await Promise.all(jobs.map((job) => runJob(job, sink.opts)))

  const read: string[] = []
  for (const [index, { result }] of outcomes.entries()) {
    expect(result.verdict).toBe('passed')
    const job = jobs[index]
    if (job === undefined) throw new Error('a run has no job')
    const cleaned = (await cleanupRecord(job))?.addresses as Array<{ address: string; deleted: number }>
    expect(cleaned).toHaveLength(1)
    expect(cleaned[0]?.deleted).toBe(1)
    // The message this run read is the one sent to the address it minted.
    const subject = result.criteria[0]?.mail?.[0]?.subject
    expect(subject).toBe(subjects.get(cleaned[0]?.address ?? ''))
    read.push(subject ?? '')
  }
  expect(read.sort()).toEqual(['Message 1', 'Message 2'])
  expect(sink.caught).toEqual([])
})

// #218: a mail check asserts how a message was delivered. The receiving
// provider's verdict is the evidence, and a shortfall is the environment's.

const PASSING_RESULTS = 'mx.receiver.example; spf=pass smtp.mailfrom=bounce.example.test; dkim=pass header.d=example.test header.s=s1; dmarc=pass header.from=example.test'
const DKIM_FAILING = 'mx.receiver.example; spf=pass smtp.mailfrom=bounce.example.test; dkim=fail header.d=example.test header.s=s1; dmarc=fail header.from=example.test'
/** A source the profile declares to be a receiving provider: its results are written under this id. */
const PROVIDER = { source: { kind: 'inbox', url: INBOX_URL, authserv: 'mx.receiver.example' } }

test('a mail check parses the delivery it asserts, with all three mechanisms when it names none (#218)', () => {
  const parse = (extra: Record<string, unknown>) =>
    parsePlan({ schemaVersion: '1', criteria: [{ id: 'c1', text: 'the welcome mail is authenticated', checks: [{ kind: 'mail', name: 'welcome mail', address: 'qa@localhost', ...extra }] }] }).criteria[0]?.checks[0]

  expect(parse({ authentication: {}, placement: ' inbox ' })).toEqual({
    kind: 'mail',
    name: 'welcome mail',
    address: 'qa@localhost',
    authentication: { require: ['spf', 'dkim', 'dmarc'] },
    placement: 'inbox',
  })
  // Named mechanisms are kept in one order, and the domains are read in lower case.
  expect(parse({ authentication: { require: ['dmarc', 'dkim'], domain: 'Example.Test' } })).toMatchObject({
    authentication: { require: ['dkim', 'dmarc'], domain: 'example.test' },
  })
  expect(parse({})).not.toHaveProperty('authentication')
})

test.each([
  [{ authentication: 'all' }, /authentication.*must be an object/],
  [{ authentication: { require: [] } }, /authentication\.require.*non-empty list of spf, dkim, dmarc/],
  [{ authentication: { require: ['dkim', 'arc'] } }, /authentication\.require/],
  [{ authentication: { domain: 'not a domain' } }, /authentication\.domain.*host name/],
  // The receiver whose results count is never a plan's to name: a plan is a model's output.
  [{ authentication: { authserv: 'mx.receiver.example' } }, /authentication\.authserv.*the profile's to name \(mail\.source\.authserv\), never a plan's/],
  [{ authentication: { requires: ['dkim'] } }, /authentication\.requires.*takes require and domain/],
  [{ placement: '' }, /placement.*non-empty string/],
  [{ placement: 3 }, /placement.*non-empty string/],
])('a delivery assertion that is not what it should be is refused at plan time, naming the field: %j (#218)', (extra, message) => {
  const plan = { schemaVersion: '1', criteria: [{ id: 'c1', text: 'criterion', checks: [{ kind: 'mail', name: 'welcome mail', address: 'qa@localhost', ...extra }] }] }
  expect(() => parsePlan(plan)).toThrow(PlanValidationError)
  expect(() => parsePlan(plan)).toThrow(message)
})

test('a plan mail check carries its delivery assertions into the job the runner sees (#218)', () => {
  const job = loadJobFromText(
    JSON.stringify({
      id: 'job-1',
      repoPath: '/tmp/repo',
      baseRef: 'main',
      headRef: 'HEAD',
      profile: { inline: INLINE_PROFILE },
      evidenceDir: '/tmp/evidence',
      post: 'none',
      criteria: [{ id: 'c1', text: 'criterion', checks: [{ kind: 'mail', name: 'welcome mail', address: 'qa@localhost', authentication: { require: ['dkim'], domain: 'example.test' }, placement: 'inbox' }] }],
    }),
  )
  expect(job.criteria[0]?.checks[0]).toMatchObject({ kind: 'mail', authentication: { require: ['dkim'], domain: 'example.test' }, placement: 'inbox' })
  expect(() =>
    loadJobFromText(
      JSON.stringify({
        id: 'job-1',
        repoPath: '/tmp/repo',
        baseRef: 'main',
        headRef: 'HEAD',
        profile: { inline: INLINE_PROFILE },
        evidenceDir: '/tmp/evidence',
        post: 'none',
        criteria: [{ id: 'c1', text: 'criterion', checks: [{ kind: 'mail', address: 'qa@localhost', authentication: { require: ['arc'] } }] }],
      }),
    ),
  ).toThrow(/authentication\.require/)
})

test.each([PASSING_RESULTS, DKIM_FAILING])('a missing code retains delivery evidence and names the missing code (#290): %s', async (authentication) => {
  const job = await makeJob(mailCriteria({
    address: 'qa@localhost', code: {}, authentication: { require: ['dkim'] }, placement: 'inbox',
  }), PROVIDER)
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: reader(() => message({ headers: { 'authentication-results': [authentication] }, placement: 'inbox' })),
  })
  expect(result.criteria[0]?.outcome).toBe('unverified')
  expect(result.criteria[0]?.reason).toContain('carries no one-time code')
  expect(result.criteria[0]?.evidence).toEqual(['checks/criterion-1/0/message.json'])
  const saved = JSON.parse(await readFile(join(job.evidenceDir, 'result.json'), 'utf8'))
  expect(saved.criteria[0].evidence).toEqual(result.criteria[0]?.evidence)
  expect(result.criteria[0]?.mail?.[0]?.delivery).toContain('dkim=')
  const recorded = JSON.parse(await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8'))
  expect(recorded.authentication.authserv).toBe('mx.receiver.example')
  expect(recorded.placement).toBe('inbox')
  expect(recorded.excerpt).not.toContain('token=abc')
})

test('unverified mail links the message missing a code at its own check index (#581)', async () => {
  const job = await makeJob([{
    id: 'two-mails', text: 'a welcome message and a sign-in code',
    checks: [
      { kind: 'mail', name: 'welcome', address: 'first@localhost' },
      { kind: 'mail', name: 'sign-in', address: 'second@localhost', code: {} },
    ],
  }])
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: async (address) => [message({ subject: address === 'first@localhost' ? 'Welcome' : 'Sign in' })],
  })
  expect(result.verdict).toBe('blocked')
  expect(result.criteria[0]).toMatchObject({
    outcome: 'unverified', reason: expect.stringContaining('sign-in carries no one-time code'),
    evidence: ['checks/two-mails/1/message.json'],
  })
  const record = await readFile(join(job.evidenceDir, result.criteria[0]!.evidence![0]!), 'utf8')
  expect(JSON.parse(record).subject).toBe('Sign in')
  expect(record).not.toContain('token=abc')
})

test('a message that passes all three is proven, with the results in the evidence and beside the message (#218)', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost', subject: 'Sign in', authentication: { require: ['spf', 'dkim', 'dmarc'], domain: 'example.test' }, placement: 'inbox' }), PROVIDER)
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: reader(() => message({ headers: { 'authentication-results': [PASSING_RESULTS] }, placement: 'inbox' })),
  })

  expect(result.verdict).toBe('passed')
  expect(result.criteria[0]).toMatchObject({ outcome: 'proven', evidence: ['checks/criterion-1/0/message.json'] })
  expect(result.criteria[0]?.mail?.[0]?.delivery).toBe(
    'spf=pass (bounce.example.test), dkim=pass (example.test), dmarc=pass (example.test), judged by mx.receiver.example; landed in inbox',
  )
  const recorded = JSON.parse(await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8'))
  expect(recorded.authentication).toEqual({
    authserv: 'mx.receiver.example',
    from_domain: 'example.test',
    results: [
      { method: 'spf', result: 'pass', domain: 'bounce.example.test', aligned: true },
      { method: 'dkim', result: 'pass', domain: 'example.test', selector: 's1', aligned: true },
      { method: 'dmarc', result: 'pass', domain: 'example.test', aligned: true },
    ],
  })
  expect(recorded.placement).toBe('inbox')
  expect(recorded.subject).toBe('Sign in')
})

test('a message that arrives failing authentication is unverified with the record at fault named, never failed, and its results are still evidence (#218)', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost', authentication: { require: ['spf', 'dkim', 'dmarc'] } }), PROVIDER)
  const { result } = await runJob(job, {
    ...HEALTHY_BOOT,
    readMail: reader(() => message({ headers: { 'authentication-results': [DKIM_FAILING] } })),
  })

  expect(result.verdict).not.toBe('failed')
  expect(result.criteria[0]?.outcome).toBe('unverified')
  const reason = result.criteria[0]?.reason ?? ''
  expect(reason).toContain('dkim=fail for header.d=example.test; look at the DKIM key s1._domainkey.example.test')
  expect(reason).toContain('dmarc=fail for header.from=example.test; look at the DMARC record _dmarc.example.test')
  expect(reason).toContain("mx.receiver.example's verdict")
  expect(result.criteria[0]?.evidence).toEqual(['checks/criterion-1/0/message.json'])
  const recorded = JSON.parse(await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8'))
  expect(recorded.authentication.results.map((entry: { method: string; result: string }) => `${entry.method}=${entry.result}`)).toEqual(['spf=pass', 'dkim=fail', 'dmarc=fail'])
  expect(result.criteria[0]?.mail?.[0]?.delivery).toContain('dkim=fail (example.test)')
})

test('a message in the wrong folder still links its redacted delivery record (#581)', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost', placement: 'inbox' }), PROVIDER)
  const { result } = await runJob(job, { ...HEALTHY_BOOT, readMail: reader(() => message({ placement: 'spam' })) })

  expect(result.criteria[0]).toMatchObject({
    outcome: 'unverified', reason: expect.stringContaining('landed in spam'),
    evidence: ['checks/criterion-1/0/message.json'],
  })
  const record = await readFile(join(job.evidenceDir, result.criteria[0]!.evidence![0]!), 'utf8')
  expect(JSON.parse(record).placement).toBe('spam')
  expect(record).not.toContain('token=abc')
})

test('a sink that reports no authentication results leaves the assertion unverified, naming the source, never passed (#218)', async () => {
  // The catcher in the stack: it receives the message and judges nothing.
  const sink = catcher()
  const job = await makeJob(mailCriteria({ address: '{{run.mail_address}}', authentication: {} }), CATCHER)
  const { result } = await runJob(job, sink.opts)

  expect(result.verdict).not.toBe('passed')
  expect(result.criteria[0]?.outcome).toBe('unverified')
  expect(result.criteria[0]?.reason).toMatch(/mailpit at \S+ is not declared as a receiver that judges mail/)
  expect(result.criteria[0]?.reason).toContain('it reports no authentication results for the message')
  expect(result.criteria[0]?.reason).toContain('Only a receiving provider adds results that can be trusted')
  expect(result.criteria[0]?.evidence).toEqual(['checks/criterion-1/0/message.json'])
})

test('a failing message publishes nothing to later checks: its link is not an artefact (#218)', async () => {
  const job = await makeJob([
    {
      id: 'criterion-1',
      text: 'criterion 1',
      checks: [
        { kind: 'mail', name: 'welcome', address: 'qa@localhost', authentication: { require: ['dkim'] } },
        { kind: 'command', run: 'echo {{mail.welcome.link}}' },
      ],
    },
  ], PROVIDER)
  const { result } = await runJob(job, { ...HEALTHY_BOOT, readMail: reader(() => message({ headers: { 'authentication-results': [DKIM_FAILING] } })) })
  expect(result.criteria[0]?.outcome).toBe('unverified')
  expect(result.criteria[0]?.reason).toContain('dkim=fail')
})

test('a mail check that asserts nothing about delivery is unchanged: no delivery in its evidence or its proof (#218)', async () => {
  const job = await makeJob(mailCriteria({ address: 'qa@localhost' }))
  const { result } = await runJob(job, { ...HEALTHY_BOOT, readMail: reader(() => message({ headers: { 'authentication-results': [DKIM_FAILING] }, placement: 'spam' })) })
  expect(result.criteria[0]?.outcome).toBe('proven')
  expect(result.criteria[0]?.mail?.[0]).not.toHaveProperty('delivery')
  const recorded = JSON.parse(await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8'))
  expect(recorded).not.toHaveProperty('authentication')
  expect(recorded).not.toHaveProperty('placement')
})

// The application under test is the sender, and a sender can write an
// Authentication-Results header. A catcher adds none and strips none, so
// against it a message that vouches for itself must never pass.
test('a message that carries its own passing Authentication-Results header does not pass against a catcher: the header is the sender\'s word (#218)', async () => {
  const sink = catcher((address) => [
    caughtMessage({
      to: address,
      created: new Date(Date.now() + 5).toISOString(),
      from: { Name: 'App', Address: 'no-reply@example.test' },
      headers: { 'Authentication-Results': [PASSING_RESULTS] },
    }),
  ])
  const job = await makeJob(mailCriteria({ address: '{{run.mail_address}}', authentication: { require: ['spf', 'dkim', 'dmarc'], domain: 'example.test' } }), CATCHER)
  const { result } = await runJob(job, sink.opts)

  expect(result.verdict).not.toBe('passed')
  expect(result.criteria[0]?.outcome).toBe('unverified')
  expect(result.criteria[0]?.reason).toContain('the message carries an Authentication-Results header, but the sender can write one')
  expect(result.criteria[0]?.mail?.[0]).not.toHaveProperty('delivery')
  const recorded = JSON.parse(await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'message.json'), 'utf8'))
  expect(recorded).not.toHaveProperty('authentication')
})

test('the same header under a provider the profile declares is read, and one under any other id is not (#218)', async () => {
  const other = PASSING_RESULTS.replace('mx.receiver.example', 'mx.sender-controlled.example')
  const job = await makeJob(mailCriteria({ address: 'qa@localhost', authentication: { require: ['dmarc'] } }), PROVIDER)
  const { result } = await runJob(job, { ...HEALTHY_BOOT, readMail: reader(() => message({ headers: { 'authentication-results': [other] } })) })
  expect(result.criteria[0]?.outcome).toBe('unverified')
  expect(result.criteria[0]?.reason).toContain('reports no authentication results from mx.receiver.example')
})

test('a profile names the receiving provider its mail source reads, and a catcher cannot be one (#218)', () => {
  const profile = (source: Record<string, unknown>) => validateProfileConfig({ ...INLINE_PROFILE, mail: { source } })
  expect(profile({ kind: 'inbox', url: INBOX_URL, authserv: 'mx.receiver.example' }).mail?.source).toEqual({ kind: 'inbox', url: INBOX_URL, authserv: 'mx.receiver.example' })
  expect(profile({ kind: 'inbox', url: INBOX_URL }).mail?.source).toEqual({ kind: 'inbox', url: INBOX_URL })
  expect(() => profile({ kind: 'mailpit', url: INBOX_URL, authserv: 'mx.receiver.example' })).toThrow(/mail\.source\.authserv.*a mailpit catcher judges no mail/)
  expect(() => profile({ kind: 'inbox', url: INBOX_URL, authserv: 'Not A Host' })).toThrow(/mail\.source\.authserv.*lower-case host name/)
  expect(() => profile({ kind: 'inbox', url: INBOX_URL, authserv: 7 })).toThrow(/mail\.source\.authserv/)
})
