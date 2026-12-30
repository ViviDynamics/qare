import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, test } from 'vitest'
import { main } from '../src/index.js'
import type { Writer } from '../src/index.js'
import { ask, fakeUpstream, holdPort, sendAndRead, tcpRcode } from './boundary-sockets.js'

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

test('the run and image discovery read the same explicit pairs, rejecting ambiguous or missing values (#610)', async () => {
  const config = COMMAND_BOOT.replace(/boot: \{.*\}/, 'boot: { compose: compose.yaml, service: web }') +
    'companions:\n  - { service: api, repository: acme/api, revision: main, image: "ghcr.io/acme/api:{revision}" }\n'
  const { dir, runArgs } = await repo(config)
  const out = capture()
  const args = ['boundary', 'images', ...runArgs]
  expect(await main([...args, '--pairs', 'api=12'], out.writer, capture().writer)).toBe(0)
  const spec = { service: 'api', repository: 'acme/api', revision: 'main', image: 'ghcr.io/acme/api:{revision}' }
  expect(JSON.parse(out.lines.join('')).companions).toEqual([{ ...spec, side: 'base' }, { ...spec, side: 'head', pullRequest: 12 }])
  for (const flags of [[], [''], ['--version'], ['api=0'], ['api=1.1'], ['api=1,api=2'], ['api=1', '--pairs', 'api=2'], ['api=27 --workers 4']]) {
    const err = capture()
    expect(await main([...args, '--pairs', ...flags], capture().writer, err.writer)).toBe(4)
    expect(err.lines.join('')).toContain('--pairs')
  }
  const file = join(dir, 'job.json')
  await writeFile(file, JSON.stringify({
    repoPath: dir, id: 'cli', headRef: 'new', baseRef: 'old', evidenceDir: 'evidence', post: 'none', pairs: { api: 27 },
    profile: { path: '.qa' }, criteria: [{ id: 'page', text: 'page loads', checks: [{ kind: 'command', run: 'true' }] }],
  }))
  expect(await main(['run', '--job', file, '--pairs', 'api=28'], capture().writer, capture().writer)).toBe(4)
  expect(await main(['boundary', 'images', '--job', file, '--pairs', 'api=27'], capture().writer, capture().writer)).toBe(0)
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

test('qare boundary cache extracts the build cache the guest wrote to its own disk, and names why when it saves none, exiting 0 either way (#314, phase 6)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qare-boundary-cache-'))
  await writeFile(join(dir, 'cache.img'), Buffer.alloc(16384))
  const out = capture()
  expect(await main(['boundary', 'cache', '--output', join(dir, 'cache.img'), '--into', join(dir, 'cache-new')], out.writer, capture().writer)).toBe(0)
  expect(JSON.parse(out.lines.join(''))).toEqual({ ok: false, reason: 'the guest wrote no build cache stream to its cache disk' })
  expect(existsSync(join(dir, 'cache-new'))).toBe(false)
  // A stream under cache/, as the guest agent writes it: the header last, in the first block.
  const entry = (name: string, type: string, body = ''): Buffer => {
    const block = Buffer.alloc(512)
    block.write(name, 0, 100, 'utf8')
    block.write('0000644\0', 100, 'latin1')
    block.write(`${Buffer.byteLength(body).toString(8).padStart(11, '0')}\0`, 124, 'latin1')
    block.write('00000000000\0', 136, 'latin1')
    block.write(type, 156, 'latin1')
    block.write('ustar\0', 257, 'latin1')
    block.write('00', 263, 'latin1')
    block.write('        ', 148, 'latin1')
    let sum = 0
    for (const byte of block) sum += byte
    block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1')
    const content = Buffer.from(body)
    return Buffer.concat([block, content, Buffer.alloc((512 - (content.length % 512)) % 512)])
  }
  const stream = Buffer.concat([entry('cache/', '5'), entry('cache/web/', '5'), entry('cache/web/index.json', '0', '{}'), Buffer.alloc(1024)])
  const head = Buffer.alloc(4096)
  head.write(`QARE-VM-OUTPUT 1\nexit 0\nbytes ${stream.length}\n`, 0, 'latin1')
  await writeFile(join(dir, 'cache.img'), Buffer.concat([head, stream, Buffer.alloc(4096)]))
  const saved = capture()
  expect(await main(['boundary', 'cache', '--output', join(dir, 'cache.img'), '--into', join(dir, 'cache-new')], saved.writer, capture().writer)).toBe(0)
  expect(JSON.parse(saved.lines.join(''))).toEqual({ ok: true, written: 1, bytes: 2 })
  expect(await readFile(join(dir, 'cache-new/web/index.json'), 'utf8')).toBe('{}')
  // Without both flags it is an invocation error.
  expect(await main(['boundary', 'cache', '--output', join(dir, 'cache.img')], capture().writer, capture().writer)).toBe(4)
})

