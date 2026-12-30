import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { catcherSource, parseJob, runJob, validateProfileConfig, type FlowPage, type MessageSource } from '../src/index.js'
import { createCatcher } from '../../../examples/sms-app/catcher.mjs'

const root = ['http:', '//127.0.0.1:{{run.app_port}}'].join('')
const link = ['https:', '//demo.test/s/unique-token'].join('')
const other = ['https:', '//demo.test/s/other-token'].join('')
const first = '+12025550104'
const code = '729815'
const text = 'Enter PIN ' + code + ' or open ' + link + ' then ' + other
const config = {
  app: { boot: { compose: 'compose.yaml', service: 'web' }, health: { http: root + '/health', timeout: '15s' }, seed: { command: 'true' } },
  stubs: [], visual: { widths: [], themes: [] }, suites: [],
  sms: { range: { first, last: first }, source: { kind: 'catcher', url: root + '/sms' } },
}
const type = (value: string) => ({ kind: 'flow', actions: [{ action: 'type', element: { role: 'textbox', name: 'Input' }, value }] })
const send = type('{{run.sms_number}}')
const read = { kind: 'sms', name: 'signin', body: 'Enter PIN', code: {}, singleUse: true, timeoutMs: 100 }
const redeem = type('{{sms.signin.code}}')
const open = { kind: 'flow', actions: [{ action: 'open', url: '{{sms.signin.link}}' }] }
type Options = {
  body?: string
  isolated?: boolean
  patch?: Partial<MessageSource>
  noCatcher?: boolean
  split?: boolean
  handle?: (url: string, options: RequestInit) => Promise<Response>
  last?: string
}

async function exercise(checks: unknown[], options: Options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'sms-run-'))
  const out = join(dir, 'out')
  const events: string[] = []
  let traces = 0
  const requests: string[] = []
  const handle = options.handle ?? createCatcher(() => new Date(Date.now() + 1).toISOString())
  const source = catcherSource(root.replace('{{run.app_port}}', '1'), handle)
  const page: FlowPage = {
    open: async url => { events.push(url) },
    type: async (_element, value) => {
      events.push(value)
      if (value === first || value === options.last) {
        const reply = await handle(link.split('/s/')[0] + '/2010-04-01/Accounts/ACtest/Messages.json', {
          method: 'POST', body: new URLSearchParams({ To: value, Body: options.body ?? text }),
        })
        if (!reply.ok) throw new Error('The app could not send the text')
      }
    },
    click: async () => {}, choose: async () => {}, waitFor: async () => {}, assertText: async () => {}, assertElement: async () => {},
    screenshot: async file => { await writeFile(file, 'capture') },
  }
  try {
    const criteria = (options.split ? checks.map(item => [item]) : [checks]).map((items, i) =>
      ({ id: 'item' + i, text: 'Read the sign-in message', checks: items, isolated: options.isolated ?? false }))
    const job = parseJob({ id: 'sms', headRef: 'head', baseRef: 'base', post: 'none', profile: { path: '.qa' }, criteria, repoPath: dir, evidenceDir: out })
    const sms = options.noCatcher ? undefined : { ...config.sms, range: { first, last: options.last ?? first } }
    const profile = validateProfileConfig({ ...config, sms })
    const { result } = await runJob({ ...job, profile: { inline: profile } }, {
      runCompose: async () => ({ code: 0, stdout: '', stderr: '' }), probe: async () => ({ ok: true }), workers: 3,
      messageSource: url => { requests.push(url); return { ...source, ...options.patch } },
      flowSession: async () => ({ page, trace: { start: async () => { traces++; return 'trace' }, stop: async () => {} }, dispose: async () => {} }),
    })
    const files: Record<string, string> = {}
    for (const file of await readdir(out, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) files[join(file.parentPath, file.name).slice(out.length + 1)] = await readFile(join(file.parentPath, file.name), 'utf8')
    }
    for (const secret of [code, 'unique-token', 'other-token', 'private-source-detail']) {
      expect(JSON.stringify({ files, result })).not.toContain(secret)
    }
    return { events, requests, files, result, traces }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('read a fresh text to the leased number across criteria, use its code and link and withhold captures', async () => {
  const { events, result, files, requests, traces } = await exercise([send, read, redeem, open, { kind: 'command', run: 'echo {{run.sms_number}} ' + other }], { split: true })
  expect(result.verdict).toBe('passed')
  expect(events).toEqual([first, code, link])
  // Only the initial request can be traced. The next two flows consume a code and a link.
  expect(traces).toBe(1)
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatch(/127\.0\.0\.1:\d+\/sms$/)
  expect(JSON.parse(files['checks/item1/0/sms.json']!)).toMatchObject({ bodyMatched: true, codePresent: true, links: 2 })
  expect(JSON.parse(files['sms-cleanup.json']!)).toMatchObject({ deleted: 1 })
  for (const id of ['item2', 'item3']) {
    expect(files['checks/' + id + '/0/actions.log']).toContain('withheld')
    expect(files['checks/' + id + '/0/final.png']).toBeUndefined()
  }
})

test('read a fresh text after empty polls by two concurrent runJob flows using distinct numbers from one profile range', async () => {
  const last = '+12025550105'
  const catcher = createCatcher()
  const queued: [string, RequestInit][] = []
  const empty = new Set<string>()
  const handle = async (url: string, options: RequestInit) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname.endsWith('/Messages.json')) {
      queued.push([url, options])
      return Response.json({ status: 'queued' }, { status: 201 })
    }
    const reply = await catcher(url, options)
    // Deliver only after both actual numbers have polled the empty catcher.
    if (pathname === '/messages' && reply.ok && empty.size < 2) {
      expect((await reply.clone().json()).messages).toEqual([])
      empty.add(searchParams.get('number')!)
      if (empty.size === 2) {
        for (const [endpoint, request] of queued) expect((await catcher(endpoint, request)).status).toBe(201)
      }
    }
    return reply
  }
  const pins = ['391467', '865723']
  const results = await Promise.all(pins.map(pin => exercise([send, { ...read, timeoutMs: 3000 }, redeem, open], {
    handle, last, body: 'Enter PIN ' + pin + ' or open ' + link + '/' + pin,
  })))
  expect(empty).toEqual(new Set([first, last]))
  expect(queued).toHaveLength(2)
  expect(new Set(results.map(row => row.events[0]))).toEqual(empty)
  for (const [i, { events, files, result }] of results.entries()) {
    expect(result.verdict).toBe('passed')
    expect(events.slice(1)).toEqual([pins[i], link + '/' + pins[i]])
    expect(JSON.parse(files['checks/item0/1/sms.json']!).polls).toBeGreaterThan(1)
    expect(JSON.parse(files['sms-cleanup.json']!).deleted).toBe(1)
    for (const pin of pins) expect(JSON.stringify({ files, result })).not.toContain(pin)
  }
})

