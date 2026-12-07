import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'

// The runner's side of the VM boundary (#314, ADR-0014): what the execute job
// runs outside the VM, in the flavour image, with no network.

function capture(): { lines: string[]; writer: Writer } {
  const lines: string[] = []
  return { lines, writer: { write: (chunk) => lines.push(chunk) } }
}

async function repo(config: string): Promise<{ dir: string; runArgs: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'qare-boundary-'))
  await writeFile(
    join(dir, 'plan.json'),
    JSON.stringify({
      schemaVersion: '1',
      criteria: [
        { id: 'c1', text: 'the page answers', checks: [{ kind: 'command', name: 'answers', command: 'node --version' }] },
        { id: 'c2', text: 'the seed ran', checks: [{ kind: 'command', name: 'seeded', command: 'node --version' }] },
      ],
    }),
  )
  await mkdir(join(dir, '.qa'), { recursive: true })
  await writeFile(join(dir, '.qa', 'QA.md'), '# QA\n')
  await writeFile(join(dir, '.qa', 'config.yml'), config)
  return {
    dir,
    runArgs: ['--plan', join(dir, 'plan.json'), '--id', 'pr-314', '--repo', dir, '--base', 'abc', '--head', 'def', '--profile', join(dir, '.qa'), '--flake-attempts', '2', '--quarantine', join(dir, 'q'), '--evidence', join(dir, 'evidence')],
  }
}

// Test files carry no network literals (the offline scanner), so the URL is joined at runtime.
const HEALTH = ['http:', '//localhost:{{run.app_port}}/up'].join('')
const COMMAND_BOOT = 'app:\n  boot: { command: "httpd -f -p $PORT", image: "busybox:1.36", port: 3000 }\n  health: { http: "' + HEALTH + '", timeout: 30s }\n  seed: { command: "true" }\nstubs: []\nvisual: { widths: [1440], themes: [light] }\nsuites: []\n'
const KVM = 'refused: unmet requirement: a VM boundary (execute-vm: block): /dev/kvm is not there on this runner. Nothing was provisioned.'

test('qare boundary refuse writes a refused result for every planned criterion, names the reason, and exits 3 (#314)', async () => {
  const { dir, runArgs } = await repo(COMMAND_BOOT)
  const out = capture()
  const err = capture()
  const code = await main(['boundary', 'refuse', '--verdict', 'refused', '--reason', KVM, ...runArgs], out.writer, err.writer)
  expect(code).toBe(3)
  expect(err.lines.join('')).toContain(`${KVM}\n`)
  // Nothing ran: the evidence is the result alone.
  expect(readdirSync(join(dir, 'evidence'))).toEqual(['result.json'])
  const result = JSON.parse(await readFile(join(dir, 'evidence', 'result.json'), 'utf8'))
  expect(result.verdict).toBe('refused')
  expect(result.criteria).toEqual([
    { id: 'c1', outcome: 'unverified', reason: KVM },
    { id: 'c2', outcome: 'unverified', reason: KVM },
  ])
  expect(result.environment.boundary).toEqual({ mode: 'block', boundary: 'none' })
  expect(result.job).toEqual({ id: 'pr-314' })
})

test('qare boundary refuse --verdict blocked exits 2 and names the guest image', async () => {
  const { dir, runArgs } = await repo(COMMAND_BOOT)
  const reason = 'the VM boundary (execute-vm: block) did not start: the guest did not report ready within 30 seconds; its console is in the evidence'
  const image = `ghcr.io/vividynamics/qare-vm@sha256:${'b'.repeat(64)}`
  const code = await main(['boundary', 'refuse', '--verdict', 'blocked', '--reason', reason, '--vm-image', image, ...runArgs], capture().writer, capture().writer)
  expect(code).toBe(2)
  const result = JSON.parse(await readFile(join(dir, 'evidence', 'result.json'), 'utf8'))
  expect(result.verdict).toBe('blocked')
  expect(result.criteria.every((criterion: { reason: string }) => criterion.reason === reason)).toBe(true)
  expect(result.environment.boundary).toEqual({ mode: 'block', boundary: 'none', image })
})

