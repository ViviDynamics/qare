import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { callExplorationTool, type FlowPage, type SnapshotNode } from '@qare/core'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

const FIXTURE = fileURLToPath(new URL('../../core/fixtures/qa-valid/.qa', import.meta.url))
const url = (rest: string): string => ['http:', '//', rest].join('')

function capture(): { text: () => string; writer: Writer } {
  const lines: string[] = []
  return { text: () => lines.join(''), writer: { write: (chunk) => lines.push(chunk) } }
}

/** The fixture profile, booted by compose, with extra lines appended to its config. */
async function profile(extra: string, runPort = false): Promise<{ repo: string; dir: string }> {
  const repo = await mkdtemp(join(tmpdir(), 'qare-explore-'))
  const dir = join(repo, '.qa')
  await cp(FIXTURE, dir, { recursive: true })
  // A seed the test can run: the fixture's own names a Rails task.
  let config = (await readFile(join(dir, 'config.yml'), 'utf8')).replace('bin/rails db:seed:qa', 'true')
  if (runPort) config = config.replace('localhost:3000/up', 'localhost:{{run.app_port}}/up')
  await writeFile(join(dir, 'config.yml'), `${config}\n${extra}\n`)
  return { repo, dir }
}

const IMAGE = 'ghcr.io/vividynamics/qare-web:2026.12.9'
type Answer = { code: number; stdout: string; stderr: string }

/**
 * Compose and the daemon as a contained boot meets them (#382, #485): the
 * stack reads as one service publishing the app's port, the resolver says
 * where it answers, and the daemon gives every service an address on the
 * contained network. `config` replaces what the stack reads as.
 */
function composeRecorder(up = 0, config?: object): {
  calls: string[][]
  probed: string[]
  boot: { runCompose: (args: string[]) => Promise<Answer>; runDocker: (args: string[]) => Promise<Answer>; probe: (url: string) => Promise<{ ok: boolean }>; pollIntervalMs: number; egressImage: string }
} {
  const calls: string[][] = []
  const probed: string[] = []
  const stack = config ?? { services: { admin: { networks: { default: null }, ports: [{ target: 3000, published: '41377', host_ip: '127.0.0.1', protocol: 'tcp' }] } } }
  let project = ''
  return {
    calls,
    probed,
    boot: {
      runCompose: async (args) => {
        calls.push(args)
        project = args[1] ?? project
        if (args.includes('config')) return { code: 0, stdout: JSON.stringify(stack), stderr: '' }
        if (args.includes('logs')) return { code: 0, stdout: '{"event":"ready","address":"192.0.2.2","port":53}\n', stderr: '' }
        const failing = up !== 0 && args.includes('--wait')
        return { code: failing ? up : 0, stdout: '', stderr: failing ? 'port is already allocated' : '' }
      },
      runDocker: async (args) => {
        if (args[0] === 'ps') return { code: 0, stdout: 'id-admin', stderr: '' }
        const labels = { 'com.docker.compose.project': project, 'com.docker.compose.service': 'admin' }
        return { code: 0, stdout: JSON.stringify([{ Config: { Labels: labels }, NetworkSettings: { Networks: { [`${project}_qare-contained`]: { IPAddress: '198.18.0.4' } } } }]), stderr: '' }
      },
      probe: async (target) => {
        probed.push(target)
        return { ok: true }
      },
      pollIntervalMs: 1,
      egressImage: IMAGE,
    },
  }
}

