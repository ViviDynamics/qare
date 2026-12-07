import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Job } from '../src/job.js'
import { stackImagesOf } from '../src/run.js'

// The images the execute job hands into the VM (#314, ADR-0014, phase 3), read
// from the job the run executes: the head's profiles, their compose files on
// the head and the base side as compose resolves them, and base.image.

const BASE = 'a'.repeat(40)
const HEALTH = ['http:', '//localhost:{{run.app_port}}/up'].join('')
const COMPOSE_BOOT = `app:\n  boot: { compose: app/compose.yaml, service: web }\n  health: { http: "${HEALTH}", timeout: 30s }\n  seed: { command: "true" }\nstubs: []\nvisual: { widths: [1440], themes: [light] }\nsuites: []\nbase:\n  image: "ghcr.io/acme/app:{base}"\n`
const COMMAND_BOOT = `app:\n  boot: { command: "httpd -f -p $PORT", image: "busybox:1.36", port: 3000 }\n  health: { http: "${HEALTH}", timeout: 30s }\n  seed: { command: "true" }\nstubs: []\nvisual: { widths: [1440], themes: [light] }\nsuites: []\n`

async function tree(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-stack-images-'))
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true })
    await writeFile(join(dir, path), text)
  }
  return dir
}

function job(repo: string, profile = '.qa'): Job {
  return { id: 'pr-1', repoPath: repo, baseRef: BASE, headRef: 'b'.repeat(40), evidenceDir: join(repo, 'evidence'), profile: { path: profile }, criteria: [{ id: 'c1', text: 'it answers', checks: [] }] } as unknown as Job
}

/** compose config, answered as compose would for a file that builds `web` from the Dockerfile beside it and runs a database. */
function compose(calls: string[][], failFor?: string) {
  return async (args: string[]) => {
    calls.push(args)
    const file = args[args.indexOf('-f') + 1] as string
    if (file === failFor) return { code: 15, stdout: '', stderr: 'yaml: line 3: did not find expected key\n' }
    const context = join(file, '..')
    return { code: 0, stdout: JSON.stringify({ services: { web: { build: { context, dockerfile: 'Dockerfile' } }, db: { image: 'postgres:16' } } }), stderr: '' }
  }
}

test('the head\'s and the base\'s compose files are resolved by compose, and base.image is named for the base commit, optional', async () => {
  const head = await tree({ '.qa/QA.md': '# QA\n', '.qa/config.yml': COMPOSE_BOOT, 'app/compose.yaml': 'services: {}\n', 'app/Dockerfile': 'FROM busybox:1.36\n' })
  const base = await tree({ 'app/compose.yaml': 'services: {}\n', 'app/Dockerfile': 'ARG V=1.35\nFROM busybox:${V}\n' })
  const calls: string[][] = []
  const list = await stackImagesOf(job(head), { baseRepo: base, runCompose: compose(calls) })
  expect(calls).toEqual([
    ['-p', 'qare-boundary-images', '-f', join(head, 'app/compose.yaml'), 'config', '--format', 'json'],
    ['-p', 'qare-boundary-images', '-f', join(base, 'app/compose.yaml'), 'config', '--format', 'json'],
  ])
  expect(list).toEqual({
    images: [
      { ref: 'busybox:1.36', for: ['head service web (Dockerfile), FROM busybox:1.36'] },
      { ref: 'postgres:16', for: ['head service db (image)', 'base service db (image)'] },
      { ref: 'busybox:1.35', for: ['base service web (Dockerfile), FROM busybox:${V}'] },
      { ref: `ghcr.io/acme/app:${BASE}`, for: ['base.image'], optional: true },
    ],
    unresolved: [],
  })
})

test('a base tree without the compose file is left to the base side to report, and a compose file compose cannot read is named', async () => {
  const head = await tree({ '.qa/QA.md': '# QA\n', '.qa/config.yml': COMPOSE_BOOT, 'app/compose.yaml': 'services: {}\n', 'app/Dockerfile': 'FROM busybox:1.36\n' })
  const base = await tree({ 'README.md': 'no app here yet\n' })
  const calls: string[][] = []
  const list = await stackImagesOf(job(head), { baseRepo: base, runCompose: compose(calls, join(head, 'app/compose.yaml')) })
  expect(calls).toHaveLength(1)
  expect(list.images).toEqual([{ ref: `ghcr.io/acme/app:${BASE}`, for: ['base.image'], optional: true }])
  expect(list.unresolved).toEqual([
    { for: `head compose file ${join(head, 'app/compose.yaml')}`, reason: 'compose config exited 15: yaml: line 3: did not find expected key' },
  ])
})

test('a command boot names its image, a profile that boots nothing names none, and each profile of a plan over several is read', async () => {
  const repo = await tree({
    '.qa/api/QA.md': '# QA\n',
    '.qa/api/config.yml': COMMAND_BOOT,
    '.qa/site/QA.md': '# QA\n',
    '.qa/site/config.yml': `target:\n  url: ${['https:', '//app.example.test'].join('')}\n  health: { http: /up, timeout: 2s }\n`,
  })
  const several = {
    ...job(repo),
    profiles: [
      { name: 'api', profile: { path: '.qa/api' }, criteria: [{ id: 'a1', text: 'it answers', checks: [] }] },
      { name: 'site', profile: { path: '.qa/site' }, criteria: [{ id: 's1', text: 'it answers', checks: [] }] },
    ],
  } as unknown as Job
  delete (several as { profile?: unknown }).profile
  const calls: string[][] = []
  const list = await stackImagesOf(several, { runCompose: compose(calls) })
  expect(calls).toEqual([])
  expect(list).toEqual({ images: [{ ref: 'busybox:1.36', for: ['api app.boot.image'] }], unresolved: [] })
})
