import { expect, test } from 'vitest'

import { jobFromPlan, parsePlan, type Plan } from '../src/index.js'

const CONTEXT = {
  id: 'pr-104',
  repoPath: '/work',
  baseRef: 'abc123',
  headRef: 'def456',
  profile: { path: '.qa' },
  evidenceDir: 'evidence',
}

function plan(criteria: unknown[]): Plan {
  return parsePlan({ schemaVersion: '1', criteria })
}

const COMMAND = { kind: 'command', name: 'login unit', command: 'npm test -- login' }

test('a command check becomes a runnable check on the job', () => {
  const { job } = jobFromPlan(plan([{ id: 'c1', text: 'logs in', checks: [COMMAND] }]), CONTEXT)

  expect(job.criteria).toEqual([
    { id: 'c1', text: 'logs in', checks: [{ kind: 'command', run: 'npm test -- login' }] },
  ])
})

test('the run context comes from the caller, not from the plan', () => {
  const { job } = jobFromPlan(plan([{ id: 'c1', text: 'logs in', checks: [COMMAND] }]), CONTEXT)

  expect(job).toMatchObject({
    id: 'pr-104',
    repoPath: '/work',
    baseRef: 'abc123',
    headRef: 'def456',
    profile: { path: '.qa' },
    evidenceDir: 'evidence',
    post: 'none',
  })
})

test('an unplannable criterion is carried, so it is reported rather than forgotten', () => {
  // Dropping it would shrink the run: the criterion would vanish from the
  // evidence table and nobody would see that nothing checked it.
  const { job, notes } = jobFromPlan(
    plan([{ id: 'c1', text: 'email arrives', unplannable: 'needs a mailbox' }]),
    CONTEXT,
  )

  expect(job.criteria).toEqual([{ id: 'c1', text: 'email arrives', unrunnable: 'the planner could not plan it: needs a mailbox' }])
  expect(notes.join(' ')).toContain('needs a mailbox')
})

/**
 * A plan as a newer planner might write it, with a check kind this runner has
 * never heard of. The loader refuses one, so it is built by hand: every kind
 * a plan can carry today is one the runner executes (#143).
 */
function planWith(criteria: unknown[]): Plan {
  return { schemaVersion: '1', criteria } as unknown as Plan
}

const UNKNOWN_KIND = { kind: 'telepathy', name: 'home' }

test('a visual check is carried to the job with its page, widths and themes (#143)', () => {
  const { job, notes } = jobFromPlan(
    plan([
      {
        id: 'c1',
        text: 'looks right',
        checks: [
          { kind: 'visual', name: 'home', screenshot: 'home' },
          { kind: 'visual', name: 'article on a phone', screenshot: 'ada', url: '/wiki/Ada_Lovelace', widths: [390, 1440], themes: ['dark'] },
        ],
      },
    ]),
    CONTEXT,
  )

  expect(job.criteria[0]).toEqual({
    id: 'c1',
    text: 'looks right',
    checks: [
      // Nothing chosen: the run takes the profile's widths and themes.
      { kind: 'visual', name: 'home', screenshot: 'home' },
      { kind: 'visual', name: 'article on a phone', screenshot: 'ada', url: '/wiki/Ada_Lovelace', widths: [390, 1440], themes: ['dark'] },
    ],
  })
  expect(notes).toEqual([])
})

test('a visual check that chose no width or theme takes the profile\'s, like one that named none (#143)', () => {
  const { job } = jobFromPlan(
    plan([{ id: 'c1', text: 'looks right', checks: [{ kind: 'visual', name: 'home', screenshot: 'home', widths: [], themes: [] }] }]),
    CONTEXT,
  )

  expect(job.criteria[0]?.checks).toEqual([{ kind: 'visual', name: 'home', screenshot: 'home' }])
})