test('explore boot brings the base app up from the base tree, seeds it and says where it answers (#377)', async () => {
  // base.image is named, and still not used: exploration builds the base tree.
  // The health check names the run's port by name, as examples/compose-app's does.
  const { repo, dir } = await profile('flavour: web\nexplore: base\nbase: { image: "ghcr.io/example/app:{base}" }', true)
  const out = join(repo, 'explore-out')
  const compose = composeRecorder()
  const said = capture()
  const code = await main(['explore', 'boot', '--profile', dir, '--repo', repo, '--out', out], said.writer, capture().writer, compose.boot)
  expect(code, said.text()).toBe(0)
  const app = JSON.parse(await readFile(join(out, 'app.json'), 'utf8')) as { origin: string; project: string }
  const isolation = JSON.parse(await readFile(join(out, 'isolation.json'), 'utf8')) as { project: string; port: number }
  // The health check's fixed port is pinned to the one the boot allocated.
  expect(app.origin).toBe(url(`localhost:${isolation.port}`))
  // The boot proves the app on the run's own port, with the run's values filled in.
  expect(compose.probed.length).toBeGreaterThan(0)
  expect(new Set(compose.probed)).toEqual(new Set([url(`localhost:${isolation.port}/up`)]))
  expect(app.project).toBe(isolation.project)
  expect(compose.calls.every((args) => args.includes(isolation.project))).toBe(true)
  // No override stands an image in for the base tree's build.
  expect(compose.calls.flat().some((arg) => arg.includes('base-image'))).toBe(false)
  expect(said.text()).toContain(isolation.project)
})

test('explore boot boots the base app contained, and says so where the steps after it read (#485)', async () => {
  const { repo, dir } = await profile('flavour: web\nexplore: base', true)
  const out = join(repo, 'explore-out')
  const compose = composeRecorder()
  const said = capture()
  expect(await main(['explore', 'boot', '--profile', dir, '--repo', repo, '--out', out], said.writer, capture().writer, compose.boot)).toBe(0)
  // The resolver ran before the app did, and the relay carries the app's port.
  const order = compose.calls.map((args) => args.join(' '))
  expect(order.findIndex((line) => line.includes('qare-egress-dns'))).toBeLessThan(order.findIndex((line) => line.includes('--wait')))
  expect(order.some((line) => line.includes('qare-egress-relay'))).toBe(true)
  expect(JSON.parse(await readFile(join(out, 'app.json'), 'utf8'))).toMatchObject({ contained: true })
  expect(said.text()).toContain('contained')
  expect(existsSync(join(out, 'skipped.json'))).toBe(false)
})

test('explore boot never boots a base app it cannot contain: it exits 3, says why in skipped.json, and leaves nothing up (#485)', async () => {
  // No image to run the resolver from: refused before anything is built.
  const before = process.env.QARE_IMAGE_REF
  delete process.env.QARE_IMAGE_REF
  try {
    const { repo, dir } = await profile('flavour: web\nexplore: base', true)
    const out = join(repo, 'out')
    const compose = composeRecorder()
    const err = capture()
    const code = await main(['explore', 'boot', '--profile', dir, '--repo', repo, '--out', out], capture().writer, err.writer, { ...compose.boot, egressImage: undefined })
    expect(code).toBe(3)
    expect(compose.calls).toEqual([])
    expect(existsSync(join(out, 'app.json'))).toBe(false)
    const skipped = JSON.parse(await readFile(join(out, 'skipped.json'), 'utf8')) as { reason: string }
    expect(skipped.reason).toContain('QARE_IMAGE_REF')
    expect(err.text()).toContain('could not be contained')
    expect(err.text()).toContain('not explored')
    // The project is still named, so the teardown reaps whatever a build left.
    expect(existsSync(join(out, 'isolation.json'))).toBe(true)
  } finally {
    if (before !== undefined) process.env.QARE_IMAGE_REF = before
  }

  // A stack no network can hold: read, refused, never brought up.
  const { repo, dir } = await profile('flavour: web\nexplore: base', true)
  const out = join(repo, 'out')
  const compose = composeRecorder(0, { services: { admin: { network_mode: 'host' } } })
  expect(await main(['explore', 'boot', '--profile', dir, '--repo', repo, '--out', out], capture().writer, capture().writer, compose.boot)).toBe(3)
  expect(compose.calls.some((args) => args.includes('up'))).toBe(false)
  expect(existsSync(join(out, 'app.json'))).toBe(false)
  expect((JSON.parse(await readFile(join(out, 'skipped.json'), 'utf8')) as { reason: string }).reason).toBe('the service admin runs with network_mode host, which no network of the stack can contain')
})