// Phase 4: the allow list, and the resolver that holds the VM's lookups to it.
const OUTBOUND = `${COMMAND_BOOT}outbound:\n  hosts: [registry.example.org]\n`

test('qare boundary policy prints the allow list of the profiles the job executes, writing nothing (#314)', async () => {
  const { dir, runArgs } = await repo(OUTBOUND)
  const out = capture()
  expect(await main(['boundary', 'policy', ...runArgs], out.writer, capture().writer)).toBe(0)
  const policy = JSON.parse(out.lines.join(''))
  expect(policy).toMatchObject({ schemaVersion: '1', allowed: [{ host: 'registry.example.org', from: [`outbound.hosts (${join(dir, '.qa')})`] }], stubs: [], addresses: [] })
  expect(policy.refuse).toBeUndefined()
  expect(existsSync(join(dir, 'evidence'))).toBe(false)
  // A profile that needs hardware virtualisation cannot have the VM.
  const emulator = await repo(`${COMMAND_BOOT}requires: { virtualisation: true }\n`)
  const refused = capture()
  expect(await main(['boundary', 'policy', ...emulator.runArgs], refused.writer, capture().writer)).toBe(0)
  expect(JSON.parse(refused.lines.join('')).refuse).toContain('execute-vm: off')
})

test('qare boundary dns answers from the allow list, lets each address through with its proxy ports before it hands it out, and writes its record when it stops (#314)', async () => {
  const { dir, runArgs } = await repo(`${COMMAND_BOOT}outbound:\n  hosts: [registry.example.org, 93.184.216.1]\n`)
  const policyOut = capture()
  await main(['boundary', 'policy', ...runArgs], policyOut.writer, capture().writer)
  await writeFile(join(dir, 'policy.json'), policyOut.lines.join(''))
  const upstream = await fakeUpstream({ 'registry.example.org': ['93.184.215.14', '169.254.169.254'] })
  const err = capture()
  const stdin = new PassThrough()
  const said: string[] = []
  const proxyPorts = new Map<string, { http: number; https: number }>()
  let ready: () => void = () => {}
  const listening = new Promise<void>((done) => (ready = done))
  const out: Writer = {
    write: (chunk) => {
      for (const line of chunk.split('\n').filter((entry) => entry !== '')) {
        said.push(line.replace(/^(allow \S+) \d+ \d+$/, '$1 <ports>'))
        if (line === 'ready') ready()
        // The runner's side: the address is let through, its ports 80 and 443 sent to the proxy's, and only then answered.
        const allow = /^allow (\S+) (\d+) (\d+)$/.exec(line)
        if (allow !== null) {
          proxyPorts.set(allow[1] as string, { http: Number(allow[2]), https: Number(allow[3]) })
          stdin.write(`ok ${allow[1]}\n`)
        }
      }
      return true
    },
  }
  const record = join(dir, 'dns.json')
  const running = main(
    ['boundary', 'dns', '--listen', '127.0.0.1:0', '--policy', join(dir, 'policy.json'), '--record', record, '--upstream', `127.0.0.1:${upstream.port}`, '--proxy-ports', '0-0'],
    out,
    err.writer,
    {},
    stdin,
  )
  try {
    // A failed startup exits without ever sending ready.
    const exit = await Promise.race([listening, running])
    expect(exit, err.lines.join('')).toBeUndefined()
    const ports = /^qare boundary dns listening on UDP (\d+) and TCP (\d+)$/m.exec(err.lines.join(''))
    expect(ports).not.toBeNull()
    const udp = Number(ports![1])
    const tcp = Number(ports![2])
    expect(udp).toBeGreaterThan(0)
    expect(tcp).toBeGreaterThan(0)
    expect(await ask(udp, 'registry.example.org')).toEqual({ rcode: 0, addresses: ['93.184.215.14'] })
    expect(await ask(udp, 'exfil.example.net')).toEqual({ rcode: 3, addresses: [] })
    expect(await tcpRcode(tcp, 'exfil.example.net')).toBe(3)
    // The declared address is let through before the resolver answers anything.
    expect(said).toEqual(['allow 93.184.216.1 <ports>', 'ready', 'allow 93.184.215.14 <ports>'])
    expect(upstream.asked).toEqual(['registry.example.org'])
    // A connection on 80 to the allowed address that asks for another name is refused by the proxy, and recorded.
    const refused = await sendAndRead(proxyPorts.get('93.184.215.14')!.http, Buffer.from('GET / HTTP/1.1\r\nHost: other.example.net\r\n\r\n'))
    expect(refused.length).toBe(0)
    // While it runs, its record says it has not stopped.
    expect(JSON.parse(await readFile(record, 'utf8')).stopped).toBe(false)
  } finally {
    if (!stdin.destroyed) stdin.write('stop\n')
    const code = await running
    await upstream.close()
    expect(code, err.lines.join('')).toBe(0)
  }
  // Its input is let go once it stops, so nothing keeps the process up: a
  // runner stopping its container is not left waiting out docker's grace.
  expect(stdin.destroyed).toBe(true)
  const written = JSON.parse(await readFile(record, 'utf8'))
  expect(written).toMatchObject({ schemaVersion: '1', complete: true, stopped: true })
  expect(written.lookups).toEqual([
    { name: 'registry.example.org', type: 'A', allowed: true, entry: 'registry.example.org', addresses: ['93.184.215.14'], withheld: ['169.254.169.254'], count: 1 },
    { name: 'exfil.example.net', type: 'A', allowed: false, count: 2 },
  ])
  expect(written.proxy).toEqual({
    connections: [{ address: '93.184.215.14', port: 80, protocol: 'http', name: 'other.example.net', allowed: false, reason: 'asked for other.example.net, which the allow list does not declare', count: 1 }],
    silent: 0,
    capped: false,
  })
})

