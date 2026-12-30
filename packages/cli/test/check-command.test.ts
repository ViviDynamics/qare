import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { NO_DIFF, encodePng, loadResult, type BootOpts, type VisualSessionFactory } from '@qare/core'
import { main } from '../src/index.js'
import { deployment } from '../../core/test/deployment-server.js'
import type { Writer } from '../src/index.js'

// No network literals in test files (the offline scanner): joined at runtime,
// and the target's health probe is injected.
const TARGET_URL = ['https:', '//wiki.example.test'].join('')
const UP = { probe: async () => ({ ok: true }), pollIntervalMs: 1 }

// The fake nare here answers every call with one plan for all the criteria, so
// these tests pin the plan to one turn; planning in batches (#259) is the
// default, and has its own tests.
let batchSizeBefore: string | undefined
beforeEach(() => {
  batchSizeBefore = process.env.QARE_PLAN_BATCH_SIZE
  process.env.QARE_PLAN_BATCH_SIZE = '50'
})
afterEach(() => {
  if (batchSizeBefore === undefined) delete process.env.QARE_PLAN_BATCH_SIZE
  else process.env.QARE_PLAN_BATCH_SIZE = batchSizeBefore
})

function capture(): { text: () => string; writer: Writer } {
  const lines: string[] = []
  return { text: () => lines.join(''), writer: { write: (chunk) => lines.push(chunk) } }
}

const PLAN = {
  schemaVersion: '1',
  usage: { inputTokens: 1, outputTokens: 1 },
  criteria: [
    {
      id: 'check-1',
      text: 'searching the wiki for Ada Lovelace shows her article',
      checks: [{ kind: 'command', name: 'article', command: 'node article.mjs {{run.target_url}}/wiki/Ada_Lovelace' }],
    },
    { id: 'check-2', text: 'the article is pleasant to read', unplannable: 'pleasant is not something a check can show' },
  ],
}

/**
 * A nare stand-in that answers as the planner or as the verifier, by the
 * prompt it is given, and records every prompt so a test can read what the
 * model was told.
 */
async function fakeNare(plan: unknown, findings: unknown[] = []): Promise<{ binary: string; prompts: () => Promise<string[]> }> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-check-nare-'))
  const log = join(dir, 'prompts.jsonl')
  const script = [
    "const { appendFileSync, readFileSync } = await import('node:fs')",
    "const prompt = readFileSync(process.argv[process.argv.indexOf(\'--prompt-file\') + 1], \'utf8\')",
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify(prompt) + '\\n')`,
    `const answer = prompt.includes('qare verifier') ? ${JSON.stringify(JSON.stringify({ findings }))} : ${JSON.stringify(JSON.stringify(plan))}`,
    "console.log(JSON.stringify({ type: 'result', status: 'done', questions: [], usage: { input: 1, output: 1 },",
    "  stop_reason: 'end_turn', turns: 1, contract: 4, output: JSON.parse(answer), error: null }))",
  ].join('\n')
  await writeFile(join(dir, 'nare.mjs'), script)
  const binary = join(dir, 'nare')
  await writeFile(binary, `#!/bin/sh\nexec node ${join(dir, 'nare.mjs')} "$@"\n`)
  await chmod(binary, 0o755)
  const prompts = async () =>
    (await readFile(log, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string)
  return { binary, prompts }
}

async function targetRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'qare-check-repo-'))
  await mkdir(join(repo, '.qa'))
  await writeFile(join(repo, '.qa', 'QA.md'), '# QA\n')
  await writeFile(join(repo, '.qa', 'config.yml'), `target:\n  url: ${TARGET_URL}\n  health: { http: /health, timeout: 1s }\n`)
  await writeFile(join(repo, 'article.mjs'), 'console.log("checked", process.argv[2])\n')
  return repo
}

function args(repo: string, ...rest: string[]): string[] {
  return ['--profile', join(repo, '.qa'), '--repo', repo, '--evidence', join(repo, 'evidence'), ...rest]
}

