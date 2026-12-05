import { afterEach, expect, test } from 'vitest'
import {
  requestExplorationTool,
  signedInExplorationPage,
  startExplorationBridge,
  startExplorationServer,
  sweepStrings,
  type ExplorationBridge,
  type ExplorationPage,
  type ExplorationServer,
  type SnapshotNode,
} from '../src/index.js'
import { post } from './mcp-post.js'

// Exploring behind a password sign-in (#488): two browsers, one signed in by
// qare and one a visitor's; navigation picks one, and what crosses the
// channel is swept of the password typed into the signed-in one.

const APP = ['http:', '//127.0.0.1:41488'].join('')
const PASSWORD = 'fixture-only-password-7'

function browser(label: string, echo = ''): ExplorationPage & { opened: string[] } {
  const opened: string[] = []
  return {
    opened,
    observe: async () => ({ url: opened.at(-1) ?? `${APP}/`, title: `${label}${echo}` }),
    snapshot: async (): Promise<SnapshotNode> => ({ role: 'document', name: `${label}${echo}`, states: {}, path: `document "${label}${echo}"`, children: [] }),
    navigate: async (target) => void opened.push(target),
    capture: async () => Buffer.from(label),
  }
}

const servers: ExplorationServer[] = []
const bridges: ExplorationBridge[] = []
afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.close()
  for (const server of servers.splice(0)) await server.close()
})

test('navigation goes to the signed-in browser unless it asks to be signed out, and observe says which (#488)', async () => {
  const visitor = browser('visitor')
  const member = browser('member')
  const page = signedInExplorationPage(visitor, member, [PASSWORD])
  expect(await page.observe()).toMatchObject({ signedIn: true, title: 'member' })
  await page.navigate(`${APP}/signin`, { signedOut: true })
  expect(visitor.opened).toEqual([`${APP}/signin`])
  expect(await page.observe()).toMatchObject({ signedIn: false, title: 'visitor' })
  expect((await page.snapshot()).name).toBe('visitor')
  await page.navigate(`${APP}/exports`)
  expect(member.opened).toEqual([`${APP}/exports`])
  expect((await page.snapshot()).name).toBe('member')
})

test('every string the signed-in browser answers with is swept of the password (#488)', async () => {
  const page = signedInExplorationPage(browser('visitor'), browser('member', ` ${PASSWORD}`), [PASSWORD])
  expect(JSON.stringify(await page.observe())).not.toContain(PASSWORD)
  const snapshot = await page.snapshot()
  expect(snapshot.name).toBe('member [REDACTED]')
  expect(snapshot.path).toBe('document "member [REDACTED]"')
  expect(sweepStrings({ a: [PASSWORD, 1, null] }, [PASSWORD, ''])).toEqual({ a: ['[REDACTED]', 1, null] })
  expect(sweepStrings('kept', [])).toBe('kept')
})

test('the channel carries signedOut across, and refuses one that is not true or false (#488)', async () => {
  const visitor = browser('visitor')
  const member = browser('member')
  const server = await startExplorationServer(signedInExplorationPage(visitor, member, [PASSWORD]))
  servers.push(server)
  expect(await requestExplorationTool(server.url, 'navigate', { url: `${APP}/signin`, signedOut: true })).toEqual({ url: `${APP}/signin`, signedOut: true })
  expect(visitor.opened).toEqual([`${APP}/signin`])
  await requestExplorationTool(server.url, 'navigate', { url: `${APP}/exports` })
  expect(member.opened).toEqual([`${APP}/exports`])
  const refused = await post(`${server.url}/navigate`, { url: `${APP}/x`, signedOut: 'yes' })
  expect(refused.status).toBe(400)
})

test('the bridge offers signedOut on navigate, hands it on, and passes on which browser a page is in (#488)', async () => {
  const visitor = browser('visitor')
  const member = browser('member')
  const server = await startExplorationServer(signedInExplorationPage(visitor, member, [PASSWORD]))
  servers.push(server)
  const bridge = await startExplorationBridge(server.url)
  bridges.push(bridge)
  const rpc = async (id: number, method: string, params?: unknown): Promise<unknown> => JSON.parse((await post(bridge.url, { jsonrpc: '2.0', id, method, params })).body)
  const listed = (await rpc(1, 'tools/list')) as { result: { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] } }
  expect(Object.keys(listed.result.tools.find((tool) => tool.name === 'navigate')?.inputSchema.properties ?? {})).toEqual(['url', 'signedOut'])
  const navigated = (await rpc(2, 'tools/call', { name: 'navigate', arguments: { url: '/signin', signedOut: true } })) as {
    result: { content: { text: string }[] }
  }
  expect(navigated.result.content[0]?.text).toContain('"signedOut":true')
  expect(visitor.opened).toEqual([`${APP}/signin`])
  const observed = (await rpc(3, 'tools/call', { name: 'observe', arguments: {} })) as { result: { content: { text: string }[] } }
  expect(observed.result.content[0]?.text).toContain('"signedIn":false')
})

test('a refusal from the signed-in browser is swept too, and a capture comes back as the pixels it was (#488)', async () => {
  const member = browser('member')
  member.snapshot = async () => {
    throw new Error(`the page at /x?pw=${PASSWORD} did not answer`)
  }
  const page = signedInExplorationPage(browser('visitor'), member, [PASSWORD])
  await expect(page.snapshot()).rejects.toThrow('/x?pw=[REDACTED] did not answer')
  expect((await page.capture()).toString()).toBe('member')
})