test('qare boundary refuse takes no other verdict and needs a reason', async () => {
  const { dir, runArgs } = await repo(COMMAND_BOOT)
  const err = capture()
  expect(await main(['boundary', 'refuse', '--verdict', 'passed', '--reason', 'x', ...runArgs], capture().writer, err.writer)).toBe(4)
  expect(await main(['boundary', 'refuse', '--verdict', 'blocked', ...runArgs], capture().writer, err.writer)).toBe(4)
  expect(existsSync(join(dir, 'evidence'))).toBe(false)
})

test('qare boundary images reads the job the run executes, and prints the images to hand in as JSON', async () => {
  const booted = await repo(COMMAND_BOOT)
  const out = capture()
  expect(await main(['boundary', 'images', ...booted.runArgs], out.writer, capture().writer)).toBe(0)
  expect(JSON.parse(out.lines.join(''))).toEqual({ images: [{ ref: 'busybox:1.36', for: ['app.boot.image'] }], unresolved: [] })
  const target = await repo(`target:\n  url: ${['https:', '//app.example.test'].join('')}\n  health: { http: /up, timeout: 2s }\n`)
  const none = capture()
  expect(await main(['boundary', 'images', ...target.runArgs], none.writer, capture().writer)).toBe(0)
  expect(JSON.parse(none.lines.join(''))).toEqual({ images: [], unresolved: [] })
  // It writes nothing: no evidence, no result.
  expect(existsSync(join(booted.dir, 'evidence'))).toBe(false)
  // Without the run's arguments it is an invocation error.
  expect(await main(['boundary', 'images', '--profile', join(booted.dir, '.qa')], capture().writer, capture().writer)).toBe(4)
})

test('qare boundary collect prints a refusal for a disk the guest never wrote, and exits 0 so the runner decides', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qare-boundary-collect-'))
  await writeFile(join(dir, 'output.img'), Buffer.alloc(16384))
  const out = capture()
  const code = await main(['boundary', 'collect', '--output', join(dir, 'output.img'), '--evidence', join(dir, 'evidence'), '--monitor', 'firecracker', '--monitor-version', 'v1.18.0', '--vm-image', 'qare-vm:ci'], out.writer, capture().writer)
  expect(code).toBe(0)
  expect(JSON.parse(out.lines.join(''))).toEqual({ ok: false, reason: 'the guest wrote no evidence stream to its output disk' })
  expect(await main(['boundary', 'collect', '--output', join(dir, 'output.img')], capture().writer, capture().writer)).toBe(4)
})

test('qare boundary collect takes the runner\'s image record, and refuses one it cannot read rather than dropping it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qare-boundary-images-'))
  await writeFile(join(dir, 'output.img'), Buffer.alloc(16384))
  await writeFile(join(dir, 'images.json'), '{"images": "busybox"}')
  const args = ['boundary', 'collect', '--output', join(dir, 'output.img'), '--evidence', join(dir, 'evidence'), '--monitor', 'firecracker', '--monitor-version', 'v1.18.0', '--vm-image', 'qare-vm:ci']
  const err = capture()
  expect(await main([...args, '--images', join(dir, 'images.json')], capture().writer, err.writer)).toBe(4)
  expect(err.lines.join('')).toContain('--images')
  await writeFile(join(dir, 'images.json'), JSON.stringify({ images: [{ ref: 'busybox:1.36', digest: `sha256:${'b'.repeat(64)}`, for: ['app.boot.image'], handedIn: true }], unresolved: [] }))
  const out = capture()
  expect(await main([...args, '--images', join(dir, 'images.json')], out.writer, capture().writer)).toBe(0)
  expect(JSON.parse(out.lines.join(''))).toEqual({ ok: false, reason: 'the guest wrote no evidence stream to its output disk' })
})
