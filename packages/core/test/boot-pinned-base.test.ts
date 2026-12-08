import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { bootApp, loadProfile, stopApp, type QaProfile, type RunIsolation } from '../src/index.js'
import { pinnedBaseOverride, pinnedBaseOverrideFile } from '../src/boot.js'

// #314, phase 4: inside the VM a Dockerfile base pinned by digest is read from
// the images the runner handed in, as an OCI layout, through a build context
// of compose's own, so the build never asks a registry the VM cannot reach.
// The owner chose this on 2026-12-07: profile authors change nothing.

const fixtureDir = new URL('../fixtures/qa-valid/.qa', import.meta.url)
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-pinned-base-'))
  dirs.push(dir)
  return dir
}

const D1 = `sha256:${'1'.repeat(64)}`
const D2 = `sha256:${'2'.repeat(64)}`
const D3 = `sha256:${'3'.repeat(64)}`

/** The OCI layout the runner hands in: an index naming each pinned image at its pinned digest. */
async function layout(digests: string[]): Promise<string> {
  const dir = await scratch()
  await writeFile(join(dir, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}')
  await writeFile(join(dir, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: digests.map((digest) => ({ mediaType: 'application/vnd.oci.image.index.v1+json', digest, size: 1 })) }))
  return dir
}

test('each base a build pins by digest, and that the layout holds, gets a build context read from it (#314)', async () => {
  const repo = await scratch()
  await mkdir(join(repo, 'web'))
  await writeFile(
    join(repo, 'web', 'Dockerfile'),
    `ARG BASE=busybox:1.36@${D1}\nFROM $BASE AS build\nCOPY --from=alpine@${D2} /bin/sh /sh\nFROM node:22\nRUN --mount=type=bind,from=ghcr.io/acme/tools:1@${D3},target=/t true\n`,
  )
  const dir = await layout([D1, D2])
  const config = {
    services: {
      web: { build: { context: join(repo, 'web'), dockerfile: 'Dockerfile' } },
      inline: { build: { context: repo, dockerfile_inline: `FROM busybox:1.36@${D1}\n` } },
      db: { image: `postgres:16@${D2}` },
    },
  }
  const read = async (path: string) => readFile(path)
  expect(await pinnedBaseOverride(config, dir, read)).toEqual({
    services: {
      web: { build: { additional_contexts: { [`busybox:1.36@${D1}`]: `oci-layout://${dir}@${D1}`, [`alpine@${D2}`]: `oci-layout://${dir}@${D2}` } } },
      inline: { build: { additional_contexts: { [`busybox:1.36@${D1}`]: `oci-layout://${dir}@${D1}` } } },
    },
  })
  // A layout with none of them, or a stack that pins nothing, needs no override.
  expect(await pinnedBaseOverride(config, await layout([]), read)).toBeUndefined()
  expect(await pinnedBaseOverride({ services: { web: { build: { context: repo, dockerfile_inline: 'FROM busybox:1.36\n' } } } }, dir, read)).toBeUndefined()
})

function readFile(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

function isolation(): RunIsolation {
  const runId = `pinned-${Math.random().toString(36).slice(2)}`
  return { runId, project: `qare-${runId}`, startedAt: new Date().toISOString(), port: 41237 }
}

async function profile(): Promise<QaProfile> {
  const loaded = await loadProfile(fixtureDir.pathname)
  if (loaded.app === undefined) throw new Error('the fixture boots an app')
  return { ...loaded, app: { ...loaded.app, health: { ...loaded.app.health, timeout: '1s' } } }
}

test('a boot handed a layout builds with the override, and takes it down with the stack (#314)', async () => {
  const dir = await layout([D1])
  const run = isolation()
  const config = JSON.stringify({ services: { app: { build: { context: '/x', dockerfile_inline: `FROM busybox:1.36@${D1}\n` } } } })
  const calls: Array<{ args: string[]; override?: unknown }> = []
  const runCompose = async (args: string[]) => {
    const file = args.find((arg) => arg.endsWith('.pinned-bases.json'))
    calls.push({ args, ...(file !== undefined && existsSync(file) ? { override: JSON.parse(readFileSync(file, 'utf8')) } : {}) })
    if (args.includes('config')) return { code: 0, stdout: config, stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const outcome = await bootApp(await profile(), { runCompose, probe: async () => ({ ok: true }), pollIntervalMs: 1, isolation: run, imagesLayout: dir })
  expect(outcome).toMatchObject({ kind: 'up' })
  const override = pinnedBaseOverrideFile(run.project)
  const build = calls.find((call) => call.args.includes('build'))
  expect(build?.args).toEqual(['-p', run.project, '-f', 'compose.qa.yaml', '-f', override, 'build'])
  expect(build?.override).toEqual({ services: { app: { build: { additional_contexts: { [`busybox:1.36@${D1}`]: `oci-layout://${dir}@${D1}` } } } } })
  await stopApp(await profile(), { runCompose, isolation: run })
  expect(existsSync(override)).toBe(false)
})

test('a boot with no layout writes no override, as on a runner (#314)', async () => {
  const run = isolation()
  const calls: string[][] = []
  const runCompose = async (args: string[]) => {
    calls.push(args)
    return { code: 0, stdout: '{"services":{}}', stderr: '' }
  }
  const previous = process.env.QARE_IMAGES_LAYOUT
  delete process.env.QARE_IMAGES_LAYOUT
  try {
    await bootApp(await profile(), { runCompose, probe: async () => ({ ok: true }), pollIntervalMs: 1, isolation: run })
  } finally {
    if (previous !== undefined) process.env.QARE_IMAGES_LAYOUT = previous
  }
  expect(calls.some((args) => args.some((arg) => arg.endsWith('.pinned-bases.json')))).toBe(false)
})