test('an isolated boot reserves and releases only its own SMS number, and cannot spend a code twice', async () => {
  const { result, files, events, requests } = await exercise([send, read, redeem, redeem], { isolated: true })
  expect(requests).toHaveLength(1)
  expect(events).toEqual([first, code])
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/single-use code from sms check signin/) })
  expect(JSON.parse(files['sms-cleanup-item0.json']!)).toMatchObject({ deleted: 1 })
})

test('a missing text, wrong body, stale message or wrong recipient leaves a named gap', async () => {
  for (const patch of [{}, { list: async () => [
    { to: first, received_at: new Date(0).toISOString(), body: text },
    { to: '+12025550199', received_at: new Date(Date.now() + 1).toISOString(), body: text },
  ] }]) {
    const { result, files } = await exercise([send, { ...read, timeoutMs: 25 }, redeem], { body: 'Different message', patch })
    expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/no matching SMS/) })
    expect(JSON.parse(files['sms-cleanup.json']!)).toMatchObject({ deleted: 1 })
  }
})

test('a missing code retains proof of receipt without publishing an artefact or leaking a link', async () => {
  const { result, files, events } = await exercise([send, read, open], { body: 'Enter PIN at ' + link })
  expect(events).toEqual([first])
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/no one-time code/), evidence: ['checks/item0/1/sms.json'] })
  expect(JSON.parse(files['checks/item0/1/sms.json']!)).toMatchObject({ bodyMatched: true, codePresent: false, links: 1 })
})

test('source failures are unverified and cleanup errors are recorded without source details', async () => {
  const broken = async (): Promise<never> => { throw new Error('private-source-detail ' + text) }
  const absent = await exercise([read], { noCatcher: true })
  expect(absent.result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/no SMS catcher/) })
  const exhausted = await exercise([send, read], { patch: { reserve: broken } })
  expect(exhausted.events).toEqual([])
  expect(exhausted.result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/reserve/) })
  const unreadable = await exercise([send, read], { patch: { list: broken, release: broken } })
  expect(unreadable.result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/could not be read/) })
  expect(JSON.parse(unreadable.files['sms-cleanup.json']!)).toHaveProperty('error')
})

test('a custom code and a text link in a command are swept from all streams and consumed just once', async () => {
  const consume = { kind: 'command', run: 'echo {{sms.signin.code}} {{sms.signin.link}}' }
  const { result, files } = await exercise([send, { ...read, code: { pattern: 'PIN ([A-Z]+)' } }, consume, open], { body: 'Enter PIN ORANGE at ' + link })
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringMatching(/single-use link from sms check signin/) })
  expect(files['checks/item0/2/consumed.json']).toContain('sms.signin')
  expect(files['checks/item0/2/stdout.txt']).toContain('[redacted]')
  expect(JSON.stringify(files)).not.toContain('ORANGE')
})

test('a failed assertion after using the text still releases the number', async () => {
  const { result, files } = await exercise([send, read, redeem, { kind: 'command', run: 'false' }])
  expect(result.criteria[0]?.outcome).toBe('failed')
  expect(JSON.parse(files['sms-cleanup.json']!)).toMatchObject({ deleted: 1 })
})

test('a text and mail with the same name cannot satisfy each other', async () => {
  const mail = { kind: 'mail', name: 'signin', address: '{{run.mail_address}}', code: {} }
  const { events, result } = await exercise([send, read, mail, type('{{mail.signin.code}}'), redeem])
  expect(events).toEqual([first, code])
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining('no mail source') })
})