test('the job loader validates a visual check, naming the field (#143)', async () => {
  const { parseJob, JobValidationError } = await import('../src/index.js')
  const jobWith = (check: Record<string, unknown>): unknown => ({
    id: 'j', repoPath: '/work', baseRef: 'a', headRef: 'b', profile: { path: '.qa' }, evidenceDir: 'e', post: 'none',
    criteria: [{ id: 'c1', text: 'x', checks: [{ kind: 'visual', screenshot: 'home', ...check }] }],
  })
  const fieldOf = (check: Record<string, unknown>): string => {
    try {
      parseJob(jobWith(check))
    } catch (error) {
      if (error instanceof JobValidationError) return error.field
      throw error
    }
    return 'accepted'
  }

  expect(fieldOf({})).toBe('accepted')
  expect(fieldOf({ name: 'home', url: '/dashboard', widths: [390, 1440], themes: ['light', 'dark'], timeoutMs: 5000 })).toBe('accepted')
  expect(fieldOf({ screenshot: '' })).toBe('criteria[0].checks[0].screenshot')
  expect(fieldOf({ url: '' })).toBe('criteria[0].checks[0].url')
  expect(fieldOf({ widths: 390 })).toBe('criteria[0].checks[0].widths')
  expect(fieldOf({ widths: [] })).toBe('criteria[0].checks[0].widths')
  // A width is a viewport, in whole pixels.
  for (const width of [0, -390, 390.5, '390', 100001]) expect(fieldOf({ widths: [width] })).toBe('criteria[0].checks[0].widths[0]')
  expect(fieldOf({ themes: [] })).toBe('criteria[0].checks[0].themes')
  // Themes become evidence file names.
  for (const theme of ['', '../escape', 'a/b', 'dark\u0000']) expect(fieldOf({ themes: [theme] })).toBe('criteria[0].checks[0].themes[0]')
  expect(fieldOf({ timeoutMs: 0 })).toBe('criteria[0].checks[0].timeoutMs')
})

test('a check kind the runner cannot execute is named, not silently dropped', () => {
  const { job, notes } = jobFromPlan(planWith([{ id: 'c1', text: 'looks right', checks: [UNKNOWN_KIND] }]), CONTEXT)

  expect(job.criteria[0]?.checks).toBeUndefined()
  // The result says why nothing ran, not only the notes on stderr.
  expect(job.criteria[0]?.unrunnable).toBe('the plan checks it only with telepathy checks, which the runner does not execute')
  expect(notes.join(' ')).toMatch(/telepathy/)
  expect(notes.join(' ')).toContain('c1')
})

test('a criterion mixing runnable and unrunnable checks keeps the runnable ones', () => {
  const { job, notes } = jobFromPlan(planWith([{ id: 'c1', text: 'logs in', checks: [COMMAND, UNKNOWN_KIND] }]), CONTEXT)

  expect(job.criteria[0]?.checks).toEqual([{ kind: 'command', run: 'npm test -- login' }])
  expect(job.criteria[0]?.skipped).toBe('1 of its planned checks did not run (telepathy), which the runner does not execute')
  expect(notes.join(' ')).toMatch(/telepathy/)
  expect(notes.join(' ')).toContain('c1')
})

test('flow checks are carried to the job, with suites and typed actions', () => {
  const actions = [
    { action: 'open', url: ['http:', '//localhost:3000'].join('') },
    { action: 'type', element: { role: 'textbox', name: 'Email' }, value: 'me@example.com' },
    { action: 'click', element: { testId: 'sign-in' } },
    { action: 'assertText', text: 'Welcome' },
  ]
  const { job, notes } = jobFromPlan(
    plan([
      {
        id: 'c1',
        text: 'logs in',
        checks: [
          { kind: 'flow', name: 'login flow', suite: 'e2e' },
          { kind: 'flow', name: 'login actions', actions },
        ],
      },
    ]),
    CONTEXT,
  )

  expect(job.criteria[0]?.checks).toEqual([
    { kind: 'flow', suite: 'e2e' },
    { kind: 'flow', actions },
  ])
  expect(notes.join(' ')).not.toMatch(/flow/)
})

