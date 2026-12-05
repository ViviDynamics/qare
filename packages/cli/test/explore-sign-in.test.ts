import { chmod, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { callExplorationTool, type FlowPage, type SnapshotNode } from '@qare/core'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'
import { exploreCommand, type ExploreSession } from '../src/explore.js'

// Exploring an app behind a password sign-in (#488). The serve side signs a
// browser in itself, with the login role the profile names, so the planner
// is shown pages only a signed-in user reaches; a second browser stays
// signed out for the sign-in form. The fixture's password never crosses the
// channel, and never reaches the prompt, the plan or the logs.

const FIXTURE = fileURLToPath(new URL('../../core/fixtures/qa-valid/.qa', import.meta.url))
const NARE = fileURLToPath(new URL('./fixtures/fake-nare-explore.mjs', import.meta.url))
const APP = ['http:', '//127.0.0.1:41488'].join('')
const EMAIL = 'admin@qa.example'
const PASSWORD = 'fixture-only-password-7'

const EMAIL_AT = 'document/main/textbox "Email"'
const PASSWORD_AT = 'document/main/textbox "Password"'
const SIGN_IN_AT = 'document/main/button "Sign in"'
const EXPORT_AT = 'document/main/button "Export my tasks"'

function capture(): { text: () => string; writer: Writer } {
  const lines: string[] = []
  return { text: () => lines.join(''), writer: { write: (chunk) => lines.push(chunk) } }
}

function node(role: string, name: string, path: string, children: SnapshotNode[] = []): SnapshotNode {
  return { role, name, states: {}, path, children }
}

interface BrowserState {
  at: string
  signedIn: boolean
  disposed: boolean
  signIns: string[]
}

/**
 * A small app with a password sign-in, as each of the serve side's browsers
 * meets it: /exports sends a visitor to the sign-in form, and the signed-in
 * page echoes the password back, as a careless app might, so the sweep is
 * held to it.
 */
function passwordApp(password = PASSWORD): { session: () => Promise<ExploreSession>; browsers: BrowserState[] } {
  const browsers: BrowserState[] = []
  const session = async (): Promise<ExploreSession> => {
    const state: BrowserState = { at: '', signedIn: false, disposed: false, signIns: [] }
    browsers.push(state)
    const open = (target: string): void => {
      const url = new URL(target)
      if (url.pathname === '/exports' && !state.signedIn) state.at = `${APP}/signin?next=%2Fexports`
      else if (url.pathname === '/signin' && state.signedIn) state.at = `${APP}/tasks`
      else state.at = url.href
    }
    const tree = (): SnapshotNode => {
      const path = new URL(state.at).pathname
      if (path === '/signin')
        return node('document', 'Sign in', 'document', [
          node('main', '', 'document/main', [node('textbox', 'Email', EMAIL_AT), node('textbox', 'Password', PASSWORD_AT), node('button', 'Sign in', SIGN_IN_AT)]),
        ])
      if (path === '/exports' && state.signedIn)
        return node('document', 'Exports', 'document', [
          node('main', '', 'document/main', [
            node('button', 'Export my tasks', EXPORT_AT),
            node('text', `Signed in as ${EMAIL} with ${password}`, `document/main/text "Signed in as ${EMAIL} with ${password}"`),
          ]),
        ])
      return node('document', 'Home', 'document', [node('link', 'Sign in', 'document/link "Sign in"')])
    }
    const page: FlowPage = {
      open: async (target) => open(target),
      click: async () => {},
      type: async () => {},
      choose: async () => {},
      waitFor: async () => {},
      assertText: async () => {},
      assertElement: async () => {},
      screenshot: async () => {},
      observe: async () => ({ url: state.at, title: state.signedIn ? `Taskboard for ${password}` : 'Taskboard' }),
      snapshot: async () => tree(),
      passwordSignIn: async (account) => {
        state.signIns.push(account.identifier)
        if (account.password !== PASSWORD) return { signedIn: false, reason: 'the sign-in form on /signin still showed a password field once submitted' }
        state.signedIn = true
        open(`${APP}/tasks`)
        return { signedIn: true, at: '/tasks' }
      },
    }
    return { page, dispose: async () => void (state.disposed = true) }
  }
  return { session, browsers }
}

/** The fixture profile with a password sign-in for its admin role, and a QA.md that gives the password, as many do. */
async function profileWithLogin(fixture = `admin:\n  email: ${EMAIL}\n  password: ${PASSWORD}\n`): Promise<string> {
  const dir = join(await mkdtemp(join(tmpdir(), 'qare-explore-sign-in-')), '.qa')
  await cp(FIXTURE, dir, { recursive: true })
  await mkdir(join(dir, 'fixtures'), { recursive: true })
  await writeFile(join(dir, 'fixtures', 'users.yml'), fixture)
  const config = await readFile(join(dir, 'config.yml'), 'utf8')
  await writeFile(join(dir, 'config.yml'), `${config}\nflavour: web\nexplore: base\n`)
  await writeFile(join(dir, 'QA.md'), `# QA\n\nOpen /signin, type ${EMAIL} and ${PASSWORD}, and click "Sign in". /exports has the button "Export my tasks".\n`)
  return dir
}

async function serve(profile: string, app: ReturnType<typeof passwordApp>): Promise<{ endpoint: string; ready: Record<string, unknown>; out: ReturnType<typeof capture>; err: ReturnType<typeof capture>; stop: () => Promise<number> }> {
  let release: () => void = () => {}
  const stopped = new Promise<void>((resolve) => (release = resolve))
  const ready = join(await mkdtemp(join(tmpdir(), 'qare-explore-ready-')), 'serve.json')
  const out = capture()
  const err = capture()
  const serving = exploreCommand(['serve', '--app', APP, '--port', '0', '--ready', ready, '--profile', profile], out.writer, err.writer, { session: app.session, stopped })
  for (let tries = 0; !existsSync(ready) && tries < 300; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  if (!existsSync(ready)) throw new Error(`serve never wrote its ready file: ${err.text()}`)
  const text = await readFile(ready, 'utf8')
  const parsed = JSON.parse(text) as Record<string, unknown>
  return {
    endpoint: parsed.endpoint as string,
    ready: { ...parsed, text },
    out,
    err,
    stop: async () => {
      release()
      return serving
    },
  }
}

test('with app.login naming a role with an email and a password, the planner is shown a page only a signed-in user reaches (#488)', async () => {
  const app = passwordApp()
  const served = await serve(await profileWithLogin(), app)
  try {
    expect(served.ready.signedIn).toBe('admin')
    // Signed in by default: /exports shows its button instead of the sign-in form.
    expect(await callExplorationTool(served.endpoint, 'observe')).toContain('"signedIn":true')
    await callExplorationTool(served.endpoint, 'navigate', { url: `${APP}/exports` })
    const exports = await callExplorationTool(served.endpoint, 'snapshot')
    expect(exports).toContain('Export my tasks')
    // A visitor's browser still shows the sign-in form, which a flow types into.
    await callExplorationTool(served.endpoint, 'navigate', { url: `${APP}/signin`, signedOut: true })
    const signIn = await callExplorationTool(served.endpoint, 'snapshot')
    expect(signIn).toContain(PASSWORD_AT.replace(/"/g, '\\"'))
    expect(await callExplorationTool(served.endpoint, 'observe')).toContain('"signedIn":false')
    // qare signed the second browser in itself, with the fixture's email.
    expect(app.browsers).toHaveLength(2)
    expect(app.browsers[1]?.signIns).toEqual([EMAIL])
    expect(served.out.text()).toContain('signed in through the app\'s password form as the login role admin')
  } finally {
    expect(await served.stop()).toBe(0)
  }
  expect(app.browsers.every((browser) => browser.disposed)).toBe(true)
})

test('the fixture password never crosses the channel, and is in neither the ready file nor the serve log (#488)', async () => {
  const app = passwordApp()
  const served = await serve(await profileWithLogin(), app)
  const answers: string[] = []
  try {
    answers.push(await callExplorationTool(served.endpoint, 'observe'))
    await callExplorationTool(served.endpoint, 'navigate', { url: `${APP}/exports` })
    answers.push(await callExplorationTool(served.endpoint, 'snapshot'), await callExplorationTool(served.endpoint, 'observe'))
  } finally {
    await served.stop()
  }
  // The page echoed it back, and the sweep took it out of every answer.
  expect(answers.join('\n')).toContain('[REDACTED]')
  for (const text of [...answers, served.ready.text as string, served.out.text(), served.err.text()]) expect(text).not.toContain(PASSWORD)
})

test('a fixture that gives the role no password signs nothing in: the planner explores signed out, and the ready file says why (#488)', async () => {
  const app = passwordApp()
  const served = await serve(await profileWithLogin(`admin:\n  email: ${EMAIL}\n`), app)
  try {
    expect(served.ready.notSignedIn).toContain('gives the role admin no password')
    expect(app.browsers).toHaveLength(1)
    await callExplorationTool(served.endpoint, 'navigate', { url: `${APP}/exports` })
    expect(await callExplorationTool(served.endpoint, 'observe')).toContain('/signin?next=%2Fexports')
  } finally {
    await served.stop()
  }
})

test('a sign-in that fails leaves the planner exploring signed out, saying why without the password (#488)', async () => {
  const app = passwordApp()
  const wrong = `admin:\n  email: ${EMAIL}\n  password: not-the-${PASSWORD}\n`
  const served = await serve(await profileWithLogin(wrong), app)
  try {
    expect(served.ready.notSignedIn).toContain('still showed a password field')
    expect(served.out.text()).toContain('not signed in, so the planner explores signed out')
    await callExplorationTool(served.endpoint, 'navigate', { url: `${APP}/exports` })
    expect(await callExplorationTool(served.endpoint, 'observe')).toContain('/signin?next=%2Fexports')
  } finally {
    await served.stop()
  }
  expect(served.ready.text).not.toContain(`not-the-${PASSWORD}`)
  expect(served.out.text()).not.toContain(`not-the-${PASSWORD}`)
})

const CRITERION = { id: 'c1', text: 'Clicking "Export my tasks" on the Exports page, signed in as the admin, queues an export' }

function signInAndExport(): unknown {
  return {
    schemaVersion: '1',
    criteria: [
      {
        ...CRITERION,
        checks: [
          {
            kind: 'flow',
            name: 'sign in and export',
            actions: [
              { action: 'open', url: '/signin' },
              { action: 'type', element: { role: 'textbox', name: 'Email', at: EMAIL_AT, page: '/signin' }, value: EMAIL },
              { action: 'password', element: { role: 'textbox', name: 'Password', at: PASSWORD_AT, page: '/signin' } },
              { action: 'click', element: { role: 'button', name: 'Sign in', at: SIGN_IN_AT, page: '/signin' } },
              { action: 'open', url: '/exports' },
              { action: 'click', element: { role: 'button', name: 'Export my tasks', at: EXPORT_AT, page: '/exports' } },
              { action: 'assertText', text: 'Export queued' },
            ],
          },
        ],
      },
    ],
  }
}

test('a flow that signs in through the password form and acts on a signed-in page is kept, with each element\'s page and path, and the password reaches neither the prompt nor the plan (#488)', async () => {
  const app = passwordApp()
  const profile = await profileWithLogin()
  const served = await serve(profile, app)
  const dir = await mkdtemp(join(tmpdir(), 'qare-plan-sign-in-'))
  const seenPath = join(dir, 'seen.json')
  const outPath = join(dir, 'plan.json')
  await writeFile(join(dir, 'criteria.json'), JSON.stringify([CRITERION]))
  await writeFile(join(dir, 'change.diff'), `diff --git a/.qa/QA.md b/.qa/QA.md\n+type ${PASSWORD}\n`)
  const calls = [
    ['navigate', { url: '/signin', signedOut: true }],
    ['snapshot', {}],
    ['navigate', { url: '/exports' }],
    ['snapshot', {}],
  ]
  const binary = join(dir, 'nare')
  await writeFile(binary, `#!/bin/sh\nFAKE_NARE_CALLS='${JSON.stringify(calls)}' exec node ${NARE} ${seenPath} '${JSON.stringify(signInAndExport())}' "$@"\n`)
  await chmod(binary, 0o755)
  const out = capture()
  const err = capture()
  try {
    const code = await main(
      ['plan', '--criteria', join(dir, 'criteria.json'), '--diff', join(dir, 'change.diff'), '--out', outPath, '--nare', binary, '--profile', profile, '--explore', served.endpoint],
      out.writer,
      err.writer,
    )
    expect(code, err.text()).toBe(0)
  } finally {
    await served.stop()
  }
  const written = await readFile(outPath, 'utf8')
  const plan = JSON.parse(written) as { criteria: { unplannable?: string; checks?: { actions: { action: string; element?: unknown }[] }[] }[] }
  expect(plan.criteria[0]?.unplannable).toBeUndefined()
  const actions = plan.criteria[0]?.checks?.[0]?.actions ?? []
  expect(actions[2]).toEqual({ action: 'password', element: { role: 'textbox', name: 'Password', at: PASSWORD_AT, page: '/signin' } })
  expect(actions[5]?.element).toEqual({ role: 'button', name: 'Export my tasks', at: EXPORT_AT, page: '/exports' })
  expect(out.text()).toContain('explored signed in as the login role admin')

  const seen = JSON.parse(await readFile(seenPath, 'utf8')) as { prompt?: string; calls: { result: unknown }[] }
  // The prompt offers the password action and says how the explored browser is signed in.
  expect(seen.prompt).toContain('A password action types the password of the profile\'s login role, admin')
  expect(seen.prompt).toContain('signed in as the profile\'s login role, admin')
  // QA.md and the diff both carried the password; neither reached the model.
  expect(seen.prompt).toContain(EMAIL)
  for (const text of [seen.prompt ?? '', JSON.stringify(seen.calls), written, out.text(), err.text()]) expect(text).not.toContain(PASSWORD)
})