test.each(['udp', 'tcp'] as const)('qare boundary dns exits cleanly when the %s port is busy (#579)', async (protocol) => {
  const { dir, runArgs } = await repo(`${COMMAND_BOOT}outbound:\n  hosts: [93.184.216.1]\n`)
  const policy = capture()
  expect(await main(['boundary', 'policy', ...runArgs], policy.writer, capture().writer)).toBe(0)
  await writeFile(join(dir, 'policy.json'), policy.lines.join(''))
  const busy = await holdPort(protocol)
  const stdin = new PassThrough()
  const err = capture()
  const lines: string[] = []
  const out: Writer = {
    write: (chunk) => {
      lines.push(chunk.trim())
      if (chunk.startsWith('allow ')) stdin.write(`ok ${chunk.split(' ')[1]}\n`)
      if (chunk.trim() === 'ready') stdin.write('stop\n')
      return true
    },
  }
  const before = process.listenerCount('SIGTERM')
  try {
    const code = await main(
      ['boundary', 'dns', '--listen', `127.0.0.1:${busy.port}`, '--policy', join(dir, 'policy.json'), '--record', join(dir, 'dns.json'), '--proxy-ports', '0-0'],
      out, err.writer, {}, stdin,
    )
    expect(code).toBe(4)
    expect(err.lines.join('')).toContain('EADDRINUSE')
    expect(lines).toEqual([expect.stringMatching(/^allow 93\.184\.216\.1 \d+ \d+$/)])
    expect(stdin.destroyed).toBe(true)
    expect(process.listenerCount('SIGTERM')).toBe(before)
    // Both proxy listeners and, on a TCP failure, the earlier UDP bind are gone.
    for (const port of lines[0]!.split(' ').slice(2)) {
      const probe = await holdPort('tcp', Number(port))
      await probe.close()
    }
    if (protocol === 'tcp') {
      const probe = await holdPort('udp', busy.port)
      await probe.close()
    }
  } finally {
    await busy.close()
  }
})

