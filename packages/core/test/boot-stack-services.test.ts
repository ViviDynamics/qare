import { existsSync, readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { bootApp, loadProfile, stopApp, type QaProfile, type RunIsolation } from '../src/index.js'
import { CONTAINED_NETWORK, containmentOverrideFile, dnsOverrideFile, EGRESS_DNS_SERVICE, EGRESS_RELAY_SERVICE, relayOverrideFile } from '../src/stack-egress.js'

// #510: a compose boot starts the whole stack, not only the service it waits
// on and that service's dependencies. A worker depends on the app, never the
// other way round, so `up --wait <service>` alone never starts it.

const fixtureDir = new URL('../fixtures/qa-valid/.qa', import.meta.url)
const IMAGE = 'ghcr.io/vividynamics/qare-core:2026.11.21'

function isolation(): RunIsolation {
  const runId = `services-${Math.random().toString(36).slice(2)}`
  return { runId, project: `qare-${runId}`, startedAt: new Date().toISOString(), port: 41238 }
}

async function profile(): Promise<QaProfile> {
  const loaded = await loadProfile(fixtureDir.pathname)
  if (loaded.app === undefined) throw new Error('the fixture boots an app')
  return {
    ...loaded,
    stubs: [{ service: 'billing', hosts: ['api.billing-vendor.example'], provided_by: { compose_service: 'billing-stub' } }],
    app: { ...loaded.app, health: { ...loaded.app.health, timeout: '1s' } },
  }
}

/** A stack with a worker that depends on the app, and a sidecar sharing the worker's network. */
const CONFIG = JSON.stringify({
  networks: { default: { name: 'x_default' } },
  services: {
    admin: { networks: { default: null }, ports: [{ target: 3000, published: '41238', host_ip: '127.0.0.1', protocol: 'tcp' }] },
    'billing-stub': { networks: { default: null } },
    worker: { networks: { default: null } },
    'worker-sidecar': { network_mode: 'service:worker' },
  },
})
const READY = '{"event":"ready","address":"192.0.2.2","port":53}\n'

interface Call {
  args: string[]
  files: Record<string, string>
}

function recorder(answers: { config?: string; upRest?: number } = {}): { calls: Call[]; runCompose: (args: string[], timeoutMs: number, env?: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }> } {
  const calls: Call[] = []
  return {
    calls,
    runCompose: async (args) => {
      const files = Object.fromEntries(args.filter((arg) => arg.endsWith('.yml') && existsSync(arg)).map((arg) => [arg, readFileSync(arg, 'utf8')]))
      calls.push({ args, files })
      if (args.includes('config')) return { code: 0, stdout: answers.config ?? CONFIG, stderr: '' }
      if (args.includes('logs')) return { code: 0, stdout: READY, stderr: '' }
      if (args.includes('--no-recreate')) return { code: answers.upRest ?? 0, stdout: '', stderr: answers.upRest ? 'Error response from daemon: worker image not found' : '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
}

function container(project: string, service: string, address: string) {
  return {
    Config: { Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': service } },
    NetworkSettings: { Networks: { [`${project}_${CONTAINED_NETWORK}`]: { IPAddress: address } } },
  }
}

/** The daemon: the stub once it is up, then the app beside it. */
function daemon(project: string): (args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }> {
  const states: Array<Record<string, string>> = [
    { [EGRESS_DNS_SERVICE]: '198.18.0.2', 'billing-stub': '198.18.0.3' },
    { [EGRESS_DNS_SERVICE]: '198.18.0.2', 'billing-stub': '198.18.0.3', admin: '198.18.0.4' },
  ]
  let seen = 0
  return async (args) => {
    const state = states[Math.min(seen, states.length - 1)] ?? {}
    if (args[0] === 'ps') return { code: 0, stdout: Object.keys(state).map((service) => `id-${service}`).join('\n'), stderr: '' }
    seen += 1
    return { code: 0, stdout: JSON.stringify(Object.entries(state).map(([service, address]) => container(project, service, address))), stderr: '' }
  }
}

const boot = async (run: RunIsolation, runCompose: ReturnType<typeof recorder>['runCompose'], extra: object = {}) =>
  bootApp(await profile(), { runCompose, runDocker: daemon(run.project), probe: async () => ({ ok: true }), pollIntervalMs: 1, isolation: run, egressImage: IMAGE, egressReadyTimeoutMs: 50, ...extra })

test('a contained stack starts the services the boot service does not depend on, once its relay is up, through every override (#510)', async () => {
  const run = isolation()
  const { calls, runCompose } = recorder()
  expect(await boot(run, runCompose)).toMatchObject({ kind: 'up', egress: { containment: 'contained' } })
  const first = containmentOverrideFile(run.project)
  const second = dnsOverrideFile(run.project)
  const third = relayOverrideFile(run.project)
  expect(calls.slice(-3).map((call) => call.args)).toEqual([
    ['-p', run.project, '-f', 'compose.qa.yaml', '-f', first, '-f', second, 'up', '-d', '--wait', 'admin'],
    ['-p', run.project, '-f', 'compose.qa.yaml', '-f', first, '-f', second, '-f', third, 'up', '-d', '--no-deps', EGRESS_RELAY_SERVICE],
    // The stub is up already and the app was waited on; the resolver and the relay are never named again.
    ['-p', run.project, '-f', 'compose.qa.yaml', '-f', first, '-f', second, '-f', third, 'up', '-d', '--no-recreate', 'worker', 'worker-sidecar'],
  ])
  // The worker resolves through the run's resolver like the rest of the stack.
  expect(calls.at(-1)?.files[second]).toContain('"worker":\n    dns: !override ["192.0.2.2"]')
  await stopApp(await profile(), { runCompose, isolation: run })
})

test('a contained stack whose every service the boot already started makes no further call (#510)', async () => {
  const run = isolation()
  const { calls, runCompose } = recorder({
    config: JSON.stringify({ services: { admin: { ports: [{ target: 3000, published: '41238', protocol: 'tcp' }] }, 'billing-stub': {} } }),
  })
  expect(await boot(run, runCompose)).toMatchObject({ kind: 'up' })
  expect(calls.some((call) => call.args.includes('--no-recreate'))).toBe(false)
  await stopApp(await profile(), { runCompose, isolation: run })
})

test('an uncontained stack starts every service compose starts by default, once the boot service is up (#510)', async () => {
  const run = isolation()
  const { calls, runCompose } = recorder()
  expect(await boot(run, runCompose, { egressImage: '' })).toMatchObject({ kind: 'up', egress: { containment: 'uncontained' } })
  expect(calls.slice(-2).map((call) => call.args)).toEqual([
    ['-p', run.project, '-f', 'compose.qa.yaml', 'up', '-d', '--wait', 'admin'],
    ['-p', run.project, '-f', 'compose.qa.yaml', 'up', '-d', '--no-recreate'],
  ])
})

test('a further service that does not start blocks the boot, naming the compose call and how it ended (#510)', async () => {
  const run = isolation()
  const { calls, runCompose } = recorder({ upRest: 1 })
  const outcome = await boot(run, runCompose)
  expect(outcome.kind).toBe('blocked')
  if (outcome.kind !== 'blocked') return
  expect(outcome.reason).toBe(
    "the stack's other services (worker, worker-sidecar) did not start: compose up exited 1; its output ended: Error response from daemon: worker image not found",
  )
  // The stack is read for its services' states, as for any boot that did not come up (#407).
  expect(calls.some((call) => call.args.includes('ps') && call.args.includes('-a'))).toBe(true)
  await stopApp(await profile(), { runCompose, isolation: run })
})

test('the same failure on an uncontained stack blocks it too (#510)', async () => {
  const run = isolation()
  const { runCompose } = recorder({ upRest: 1 })
  const outcome = await boot(run, runCompose, { egressImage: '' })
  expect(outcome).toMatchObject({ kind: 'blocked', reason: "the stack's other services did not start: compose up exited 1; its output ended: Error response from daemon: worker image not found" })
})

test('a command boot, whose project holds only the app, makes no further call (#510)', async () => {
  const run = isolation()
  const { calls, runCompose } = recorder({ config: JSON.stringify({ services: { app: { ports: [{ target: 3000, published: '41238', protocol: 'tcp' }] } } }) })
  const loaded = await profile()
  const command = { ...loaded, stubs: [], app: { ...loaded.app!, boot: { command: 'npm start', image: 'node:22', port: 3000 } } }
  expect(await bootApp(command, { runCompose, probe: async () => ({ ok: true }), pollIntervalMs: 1, isolation: run, egressImage: '', root: '/tmp' })).toMatchObject({ kind: 'up' })
  expect(calls.some((call) => call.args.includes('--no-recreate'))).toBe(false)
  await stopApp(command, { runCompose, isolation: run })
})