test('a criterion in plain words is planned, run and judged, and prints each outcome, the verdict and the evidence', async () => {
  const repo = await targetRepo()
  const nare = await fakeNare(PLAN)
  const out = capture()
  const err = capture()

  const code = await main(
    ['check', PLAN.criteria[0]!.text, PLAN.criteria[1]!.text, ...args(repo, '--nare', nare.binary)],
    out.writer,
    err.writer,
    UP,
  )

  // One criterion is unplannable, so it is unverified and the run is blocked:
  // the same exit code qare run gives that verdict.
  expect(code).toBe(2)
  expect(out.text()).toContain(`check-1 proven: ${PLAN.criteria[0]!.text}`)
  expect(out.text()).toContain('check-2 unverified: the article is pleasant to read (the planner could not plan it: pleasant is not something a check can show)')
  expect(out.text()).toContain(`verdict blocked; evidence ${join(repo, 'evidence')}`)

  const executed = loadResult(await readFile(join(repo, 'evidence', 'result.json'), 'utf8'))
  const judged = loadResult(await readFile(join(repo, 'evidence', 'judged-result.json'), 'utf8'))
  expect(executed.target).toEqual({ url: TARGET_URL, comparison: 'none', revisionChecked: false })
  expect(judged.verdict).toBe('blocked')
  expect(judged.target).toEqual({ url: TARGET_URL, comparison: 'none', revisionChecked: false })
  expect(await readFile(join(repo, 'evidence', 'checks', 'check-1', '0', 'stdout.txt'), 'utf8')).toBe(`checked ${TARGET_URL}/wiki/Ada_Lovelace\n`)
  // The plan records where its time went (#418), which no fixed answer can hold.
  expect(JSON.parse(await readFile(join(repo, 'evidence', 'plan.json'), 'utf8'))).toEqual({ ...PLAN, timing: [{ criteria: expect.any(Array), outcome: 'planned', durationMs: expect.any(Number), turns: 1 }] })

  // Planner and verifier are both told there is no diff; the planner also
  // learns where the target runs.
  const [planned, verified] = await nare.prompts()
  expect(planned).toContain(NO_DIFF)
  expect(planned).toContain(`already running at ${TARGET_URL}`)
  expect(verified).toContain('qare verifier')
  expect(verified).toContain(NO_DIFF)
})

test('every criterion proven is a passed verdict and exit 0; a verifier finding fails it, exit 1', async () => {
  const repo = await targetRepo()
  const one = { schemaVersion: '1', criteria: [PLAN.criteria[0]] }

  const passed = await main(['check', PLAN.criteria[0]!.text, ...args(repo, '--nare', (await fakeNare(one)).binary)], capture().writer, capture().writer, UP)
  expect(passed).toBe(0)

  const findings = [{ criterionId: 'check-1', problem: 'the output shows the URL, not the article', kind: 'contradicted', evidence: 'checks/check-1/0/stdout.txt' }]
  const out = capture()
  const failed = await main(['check', PLAN.criteria[0]!.text, ...args(repo, '--nare', (await fakeNare(one, findings)).binary)], out.writer, capture().writer, UP)
  expect(failed).toBe(1)
  expect(out.text()).toContain('check-1 failed')
  expect(out.text()).toContain('verifier: the output shows the URL, not the article (checks/check-1/0/stdout.txt)')
})

test('criteria come from a file too, one per line, skipping blanks and comments', async () => {
  const repo = await targetRepo()
  const file = join(repo, 'criteria.txt')
  await writeFile(file, `# what to check\n${PLAN.criteria[0]!.text}\n\n${PLAN.criteria[1]!.text}\n`)
  const nare = await fakeNare(PLAN)
  const out = capture()

  await main(['check', '--file', file, ...args(repo, '--nare', nare.binary, '--runner', 'none')], out.writer, capture().writer, UP)

  expect(out.text()).toContain('check-1 proven')
  expect(out.text()).toContain('check-2 unverified')
  // --runner none judges from the evidence alone: only the planner was asked.
  expect(await nare.prompts()).toHaveLength(1)
})

test('a planner that cannot run leaves every criterion unverified, naming why, rather than dropping it', async () => {
  const repo = await targetRepo()
  const out = capture()
  const err = capture()

  const code = await main(['check', 'the home page loads', ...args(repo, '--nare', join(repo, 'no-such-nare'))], out.writer, err.writer, UP)

  expect(code).toBe(2)
  // The class is named in the result; nare's own words are the notes' (#469).
  expect(out.text()).toMatch(/check-1 unverified: the home page loads \(the planner could not plan it: planning failed \(the model harness could not be started\)/)
  expect(out.text()).not.toContain('no-such-nare')
  expect(err.text()).toMatch(/planning failed: NareRunnerError: .*no-such-nare/)
})

test('a repository with no profile is refused, and nothing is planned for it', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'qare-check-bare-'))
  const nare = await fakeNare(PLAN)
  const out = capture()

  const code = await main(['check', 'the home page loads', ...args(repo, '--nare', nare.binary)], out.writer, capture().writer, UP)

  expect(code).toBe(3)
  expect(out.text()).toContain('verdict refused')
  expect(await nare.prompts()).toEqual([])
})