test('a caller cannot turn the explore boot\'s containment off (#485)', async () => {
  const { repo, dir } = await profile('flavour: web\nexplore: base', true)
  const compose = composeRecorder(0, { services: { admin: { network_mode: 'host' } } })
  const boot = { ...compose.boot, requireContainment: false }
  expect(await main(['explore', 'boot', '--profile', dir, '--repo', repo, '--out', join(repo, 'out')], capture().writer, capture().writer, boot)).toBe(3)
})

test('explore boot refuses a profile that does not explore, and boots nothing (#377)', async () => {
  const { repo, dir } = await profile('flavour: web')
  const compose = composeRecorder()
  const err = capture()
  const code = await main(['explore', 'boot', '--profile', dir, '--out', join(repo, 'out')], capture().writer, err.writer, compose.boot)
  expect(code).toBe(1)
  expect(err.text()).toContain('does not explore')
  expect(compose.calls).toEqual([])
})

test('a base app that does not come up stops exploration by name, and leaves its project to reap (#377)', async () => {
  const { repo, dir } = await profile('flavour: web\nexplore: base')
  const out = join(repo, 'out')
  const err = capture()
  const code = await main(['explore', 'boot', '--profile', dir, '--out', out], capture().writer, err.writer, composeRecorder(1).boot)
  expect(code).toBe(1)
  expect(err.text()).toContain('did not come up for exploration')
  expect(existsSync(join(out, 'isolation.json'))).toBe(true)
  expect(existsSync(join(out, 'app.json'))).toBe(false)
  expect(await readFile(join(out, 'explore-boot.log'), 'utf8')).toContain('port is already allocated')
})