test('the drop note names every kind the runner executes, visual, a11y and http among them (#143, #149, #378)', () => {
  const { notes } = jobFromPlan(planWith([{ id: 'c1', text: 'x', checks: [UNKNOWN_KIND] }]), CONTEXT)

  expect(notes.join(' ')).toMatch(/command, mail, sms, flow, tool, visual, a11y, http and pr-template checks only \(telepathy\)/)
  expect(notes.join(' ')).not.toMatch(/yet/)
})

test('an a11y check is carried to the job with its page or its actions, widths and themes (#149)', () => {
  const actions = [{ action: 'open', url: '/login' }, { action: 'click', element: { testId: 'sign-in' } }]
  const { job, notes } = jobFromPlan(
    plan([
      {
        id: 'c1',
        text: 'usable',
        checks: [
          { kind: 'a11y', name: 'home', inferred: true },
          { kind: 'a11y', name: 'settings on a phone', url: '/settings', widths: [390], themes: ['dark'] },
          { kind: 'a11y', name: 'after sign in', actions, widths: [], themes: [] },
        ],
      },
    ]),
    CONTEXT,
  )

  expect(job.criteria[0]?.checks).toEqual([
    // Whether the planner added the audit travels too (#419).
    { kind: 'a11y', name: 'home', inferred: true },
    { kind: 'a11y', name: 'settings on a phone', url: '/settings', widths: [390], themes: ['dark'] },
    // Nothing chosen: the run takes the profile's widths and themes.
    { kind: 'a11y', name: 'after sign in', actions },
  ])
  expect(notes).toEqual([])
})

test('the job loader validates an a11y check, naming the field (#149)', async () => {
  const { parseJob, JobValidationError } = await import('../src/index.js')
  const fieldOf = (check: Record<string, unknown>): string => {
    try {
      parseJob({
        id: 'j', repoPath: '/work', baseRef: 'a', headRef: 'b', profile: { path: '.qa' }, evidenceDir: 'e', post: 'none',
        criteria: [{ id: 'c1', text: 'x', checks: [{ kind: 'a11y', ...check }] }],
      })
    } catch (error) {
      if (error instanceof JobValidationError) return error.field
      throw error
    }
    return 'accepted'
  }

  expect(fieldOf({})).toBe('accepted')
  expect(fieldOf({ name: 'settings', url: '/settings', widths: [390, 1440], themes: ['light', 'dark'], timeoutMs: 5000 })).toBe('accepted')
  expect(fieldOf({ actions: [{ action: 'open', url: '/settings' }] })).toBe('accepted')
  expect(fieldOf({ url: '/settings', actions: [{ action: 'open', url: '/settings' }] })).toBe('criteria[0].checks[0].url')
  expect(fieldOf({ url: '' })).toBe('criteria[0].checks[0].url')
  expect(fieldOf({ actions: 'open' })).toBe('criteria[0].checks[0].actions')
  expect(fieldOf({ widths: [] })).toBe('criteria[0].checks[0].widths')
  expect(fieldOf({ widths: [0] })).toBe('criteria[0].checks[0].widths[0]')
  expect(fieldOf({ themes: ['a/b'] })).toBe('criteria[0].checks[0].themes[0]')
  expect(fieldOf({ timeoutMs: 0 })).toBe('criteria[0].checks[0].timeoutMs')
  expect(fieldOf({ inferred: true })).toBe('accepted')
  expect(fieldOf({ inferred: 'yes' })).toBe('criteria[0].checks[0].inferred')
})

test('a plan whose criteria are all unrunnable says so', () => {
  const { job, notes } = jobFromPlan(
    planWith([
      { id: 'c1', text: 'one', unplannable: 'no way to check it' },
      { id: 'c2', text: 'two', checks: [UNKNOWN_KIND] },
    ]),
    CONTEXT,
  )

  expect(job.criteria.every((criterion) => criterion.checks === undefined)).toBe(true)
  expect(notes.join(' ')).toMatch(/nothing in this plan can be run/i)
})