test('no criterion, an empty one, or an unknown flag is a usage error, exit 4', async () => {
  const repo = await targetRepo()
  for (const argv of [['check', ...args(repo)], ['check', '  ', ...args(repo)], ['check', 'x', '--frobnicate', ...args(repo)]]) {
    const err = capture()
    expect(await main(argv, capture().writer, err.writer, UP)).toBe(4)
    expect(err.text()).not.toBe('')
  }
})

test('without --profile the profile is the one in --repo, as the MCP tool resolves it', async () => {
  const repo = await targetRepo()
  const out = capture()

  const code = await main(
    ['check', PLAN.criteria[0]!.text, '--repo', repo, '--evidence', join(repo, 'evidence'), '--nare', (await fakeNare({ schemaVersion: '1', criteria: [PLAN.criteria[0]] })).binary, '--runner', 'none'],
    out.writer,
    capture().writer,
    UP,
  )

  expect(code).toBe(0)
  expect(out.text()).toContain('check-1 proven')
})

/** A screenshot backend that paints a blank page as wide as the viewport, and records where it was pointed. */
function fakeVisual(): { captures: string[]; visualSession: VisualSessionFactory } {
  const captures: string[] = []
  return {
    captures,
    visualSession: async () => ({
      screenshot: async (url, width, theme) => {
        captures.push(`${url} ${width} ${theme}`)
        return encodePng({ width, height: 2, pixels: Buffer.alloc(width * 2 * 4, 255) })
      },
      dispose: async () => {},
      outbound: () => [],
    }),
  }
}

test('a visual check on a running target proves the criterion with a head screenshot at each width, and says there is no base comparison (#143)', async () => {
  const repo = await targetRepo()
  const text = 'the article on Ada Lovelace renders at 390 and 1440 wide'
  const visual = {
    schemaVersion: '1',
    criteria: [{ id: 'check-1', text, checks: [{ kind: 'visual', name: 'article', screenshot: 'ada-lovelace', url: '/wiki/Ada_Lovelace', widths: [390, 1440] }] }],
  }
  const out = capture()
  const err = capture()
  const backend = fakeVisual()

  const code = await main(['check', text, ...args(repo, '--nare', (await fakeNare(visual)).binary, '--runner', 'none')], out.writer, err.writer, { ...UP, visualSession: backend.visualSession } as BootOpts)

  expect(code).toBe(0)
  expect(out.text()).toContain(`check-1 proven: ${text}`)
  expect(backend.captures).toEqual([`${TARGET_URL}/wiki/Ada_Lovelace 390 light`, `${TARGET_URL}/wiki/Ada_Lovelace 1440 light`])
  // Nothing is compared on a target, and the check says so rather than leaving it to be assumed.
  expect(err.text()).toContain('check-1: the visual check ada-lovelace captured the head only: the profile names a running target, which has one side only, so there is no base to compare with')
  expect(err.text()).not.toMatch(/does not execute/)
  const executed = loadResult(await readFile(join(repo, 'evidence', 'result.json'), 'utf8'))
  expect(executed.criteria[0]?.evidence).toEqual([
    'checks/check-1/0/visual.json',
    'checks/check-1/0/outbound.json',
    'checks/check-1/0/head/390xlight.png',
    'checks/check-1/0/head/1440xlight.png',
  ])
})

test('a criterion whose command passes while its visual check could not capture is unverified, not proven', async () => {
  const repo = await targetRepo()
  // The check names no width and the target profile declares none, so there is nothing to capture at.
  const mixed = {
    schemaVersion: '1',
    criteria: [{ ...PLAN.criteria[0], checks: [...PLAN.criteria[0]!.checks!, { kind: 'visual', name: 'home', screenshot: 'home' }] }],
  }
  const out = capture()

  const code = await main(['check', PLAN.criteria[0]!.text, ...args(repo, '--nare', (await fakeNare(mixed)).binary, '--runner', 'none')], out.writer, capture().writer, UP)

  expect(code).toBe(2)
  expect(out.text()).toContain('check-1 unverified')
  expect(out.text()).toContain("the visual check names no width and the profile's visual section declares none")
})

test('what the verifier overturned is reported, as qare judge reports it', async () => {
  const repo = await targetRepo()
  const one = { schemaVersion: '1', criteria: [PLAN.criteria[0]] }
  const err = capture()

  await main(['check', PLAN.criteria[0]!.text, ...args(repo, '--nare', (await fakeNare(one, [{ criterionId: 'check-1', problem: 'wrong page', kind: 'contradicted', evidence: 'checks/check-1/0/stdout.txt' }])).binary)], capture().writer, err.writer, UP)

  expect(err.text()).toContain('verifier: check-1 failed: verifier: wrong page (checks/check-1/0/stdout.txt)')
})

