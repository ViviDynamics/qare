import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { bootApp, loadProfile, subnetsOverlap, type QaProfile, type RunIsolation } from '../src/index.js'

// #417: a stack that reaches its services by address (#408) pins its default
// network to a hand-picked range. Two repositories that pick the same range,
// or two stacks of one, collide on a shared daemon, and nothing said which
// network already held it.

const fixtureDir = new URL('../fixtures/qa-valid/.qa', import.meta.url)

function isolation(): RunIsolation {
  const runId = `subnets-${Math.random().toString(36).slice(2)}`
  return { runId, project: `qare-${runId}`, startedAt: new Date().toISOString(), port: 41238 }
}

/** The fixture profile, booting from the compose file given, written where compose would read it. */
async function profile(compose: string): Promise<QaProfile> {
  const loaded = await loadProfile(fixtureDir.pathname)
  if (loaded.app === undefined) throw new Error('the fixture boots an app')
  const file = join(mkdtempSync(join(tmpdir(), 'qare-subnets-')), 'compose.qa.yaml')
  writeFileSync(file, compose)
  return { ...loaded, app: { ...loaded.app, boot: { compose: file, service: 'admin' }, health: { ...loaded.app.health, timeout: '1s' } } }
}

const pinned = (subnet: string): string =>
  [
    'networks:',
    '  default:',
    '    ipam:',
    '      config:',
    `        - subnet: ${subnet}`,
    // An external network is already on the daemon with its own range: it is not something the stack pins.
    '  shared:',
    '    external: true',
    '    ipam:',
    '      config:',
    '        - subnet: 198.18.91.0/24',
    'services:',
    '  admin:',
    '    image: admin',
    '',
  ].join('\n')

/** A daemon holding the networks given, by name and range, answering `network ls` and `network inspect`. */
function daemon(networks: Array<{ name: string; subnets: string[] }>, fail?: 'ls' | 'inspect') {
  const calls: string[][] = []
  const runDocker = async (args: string[]) => {
    calls.push(args)
    if (args[0] === 'network' && args[1] === 'ls') {
      if (fail === 'ls') return { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }
      return { code: 0, stdout: networks.map((_, index) => `id${index}`).join('\n'), stderr: '' }
    }
    if (args[0] === 'network' && args[1] === 'inspect') {
      if (fail === 'inspect') return { code: 1, stdout: '', stderr: 'no such network' }
      const inspected = networks.map((network) => ({ Name: network.name, IPAM: { Config: network.subnets.map((Subnet) => ({ Subnet })) } }))
      return { code: 0, stdout: JSON.stringify(inspected), stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { calls, runDocker }
}

function compose() {
  const verbs: string[] = []
  const runCompose = async (args: string[]) => {
    verbs.push(args.find((arg) => ['build', 'config', 'up', 'ps', 'logs', 'down'].includes(arg)) ?? '')
    return { code: 0, stdout: '', stderr: '' }
  }
  return { verbs, runCompose }
}

test('ranges overlap when either holds an address of the other, and not otherwise (#417)', () => {
  expect(subnetsOverlap('198.18.89.0/24', '198.18.89.0/24')).toBe(true)
  expect(subnetsOverlap('198.18.89.0/24', '198.18.0.0/16')).toBe(true)
  expect(subnetsOverlap('198.18.0.0/16', '198.18.89.128/25')).toBe(true)
  expect(subnetsOverlap('198.18.89.0/24', '198.18.90.0/24')).toBe(false)
  expect(subnetsOverlap('203.0.113.0/24', '198.51.100.0/24')).toBe(false)
  // A range that is not IPv4 is not compared: compose says what is wrong with it.
  expect(subnetsOverlap('fd00::/64', 'fd00::/48')).toBe(false)
  expect(subnetsOverlap('not a range', '198.18.89.0/24')).toBe(false)
})

test('a pinned range another network on the daemon already holds blocks the boot before anything starts, naming both (#417)', async () => {
  const run = isolation()
  const { verbs, runCompose } = compose()
  const { runDocker } = daemon([
    { name: 'bridge', subnets: ['198.19.0.0/16'] },
    { name: 'qare-other-run_default', subnets: ['198.18.89.0/24'] },
  ])

  const outcome = await bootApp(await profile(pinned('198.18.89.0/24')), { isolation: run, runCompose, runDocker, egressImage: '' })

  expect(outcome.kind).toBe('blocked')
  expect(outcome.reason).toBe(
    'the compose file pins the network default to 198.18.89.0/24, which overlaps the network qare-other-run_default (198.18.89.0/24) already on this docker daemon, so compose cannot create it: another run or another repository holds that range; pick one no other stack on the runner pins (docs/pipeline.md, "Picking pinned addresses")',
  )
  expect(verbs).not.toContain('up')
})

test('a pinned range no network holds boots as before, and an external network is not compared (#417)', async () => {
  const run = isolation()
  const { verbs, runCompose } = compose()
  const { runDocker } = daemon([
    { name: 'bridge', subnets: ['198.19.0.0/16'] },
    { name: 'shared', subnets: ['198.18.91.0/24'] },
    { name: 'qare-other-run_default', subnets: ['198.18.90.0/24'] },
  ])

  const outcome = await bootApp(await profile(pinned('198.18.89.0/24')), { isolation: run, runCompose, runDocker, egressImage: '', probe: async () => ({ ok: true }), pollIntervalMs: 1 })

  expect(outcome.kind).toBe('up')
  expect(verbs).toContain('up')
})

test('a stack that pins nothing asks the daemon nothing (#417)', async () => {
  const run = isolation()
  const { runCompose } = compose()
  const { calls, runDocker } = daemon([{ name: 'bridge', subnets: ['198.19.0.0/16'] }])

  const outcome = await bootApp(await profile('services:\n  admin:\n    image: admin\n'), { isolation: run, runCompose, runDocker, egressImage: '', probe: async () => ({ ok: true }), pollIntervalMs: 1 })

  expect(outcome.kind).toBe('up')
  expect(calls.filter((args) => args[0] === 'network')).toEqual([])
})

test('a daemon that cannot list its networks leaves the check to compose, whose own error the boot quotes (#417)', async () => {
  for (const fail of ['ls', 'inspect'] as const) {
    const run = isolation()
    const { verbs, runCompose } = compose()
    const { runDocker } = daemon([{ name: 'qare-other-run_default', subnets: ['198.18.89.0/24'] }], fail)

    const outcome = await bootApp(await profile(pinned('198.18.89.0/24')), { isolation: run, runCompose, runDocker, egressImage: '', probe: async () => ({ ok: true }), pollIntervalMs: 1 })

    expect(outcome.kind, fail).toBe('up')
    expect(verbs, fail).toContain('up')
  }
})