test('post defaults to none, because posting is the caller asking for it', () => {
  const { job } = jobFromPlan(plan([{ id: 'c1', text: 'x', checks: [COMMAND] }]), CONTEXT)

  expect(job.post).toBe('none')
})

test('a post target the runner cannot post to is refused, not silently carried', () => {
  // The built job passes through the job validator, which understands "none"
  // only, so a plan-run cannot smuggle a post target the job form refuses.
  expect(() =>
    jobFromPlan(plan([{ id: 'c1', text: 'x', checks: [COMMAND] }]), {
      ...CONTEXT,
      post: 'ViviDynamics/qare#104',
    }),
  ).toThrow(/unknown post target/)
})

test('a job criterion carrying both checks and an unrunnable reason is refused as contradictory', async () => {
  const { parseJob } = await import('../src/index.js')
  const job = {
    id: 'j', repoPath: '/work', baseRef: 'a', headRef: 'b', profile: { path: '.qa' }, evidenceDir: 'e', post: 'none',
    criteria: [{ id: 'c1', text: 'x', unrunnable: 'no way', checks: [{ kind: 'command', run: 'true' }] }],
  }
  expect(() => parseJob(job)).toThrow(/criteria\[0\]\.unrunnable/)
})

test('a plan that names its profiles builds one run over several apps, each with its own criteria', () => {
  const { job, notes } = jobFromPlan(
    parsePlan({
      schemaVersion: '1',
      profiles: [
        { name: 'admin', path: '.qa/admin' },
        { name: 'docs', path: '.qa/docs' },
      ],
      criteria: [
        { id: 'c1', text: 'admin boots', checks: [COMMAND], profile: 'admin' },
        { id: 'c2', text: 'docs boots', checks: [COMMAND], profile: 'docs' },
      ],
    }),
    CONTEXT,
  )

  expect('profiles' in job).toBe(true)
  if (!('profiles' in job)) throw new Error('expected the several-profile job form')
  expect(job.profiles).toEqual([
    {
      name: 'admin',
      profile: { path: '.qa/admin' },
      criteria: [{ id: 'c1', text: 'admin boots', checks: [{ kind: 'command', run: 'npm test -- login' }] }],
    },
    {
      name: 'docs',
      profile: { path: '.qa/docs' },
      criteria: [{ id: 'c2', text: 'docs boots', checks: [{ kind: 'command', run: 'npm test -- login' }] }],
    },
  ])
  expect(notes).toEqual([])
})

test('an app the plan planned no criterion against takes no part in the run, and the run says so', () => {
  const { job, notes } = jobFromPlan(
    parsePlan({
      schemaVersion: '1',
      profiles: [
        { name: 'admin', path: '.qa/admin' },
        { name: 'docs', path: '.qa/docs' },
      ],
      criteria: [{ id: 'c1', text: 'admin boots', checks: [COMMAND], profile: 'admin' }],
    }),
    CONTEXT,
  )

  expect('profiles' in job && job.profiles.map((group) => group.name)).toEqual(['admin'])
  expect(notes.join(' ')).toContain('docs')
  expect(notes.join(' ')).toContain('no criterion in the plan is checked against this app')
})

test('a plan that names several apps refuses a criterion that names no app', () => {
  expect(() =>
    parsePlan({
      schemaVersion: '1',
      profiles: [
        { name: 'admin', path: '.qa/admin' },
        { name: 'docs', path: '.qa/docs' },
      ],
      criteria: [
        { id: 'c1', text: 'admin boots', checks: [COMMAND], profile: 'admin' },
        { id: 'c2', text: 'nobody planned me', checks: [COMMAND] },
      ],
    }),
  ).toThrow(/criterion "c2" names no profile/)
})

test('a criterion naming an app the plan does not plan is refused at load', () => {
  expect(() =>
    parsePlan({
      schemaVersion: '1',
      profiles: [{ name: 'admin', path: '.qa/admin' }],
      criteria: [{ id: 'c1', text: 'x', checks: [COMMAND], profile: 'docs' }],
    }),
  ).toThrow(/names "docs", which the plan does not plan/)
})