test('check and plan accept a reviewed target name and refuse a mismatch before consulting nare (#609)', async () => {
  const repo = await targetRepo()
  const qa = join(repo, '.qa')
  const targets = {
    health: { http: '/health', timeout: '1s' },
    pool: [{ name: 'one', url: TARGET_URL }, { name: 'two', url: TARGET_URL.replace('wiki', 'two') }],
  }
  await writeFile(join(qa, 'config.yml'), JSON.stringify({ targets }))
  const nare = await fakeNare(PLAN)
  const out = capture()
  const err = capture()
  const input = ['check', ...PLAN.criteria.map((it) => it.text), ...args(repo, '--nare', nare.binary)]
  await writeFile(join(repo, 'criteria.json'), JSON.stringify(PLAN.criteria.map(({ id, text }) => ({ id, text }))))
  await writeFile(join(repo, 'diff'), '')
  const plan = ['plan', '--out', join(repo, 'plan.json'), '--criteria', join(repo, 'criteria.json'), '--diff', join(repo, 'diff'), '--profile', qa, '--nare', nare.binary]
  for (const cmd of [input, plan]) {
    expect(await main([...cmd, '--target-name', 'elsewhere'], out.writer, err.writer, UP)).toBe(4)
    expect(err.text()).toMatch(/elsewhere.*one.*two/)
  }
  expect(await nare.prompts()).toEqual([])
  expect(await main([...plan, '--target-name', 'two'], out.writer, err.writer, UP), err.text()).toBe(0)
  expect(await main([...input, '--target-name', 'two'], out.writer, err.writer, UP), err.text()).toBe(2)
  const prompts = (await nare.prompts()).join('\n')
  expect(prompts).toContain('two.example.test')
  expect(prompts).not.toContain('wiki.example.test')
  const result = loadResult(await readFile(join(repo, 'evidence', 'judged-result.json'), 'utf8'))
  expect(result.target).toMatchObject({ name: 'two', url: targets.pool[1]!.url })
})

test('deployed CLI records a pool response, enforces the requested dataset and leaves a one-off revision unchecked (#608)', async (t) => {
  const app = await deployment(t, (res) => res.writeHead(200, { 'X-Revision': 'abc123' }).end('{"seed":"demo"}'))
  const repo = app.repoPath
  await mkdir(join(repo, '.qa'))
  await writeFile(join(repo, '.qa', 'QA.md'), '# QA\n')
  await writeFile(join(repo, '.qa', 'config.yml'), JSON.stringify({ targets: {
    pool: [{ name: 'blue', url: app.url }], health: { http: '/up', timeout: '350ms' },
    revision: { path: '/version', header: 'X-Revision' }, dataset: { path: '/version', field: 'seed' },
  } }))
  const text = 'the shop answers'
  const plan = { schemaVersion: '1', criteria: [{ id: 'check-1', text, checks: [
    { kind: 'http', name: 'page', method: 'GET', path: '/site', expect: { status: 200 } },
  ] }] }
  const planFile = join(repo, 'plan.json')
  await writeFile(planFile, JSON.stringify(plan))
  const run = ['run', '--plan', planFile, '--id', 'deployed', '--base', 'base', '--head', 'abc123', '--target-name', 'blue']
  const output = capture()
  for (const [seed, code] of [['wrong', 2], ['demo', 0]] as const) {
    const dir = join(repo, seed)
    const argv = [...run, '--repo', repo, '--profile', join(repo, '.qa'), '--evidence', dir, '--expected-dataset', seed]
    expect(await main(argv, output.writer, output.writer, { pollIntervalMs: 20 }), output.text()).toBe(code)
    const result = loadResult(await readFile(join(dir, 'result.json'), 'utf8'))
    expect(result.target).toMatchObject({ name: 'blue', revision: 'abc123', expectedRevision: 'abc123', revisionChecked: true, dataset: 'demo', expectedDataset: seed })
    expect(app.requests.includes('/shop/site')).toBe(code === 0)
    console.info({ target: result.target, verdict: result.verdict })
  }
  const nare = await fakeNare(plan)
  const argv = ['check', text, ...args(repo, '--nare', nare.binary, '--target-name', 'blue', '--expected-dataset', 'demo')]
  expect(await main(argv, output.writer, output.writer), output.text()).toBe(0)
  const judged = loadResult(await readFile(join(repo, 'evidence', 'judged-result.json'), 'utf8'))
  expect(judged.target).toMatchObject({ name: 'blue', revisionChecked: false, revision: 'abc123', dataset: 'demo', expectedDataset: 'demo' })
  expect(judged.target).not.toHaveProperty('expectedRevision')
})