test('explore serve drives the page on the app and serves the channel until it is stopped (#377)', async () => {
  const opened: string[] = []
  let disposed = false
  const tree: SnapshotNode = { role: 'document', states: {}, path: 'document', children: [] }
  const page: FlowPage = {
    open: async (target) => void opened.push(target),
    click: async () => {},
    type: async () => {},
    choose: async () => {},
    waitFor: async () => {},
    assertText: async () => {},
    assertElement: async () => {},
    screenshot: async () => {},
    observe: async () => ({ url: opened.at(-1) ?? '', title: 'App' }),
    snapshot: async () => tree,
  }
  let stop: () => void = () => {}
  const stopped = new Promise<void>((resolve) => (stop = resolve))
  const dir = await mkdtemp(join(tmpdir(), 'qare-explore-serve-'))
  const ready = join(dir, 'ready.json')
  const { exploreCommand } = await import('../src/explore.js')
  const app = url('127.0.0.1:41377')
  const serving = exploreCommand(['serve', '--app', app, '--port', '0', '--ready', ready], capture().writer, capture().writer, {
    session: async () => ({ page, dispose: async () => void (disposed = true) }),
    stopped,
  })
  for (let tries = 0; !existsSync(ready) && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  const { endpoint } = JSON.parse(await readFile(ready, 'utf8')) as { endpoint: string }
  // The page already stands on the app when the channel first answers.
  expect(opened).toEqual([`${app}/`])
  expect(await callExplorationTool(endpoint, 'observe')).toContain(`${app}/`)
  await expect(callExplorationTool(endpoint, 'navigate', { url: url('169.254.169.254/') })).rejects.toThrow(/stays on the app/)
  stop()
  expect(await serving).toBe(0)
  expect(disposed).toBe(true)
})

/** A target profile (#122) with the extra lines appended. */
async function targetProfile(extra: string): Promise<{ repo: string; dir: string }> {
  const repo = await mkdtemp(join(tmpdir(), 'qare-explore-target-'))
  const dir = join(repo, '.qa')
  await mkdir(dir)
  await writeFile(join(dir, 'QA.md'), '# QA\n')
  await writeFile(
    join(dir, 'config.yml'),
    ['target:', `  url: ${['https:', '//en.wikipedia.org'].join('')}`, '  health: { http: /wiki/Main_Page, timeout: 30s }', '  hosts: ["*.wikimedia.org"]', 'flavour: web', extra, ''].join('\n'),
  )
  return { repo, dir }
}

test('explore boot on a target profile boots nothing: it names the target and the hosts its page may be shown on (#464)', async () => {
  const { repo, dir } = await targetProfile('explore: target')
  const out = join(repo, 'explore-out')
  const compose = composeRecorder()
  const said = capture()
  const code = await main(['explore', 'boot', '--profile', dir, '--out', out], said.writer, capture().writer, compose.boot)
  expect(code, said.text()).toBe(0)
  expect(JSON.parse(await readFile(join(out, 'app.json'), 'utf8'))).toEqual({
    origin: ['https:', '//en.wikipedia.org'].join(''),
    url: ['https:', '//en.wikipedia.org/'].join(''),
    hosts: ['en.wikipedia.org', '*.wikimedia.org'],
  })
  // Nothing was booted, so there is no project to reap.
  expect(compose.calls).toEqual([])
  expect(compose.probed).toEqual([])
  expect(existsSync(join(out, 'isolation.json'))).toBe(false)
  expect(said.text()).toContain('nothing is booted')
})

test('explore boot refuses a target profile that leaves exploration off (#464)', async () => {
  const { repo, dir } = await targetProfile('')
  const err = capture()
  expect(await main(['explore', 'boot', '--profile', dir, '--out', join(repo, 'out')], capture().writer, err.writer, composeRecorder().boot)).toBe(1)
  expect(err.text()).toContain('does not explore')
  expect(existsSync(join(repo, 'out', 'app.json'))).toBe(false)
})

test('explore serve --hosts opens the target where its URL points and shows no page off the declared hosts (#464)', async () => {
  const opened: string[] = []
  const tree: SnapshotNode = { role: 'document', states: {}, path: 'document', children: [] }
  const page: FlowPage = {
    open: async (target) => void opened.push(target),
    click: async () => {},
    type: async () => {},
    choose: async () => {},
    waitFor: async () => {},
    assertText: async () => {},
    assertElement: async () => {},
    screenshot: async () => {},
    observe: async () => ({ url: opened.at(-1) ?? '', title: 'Target' }),
    snapshot: async () => tree,
  }
  let stop: () => void = () => {}
  const stopped = new Promise<void>((resolve) => (stop = resolve))
  const dir = await mkdtemp(join(tmpdir(), 'qare-explore-serve-'))
  const ready = join(dir, 'ready.json')
  const { exploreCommand } = await import('../src/explore.js')
  const target = ['https:', '//en.wikipedia.org/wiki/Main_Page'].join('')
  const serving = exploreCommand(['serve', '--app', target, '--hosts', 'en.wikipedia.org,*.wikimedia.org', '--port', '0', '--ready', ready], capture().writer, capture().writer, {
    session: async () => ({ page, dispose: async () => {} }),
    stopped,
  })
  for (let tries = 0; !existsSync(ready) && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  const { endpoint } = JSON.parse(await readFile(ready, 'utf8')) as { endpoint: string }
  expect(opened).toEqual([target])
  expect(await callExplorationTool(endpoint, 'snapshot')).toContain('"path":"document"')
  opened.push(['https:', '//tracker.example/'].join(''))
  await expect(callExplorationTool(endpoint, 'snapshot')).rejects.toThrow(/does not declare/)
  stop()
  expect(await serving).toBe(0)
})