test('a planned profile path that carries a dot segment is refused, because no git diff path matches it', () => {
  expect(() =>
    parsePlan({
      schemaVersion: '1',
      profiles: [{ name: 'admin', path: './apps/admin/.qa' }],
      criteria: [{ id: 'c1', text: 'x', checks: [COMMAND], profile: 'admin' }],
    }),
  ).toThrow(/carries a "\." segment/)
})

test('an unplannable criterion names its app too, so it is reported against the right app', () => {
  const { job } = jobFromPlan(
    parsePlan({
      schemaVersion: '1',
      profiles: [
        { name: 'admin', path: '.qa/admin' },
        { name: 'docs', path: '.qa/docs' },
      ],
      criteria: [
        { id: 'c1', text: 'admin mail', unplannable: 'needs a mailbox', profile: 'admin' },
        { id: 'c2', text: 'docs boots', checks: [COMMAND], profile: 'docs' },
      ],
    }),
    CONTEXT,
  )

  expect('profiles' in job && job.profiles[0]).toMatchObject({
    name: 'admin',
    criteria: [{ id: 'c1', text: 'admin mail', unrunnable: 'the planner could not plan it: needs a mailbox' }],
  })
})

test('a plan that names no profiles and a context that names no profile cannot build a job', () => {
  const contextWithoutProfile = { ...CONTEXT, profile: undefined }
  expect(() =>
    jobFromPlan(plan([{ id: 'c1', text: 'x', checks: [COMMAND] }]), contextWithoutProfile),
  ).toThrow(/names no profile/)
})

test('a criterion id that climbs out of the evidence directory is refused, whatever form builds the job', () => {
  expect(() =>
    jobFromPlan(plan([{ id: '../outside', text: 'x', checks: [COMMAND] }]), CONTEXT),
  ).toThrow(/must not contain path separators/)
})

test('criterion ids must be unique across every group of a several-profile plan', () => {
  expect(() =>
    jobFromPlan(
      parsePlan({
        schemaVersion: '1',
        profiles: [
          { name: 'admin', path: '.qa/admin' },
          { name: 'docs', path: '.qa/docs' },
        ],
        criteria: [
          { id: 'c1', text: 'x', checks: [COMMAND], profile: 'admin' },
          { id: 'c1', text: 'y', checks: [COMMAND], profile: 'docs' },
        ],
      }),
      CONTEXT,
    ),
  ).toThrow(/duplicate criterion id "c1" in profiles admin and docs/)
})

test('a planned profile name that cannot be an evidence file name is refused at load', () => {
  expect(() =>
    parsePlan({
      schemaVersion: '1',
      profiles: [{ name: 'foo/../../outside', path: '.qa/admin' }],
      criteria: [{ id: 'c1', text: 'x', checks: [COMMAND], profile: 'foo/../../outside' }],
    }),
  ).toThrow(/must not contain path separators/)
})

test('a planned profile cannot take the name the single root profile reserves', () => {
  expect(() =>
    parsePlan({
      schemaVersion: '1',
      profiles: [{ name: 'default', path: '.qa/default' }],
      criteria: [{ id: 'c1', text: 'x', checks: [COMMAND], profile: 'default' }],
    }),
  ).toThrow(/reserved for the single root profile/)
})

test('a several-app job whose profile lives outside the .qa layout is refused', async () => {
  const { parseJob } = await import('../src/index.js')
  expect(() =>
    parseJob({
      id: 'j', repoPath: '/work', baseRef: 'a', headRef: 'b', evidenceDir: 'e', post: 'none',
      profiles: [
        {
          name: 'admin',
          profile: { path: 'apps/admin/.qa' },
          criteria: [{ id: 'c1', text: 'x', checks: [{ kind: 'command', run: 'true' }] }],
        },
      ],
    }),
  ).toThrow(/profile path "apps\/admin\/\.qa" must be "\.qa\/admin"/)
})