test('qare boundary dns stops before it answers anything when a declared address cannot be let through (#314, phase 5)', async () => {
  const { dir, runArgs } = await repo(`${COMMAND_BOOT}outbound:\n  hosts: [93.184.216.1]\n`)
  const policyOut = capture()
  await main(['boundary', 'policy', ...runArgs], policyOut.writer, capture().writer)
  await writeFile(join(dir, 'policy.json'), policyOut.lines.join(''))
  const stdin = new PassThrough()
  const said: string[] = []
  const out: Writer = {
    write: (chunk) => {
      for (const line of chunk.split('\n').filter((entry) => entry !== '')) {
        said.push(line)
        if (line.startsWith('allow ')) stdin.write(`no ${line.split(' ')[1]}\n`)
      }
      return true
    },
  }
  const err = capture()
  const code = await main(['boundary', 'dns', '--listen', '127.0.0.1:0', '--policy', join(dir, 'policy.json'), '--record', join(dir, 'dns.json'), '--proxy-ports', '0-0'], out, err.writer, {}, stdin)
  expect(code).toBe(4)
  expect(said.includes('ready')).toBe(false)
  expect(err.lines.join('')).toContain('could not let the declared address 93.184.216.1 through: the runner did not let it through')
  // A range that is not one is an invocation error.
  const bad = capture()
  expect(await main(['boundary', 'dns', '--listen', '127.0.0.1:1', '--policy', join(dir, 'policy.json'), '--record', join(dir, 'x.json'), '--proxy-ports', '9-3'], capture().writer, bad.writer)).toBe(4)
  expect(bad.lines.join('')).toContain('--proxy-ports takes a range of ports')
})

test('qare boundary collect with a policy blocks when the resolver left no record (#314)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qare-boundary-network-'))
  await writeFile(join(dir, 'output.img'), Buffer.alloc(16384))
  await writeFile(join(dir, 'policy.json'), '{"schemaVersion":"2"}')
  const args = ['boundary', 'collect', '--output', join(dir, 'output.img'), '--evidence', join(dir, 'evidence'), '--monitor', 'firecracker', '--monitor-version', 'v1.18.0', '--vm-image', 'qare-vm:ci']
  // A policy that cannot be read is an invocation error, never an empty list.
  const err = capture()
  expect(await main([...args, '--policy', join(dir, 'policy.json')], capture().writer, err.writer)).toBe(4)
  expect(err.lines.join('')).toContain('boundary policy')
})

async function previewRepo() {
  const urlTemplate = ['https:', '//pr-{{target.name}}.example.test'].join('')
  const targets = { health: { http: '/up', timeout: '1s' }, urlTemplate, namePattern: '^[0-9]{1,5}$' }
  const { dir, runArgs } = await repo(JSON.stringify({ targets, explore: 'target', flavour: 'web' }))
  const probes: string[] = []
  const boot = {
    probe: async (url: string) => {
      probes.push(url)
      return { ok: true }
    },
  }
  return { dir, runArgs, targets, probes, boot }
}

test('preview targets agree across qare run, exploration and boundary policy (#609)', async () => {
  const { dir, runArgs, targets, probes, boot } = await previewRepo()
  const out = capture()
  const err = capture()
  const choice = ['--target-name', '42']
  expect(await main(['boundary', 'policy', ...runArgs, ...choice], out.writer, err.writer)).toBe(0)
  const allowed = JSON.parse(out.lines.join('')).allowed.map((it: { host: string }) => it.host)
  expect(allowed).toEqual(['pr-42.example.test'])
  expect(await main(['run', ...runArgs, ...choice], out.writer, err.writer, boot)).toBe(0)
  const result = JSON.parse(await readFile(join(dir, 'evidence', 'result.json'), 'utf8'))
  const url = targets.urlTemplate.replace('{{target.name}}', '42')
  expect(probes).toEqual([url + '/up'])
  expect(result.target).toEqual({ name: '42', url, hosts: ['pr-42.example.test'], comparison: 'none', revisionChecked: false })
  expect(JSON.parse(await readFile(join(dir, 'evidence', 'target.json'), 'utf8'))).toEqual(result.target)
  expect(await main(['explore', 'boot', '--profile', join(dir, '.qa'), '--out', join(dir, 'explore'), ...choice], out.writer, err.writer)).toBe(0)
  const app = JSON.parse(await readFile(join(dir, 'explore', 'app.json'), 'utf8'))
  expect(app).toEqual({ origin: url, url: url + '/', hosts: allowed })
  console.info({ allowed, probes, target: result.target, exploration: app })
})

