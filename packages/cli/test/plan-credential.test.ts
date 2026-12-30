import { chmod, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, vi } from 'vitest'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

// #492: the login role's API credential, read from the profile's fixture. The
// planner is told it may ask for it by name; the token reaches neither the
// prompt nor the plan, though QA.md and the diff both carry it.

const FIXTURE = fileURLToPath(new URL('../../core/fixtures/qa-valid/.qa', import.meta.url))
const NARE = fileURLToPath(new URL('./fixtures/fake-nare-explore.mjs', import.meta.url))
const TOKEN = 'tok-fixture-only-492'
const CRITERION = { id: 'c1', text: "POST /api/tasks with the admin's token and a date of 2026-02-30 answers 422" }

function capture(): { text: () => string; writer: Writer } {
  const lines: string[] = []
  return { text: () => lines.join(''), writer: { write: (chunk) => lines.push(chunk) } }
}

test('the planner is offered the login credential by name, and the token reaches neither the prompt nor the plan (#492)', async () => {
  const profile = join(await mkdtemp(join(tmpdir(), 'qare-plan-credential-')), '.qa')
  await cp(FIXTURE, profile, { recursive: true })
  await mkdir(join(profile, 'fixtures'), { recursive: true })
  await writeFile(join(profile, 'fixtures', 'users.yml'), `admin:\n  email: admin@qa.example\n  password: fixture-only-password-7\n  api_token: ${TOKEN}\n`)
  await writeFile(join(profile, 'QA.md'), `# QA\n\nThe API takes \`Authorization: Bearer ${TOKEN}\` for the admin.\n`)
  const dir = await mkdtemp(join(tmpdir(), 'qare-plan-credential-run-'))
  const seenPath = join(dir, 'seen.json')
  const outPath = join(dir, 'plan.json')
  await writeFile(join(dir, 'criteria.json'), JSON.stringify([CRITERION]))
  await writeFile(join(dir, 'change.diff'), `diff --git a/test/api.test.js b/test/api.test.js\n+const token = '${TOKEN}'\n`)
  const plan = {
    schemaVersion: '1',
    criteria: [
      {
        ...CRITERION,
        checks: [
          {
            kind: 'http',
            name: 'an impossible date is refused',
            method: 'POST',
            path: '/api/tasks',
            headers: { 'content-type': 'application/json' },
            body: '{"title":"Pay rent","due_on":"2026-02-30"}',
            credential: 'login',
            expect: { status: 422 },
          },
        ],
      },
    ],
  }
  const binary = join(dir, 'nare')
  await writeFile(join(dir, 'answer.json'), JSON.stringify(plan))
  await writeFile(binary, `#!/bin/sh\nexec node ${NARE} ${seenPath} "$(cat ${join(dir, 'answer.json')})" "$@"\n`)
  await chmod(binary, 0o755)
  const out = capture()
  const err = capture()

  const code = await main(['plan', '--criteria', join(dir, 'criteria.json'), '--diff', join(dir, 'change.diff'), '--out', outPath, '--nare', binary, '--profile', profile], out.writer, err.writer)

  expect(code, err.text()).toBe(0)
  const written = await readFile(outPath, 'utf8')
  expect(JSON.parse(written)).toMatchObject({ criteria: [{ checks: [{ kind: 'http', credential: 'login' }] }] })
  const seen = JSON.parse(await readFile(seenPath, 'utf8')) as { prompt?: string }
  expect(seen.prompt).toContain("the API credential of the profile's login role, admin")
  expect(seen.prompt).toContain('"credential":"login"')
  for (const text of [seen.prompt ?? '', written, out.text(), err.text()]) expect(text).not.toContain(TOKEN)
})

test('a target offers the public role and identifier but passes no fixture inputs to Nare', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qare-deployed-role-'))
  const profile = join(dir, '.qa')
  await mkdir(profile)
  const login = {
    role: 'editor', identifier: 'test-editor', password: { ref: 'QARE_FIXTURE_UX_PASSWORD' },
    apiToken: { ref: 'QARE_FIXTURE_UX_TOKEN' }, apiHeader: 'X-Shop-Access',
  }
  const target = { url: ['https:', '//shop.example.test'].join(''), health: { http: '/up', timeout: '1s' }, login }
  await writeFile(join(profile, 'QA.md'), 'Sign in to read orders.')
  await writeFile(join(profile, 'config.yml'), JSON.stringify({ target, flavour: 'web' }))
  await writeFile(join(dir, 'criteria.json'), JSON.stringify([CRITERION]))
  await writeFile(join(dir, 'change.diff'), 'diff --git a/orders b/orders\n')
  const seen = join(dir, 'seen.json')
  const out = join(dir, 'plan.json')
  const plan = { schemaVersion: '1', criteria: [{ ...CRITERION, checks: [
    { kind: 'http', name: 'orders', method: 'GET', path: '/orders', credential: 'login', expect: { status: 200 } },
  ] }] }
  const binary = join(dir, 'nare')
  const env = join(dir, 'inherited')
  const answer = join(dir, 'answer.json')
  await writeFile(answer, JSON.stringify(plan))
  await writeFile(binary, `#!/bin/sh
env | grep '^QARE_\\(FIXTURE_\\|TARGET_FIXTURES=\\)' > "${env}"
exec node "${NARE}" "${seen}" "$(cat "${answer}")" "$@"\n`)
  await chmod(binary, 0o755)
  vi.stubEnv('QARE_FIXTURE_UX_PASSWORD', 'test-reading-orders')
  vi.stubEnv('QARE_TARGET_FIXTURES', JSON.stringify({ QARE_FIXTURE_UX_TOKEN: TOKEN }))
  t.onTestFinished(() => vi.unstubAllEnvs())
  const err = capture()
  const status = await main(['plan', '--criteria', join(dir, 'criteria.json'), '--diff', join(dir, 'change.diff'), '--out', out, '--nare', binary, '--profile', profile], capture().writer, err.writer)
  expect(status, err.text()).toBe(0)
  expect(await readFile(env, 'utf8')).toBe('')
  const prompt = JSON.parse(await readFile(seen, 'utf8')).prompt as string
  expect(prompt).toContain("the profile's login role, editor")
  expect(prompt).toContain('test-editor')
  expect(prompt).toContain('X-Shop-Access')
  expect(prompt).not.toContain('QARE_FIXTURE_')
  expect(await readFile(out, 'utf8')).toContain('"login"')
})