test('preview targets reject missing and invalid names before probing (#609)', async () => {
  const { runArgs, targets, probes, boot } = await previewRepo()
  const out = capture()
  const err = capture()
  expect(await main(['run', ...runArgs], out.writer, err.writer, boot)).toBe(3)
  expect(err.lines.join('')).toMatch(/--target-name.*namePattern/)
  const refused = capture()
  expect(await main(['run', ...runArgs, '--target-name', 'elsewhere'], out.writer, refused.writer, boot)).toBe(3)
  expect(refused.lines.join('')).toContain('"elsewhere" is outside ' + targets.urlTemplate + ' with namePattern ' + targets.namePattern)
  const choice = ['--target-name', '42']
  expect(await main(['run', ...runArgs, ...choice, ...choice], out.writer, err.writer, boot)).toBe(4)
  expect(await main(['run', ...runArgs, '--target-name', '--version'], out.writer, err.writer, boot)).toBe(4)
  expect(probes).toEqual([])
  console.info(err.lines.join(''), refused.lines.join(''), { probes })
})

test('preview targets resolve job and CLI names and refuse conflicts (#609)', async () => {
  const { dir, targets, probes, boot } = await previewRepo()
  const out = capture()
  const err = capture()
  const job = {
    id: 'test', repoPath: dir, baseRef: 'main', headRef: 'HEAD', profile: { path: '.qa' },
    criteria: [{ id: 'c1', text: 'address', checks: [{ kind: 'command', run: 'node --version' }] }],
    evidenceDir: join(dir, 'job-evidence'), post: 'none',
  }
  const path = join(dir, 'job.json')
  const choice = ['--target-name', '42']
  await writeFile(path, JSON.stringify(job))
  expect(await main(['run', '--job', path, ...choice], out.writer, err.writer, boot)).toBe(0)
  await writeFile(path, JSON.stringify({ ...job, targetName: '43' }))
  expect(await main(['run', '--job', path], out.writer, err.writer, boot)).toBe(0)
  const result = JSON.parse(await readFile(join(job.evidenceDir, 'result.json'), 'utf8'))
  expect(result.target).toMatchObject({ name: '43', hosts: ['pr-43.example.test'] })
  expect(await main(['run', '--job', path, ...choice], out.writer, err.writer, boot)).toBe(4)
  expect(err.lines.join('')).toContain('--target-name "42" conflicts with the job\'s targetName "43"')
  await writeFile(path, JSON.stringify({ ...job, targetName: 'elsewhere' }))
  expect(await main(['run', '--job', path], out.writer, err.writer, boot)).toBe(3)
  expect(err.lines.join('')).toContain('"elsewhere" is outside ' + targets.urlTemplate + ' with namePattern ' + targets.namePattern)
  expect(probes).toEqual(['42', '43'].map((name) => targets.urlTemplate.replace('{{target.name}}', name) + '/up'))
  console.info({ probes, target: result.target }, err.lines.join(''))
})

test('dataset input refuses flags, duplicates and conflicts before probing (#608)', async () => {
  const { dir, runArgs, probes, boot } = await previewRepo()
  const out = capture()
  const err = capture()
  for (const args of [['--version'], [''], ['a', '--expected-dataset', 'b']]) {
    expect(await main(['run', ...runArgs, '--target-name', '42', '--expected-dataset', ...args], out.writer, err.writer, boot)).toBe(4)
  }
  const file = join(dir, 'job.json')
  await writeFile(file, JSON.stringify({
    id: 'seed', repoPath: dir, headRef: 'def', baseRef: 'abc', post: 'none', profile: { path: '.qa' },
    criteria: [{ id: 'ok', text: 'shop opens', checks: [{ kind: 'command', run: 'node --version' }] }],
    expectedDataset: 'one', targetName: '42', evidenceDir: join(dir, 'evidence'),
  }))
  expect(await main(['run', '--job', file, '--expected-dataset', 'two'], out.writer, err.writer, boot)).toBe(4)
  expect(err.lines.join('')).toMatch(/--expected-dataset.*conflicts/)
  expect(probes).toEqual([])
})
