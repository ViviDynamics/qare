import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { networkObservations } from '../src/vm-record.js'
import { FakeAgentRunner, judgeExecuted, runJob, boundaryPolicyOf, bufferSource, CACHE_ROOT, CACHE_STREAM_BOUNDS, checkEvidenceStream, collectCacheStream, collectEvidence, extractEvidenceStream, loadResult, OUTPUT_HEADER_BYTES, parseFirewallRecord, readOutputHeader, validateProfileConfig } from '../src/index.js'

// Test files carry no network literals (the offline scanner), so URLs are joined at runtime.
const url = (scheme: string, rest: string): string => `${scheme}://${rest}`

// The way out of the VM (#314, ADR-0014): the guest writes its evidence
// directory to the output disk as one tar stream, and the runner holds it to
// the extractor's rules before it writes a byte of it.

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qare-vm-boundary-'))
  dirs.push(dir)
  return dir
}

interface Entry { name: string; type?: string; body?: string; linkname?: string; prefix?: string }

/** A tar header block, as GNU tar and bsdtar write them (ustar). */
function header(name: string, type: string, size: number, linkname = '', prefix = ''): Buffer {
  const block = Buffer.alloc(512)
  block.write(name, 0, 100, 'utf8')
  block.write('0000644\0', 100, 'latin1')
  block.write('0001750\0', 108, 'latin1')
  block.write('0001750\0', 116, 'latin1')
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1')
  block.write('00000000000\0', 136, 'latin1')
  block.write(type, 156, 'latin1')
  block.write(linkname, 157, 100, 'utf8')
  block.write('ustar\0', 257, 'latin1')
  block.write('00', 263, 'latin1')
  block.write(prefix, 345, 155, 'utf8')
  block.write('        ', 148, 'latin1')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1')
  return block
}

function pad(body: Buffer): Buffer {
  return Buffer.concat([body, Buffer.alloc((512 - (body.length % 512)) % 512)])
}

function pax(records: Record<string, string>): Buffer {
  return Buffer.from(
    Object.entries(records)
      .map(([key, value]) => {
        const tail = ` ${key}=${value}\n`
        let length = tail.length + 1
        while (`${length}${tail}`.length !== length) length++
        return `${length}${tail}`
      })
      .join(''),
  )
}

function tar(entries: Entry[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? '')
    blocks.push(header(entry.name, entry.type ?? (entry.name.endsWith('/') ? '5' : '0'), body.length, entry.linkname, entry.prefix))
    if (body.length > 0) blocks.push(pad(body))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

const GOOD: Entry[] = [
  { name: 'evidence/' },
  { name: 'evidence/result.json', body: JSON.stringify({ schemaVersion: '1', verdict: 'passed', criteria: [], environment: { execution: 'containerised', versions: { qare: '2026.12.0', node: '22.0.0', nareContract: 1 } } }) },
  { name: 'evidence/checks/' },
  { name: 'evidence/checks/c1/output.txt', body: 'hello\n' },
]

function check(stream: Buffer) {
  return checkEvidenceStream(bufferSource(stream), 0, stream.length)
}

test('a stream of regular files and directories under evidence/ passes, and extracts to a fresh directory', () => {
  const stream = tar(GOOD)
  const checked = check(stream)
  expect(checked.ok).toBe(true)
  if (!checked.ok) return
  expect(checked.entries.map((entry) => entry.path)).toEqual(['evidence', 'evidence/result.json', 'evidence/checks', 'evidence/checks/c1/output.txt'])
  const dir = scratch()
  const { written } = extractEvidenceStream(bufferSource(stream), checked.entries, join(dir, 'evidence'))
  expect(written).toBe(2)
  expect(readFileSync(join(dir, 'evidence/checks/c1/output.txt'), 'utf8')).toBe('hello\n')
})

test('a crafted stream with a link, an absolute path and a path outside evidence/ is refused whole, and nothing is written (#314)', () => {
  // The three the phase 2 criterion names, alone and together: each refuses
  // the whole stream, naming the rule, even when every other entry is fine.
  const crafted: Array<[Entry, RegExp]> = [
    [{ name: 'evidence/key', type: '2', linkname: '/home/runner/.ssh/id_rsa' }, /"evidence\/key" is a symbolic link/],
    [{ name: 'evidence/hard', type: '1', linkname: 'evidence/result.json' }, /"evidence\/hard" is a hard link/],
    [{ name: '/etc/cron.d/qare', body: '* * * * * root true\n' }, /"\/etc\/cron.d\/qare" is an absolute path/],
    [{ name: 'workflow.yml', body: 'on: push\n' }, /"workflow.yml" is outside evidence\//],
    [{ name: 'evidence/../../.git/config', body: '[core]\n' }, /climbs out with \.\./],
  ]
  for (const [entry, rule] of crafted) {
    const checked = check(tar([...GOOD, entry]))
    expect(checked.ok, entry.name).toBe(false)
    if (checked.ok) continue
    expect(checked.rule).toMatch(rule)
  }
  // All three in one stream: refused at the first, and the collector writes nothing at all.
  const all = tar([...GOOD, crafted[0]![0], crafted[2]![0], crafted[3]![0]])
  expect(check(all).ok).toBe(false)
})

test('devices, FIFOs, sparse files and global headers are refused by kind', () => {
  for (const [type, kind] of [['3', 'a character device'], ['4', 'a block device'], ['6', 'a FIFO'], ['S', 'a sparse file'], ['g', 'a global extended header']] as const) {
    const checked = check(tar([...GOOD, { name: 'evidence/odd', type }]))
    expect(checked.ok).toBe(false)
    if (!checked.ok) expect(checked.rule).toContain(kind)
  }
})

test('a path named twice, a file under a file, and a directory with content are refused', () => {
  const twice = check(tar([...GOOD, { name: 'evidence/result.json', body: '{}' }]))
  expect(twice.ok === false && twice.rule).toMatch(/appears twice/)
  const under = check(tar([...GOOD, { name: 'evidence/checks/c1/output.txt/inner', body: 'x' }]))
  expect(under.ok === false && under.rule).toMatch(/which is a file/)
  const content = check(tar([...GOOD, { name: 'evidence/dir', type: '5', body: 'x' }]))
  expect(content.ok === false && content.rule).toMatch(/carries content/)
})

test('the stream must end, fit, pass its checksums, and stay within its bounds', () => {
  const stream = tar(GOOD)
  const noEnd = stream.subarray(0, stream.length - 1024)
  expect(check(noEnd)).toEqual({ ok: false, rule: 'the stream has no end-of-archive block' })
  expect(checkEvidenceStream(bufferSource(stream), 0, stream.length + 512)).toEqual({ ok: false, rule: 'the stream is longer than the output disk' })
  const corrupt = Buffer.from(stream)
  corrupt[3] = 0x41
  expect(check(corrupt)).toEqual({ ok: false, rule: 'a header block fails its checksum' })
  const bytes = checkEvidenceStream(bufferSource(stream), 0, stream.length, { maxBytes: 10, maxEntries: 100 })
  expect(bytes.ok === false && bytes.rule).toMatch(/more than 10 bytes/)
  const entries = checkEvidenceStream(bufferSource(stream), 0, stream.length, { maxBytes: 1_000_000, maxEntries: 2 })
  expect(entries.ok === false && entries.rule).toMatch(/more than 2 entries/)
  expect(check(tar([{ name: 'evidence-elsewhere/x', body: 'x' }])).ok).toBe(false)
  expect(check(tar([{ name: 'evidence/x', body: 'x' }]))).toEqual({ ok: false, rule: 'the stream carries no evidence directory' })
})

test('long names arrive through pax and GNU headers, and a pax header may not smuggle a link path', () => {
  const long = `evidence/${'d'.repeat(120)}/file.txt`
  const viaPax = Buffer.concat([
    header('evidence/', '5', 0),
    header('PaxHeader', 'x', pax({ path: long }).length),
    pad(pax({ path: long })),
    header('ignored-short-name', '0', 2),
    pad(Buffer.from('ok')),
    Buffer.alloc(1024),
  ])
  const checked = check(viaPax)
  expect(checked.ok && checked.entries.map((entry) => entry.path)).toEqual(['evidence', long])
  const gnu = Buffer.concat([
    header('evidence/', '5', 0),
    header('././@LongLink', 'L', Buffer.byteLength(`${long}\0`)),
    pad(Buffer.from(`${long}\0`)),
    header('short', '0', 0),
    Buffer.alloc(1024),
  ])
  expect(check(gnu).ok).toBe(true)
  const prefixed = tar([{ name: 'evidence/' }, { name: 'file.txt', prefix: 'evidence/deep', body: 'x' }])
  expect(check(prefixed).ok && (check(prefixed) as { entries: Array<{ path: string }> }).entries[1]?.path).toBe('evidence/deep/file.txt')
  const linkpath = Buffer.concat([header('evidence/', '5', 0), header('PaxHeader', 'x', pax({ linkpath: '/etc/shadow' }).length), pad(pax({ linkpath: '/etc/shadow' })), header('evidence/a', '0', 0), Buffer.alloc(1024)])
  expect(check(linkpath)).toEqual({ ok: false, rule: 'an extended header carries "linkpath", which the extractor does not accept' })
})

test('a real tar of an evidence directory, as the guest agent makes it, passes', () => {
  const dir = scratch()
  mkdirSync(join(dir, 'evidence/checks/c1'), { recursive: true })
  writeFileSync(join(dir, 'evidence/result.json'), '{}')
  writeFileSync(join(dir, `evidence/checks/c1/${'n'.repeat(150)}.txt`), 'long name')
  const checked = check(guestArchive(dir))
  expect(checked.ok, checked.ok ? '' : checked.rule).toBe(true)
})

function guestArchive(dir: string): Buffer {
  // GNU tar in the guest; on macOS bsdtar, told to leave out the AppleDouble entries it would add (the rules refuse them).
  const made = spawnSync('tar', ['--format=pax', '--no-xattrs', '-C', dir, '-cf', '-', 'evidence'], { maxBuffer: 1 << 24, env: { ...process.env, COPYFILE_DISABLE: '1' } })
  expect(made.status, made.stderr?.toString()).toBe(0)
  return made.stdout
}

function disk(stream: Buffer, exit = 0): Buffer {
  const head = Buffer.alloc(OUTPUT_HEADER_BYTES)
  head.write(`QARE-VM-OUTPUT 1\nexit ${exit}\nbytes ${stream.length}\n`, 0, 'latin1')
  return Buffer.concat([head, stream, Buffer.alloc(8192)])
}

const BOUNDARY = { mode: 'block' as const, boundary: 'vm' as const, network: 'none' as const, monitor: { name: 'firecracker', version: 'v1.18.0' }, image: 'ghcr.io/vividynamics/qare-vm@sha256:' + 'a'.repeat(64) }

test('the header names the exit and the length, and a disk with none is no evidence at all', () => {
  expect(readOutputHeader(disk(tar(GOOD), 2))).toEqual({ exit: 2, bytes: tar(GOOD).length })
  expect(readOutputHeader(Buffer.alloc(OUTPUT_HEADER_BYTES))).toBeUndefined()
  expect(readOutputHeader(Buffer.from('something else\n'))).toEqual({ problem: 'the output disk does not start with the header the guest agent writes' })
})

test('collect writes the evidence, drops a boundary.json the guest wrote, writes the runner\'s own, and records the boundary in result.json', async () => {
  const dir = scratch()
  writeFileSync(join(dir, 'output.img'), disk(tar([...GOOD, { name: 'evidence/boundary.json', body: '{"boundary":"forged"}' }, { name: 'evidence/policy.json', body: '{}' }])))
  const outcome = await collectEvidence({ output: join(dir, 'output.img'), evidenceDir: join(dir, 'evidence'), boundary: BOUNDARY })
  expect(outcome).toEqual({ ok: true, verdict: 'passed', guestExit: 0, written: 2, dropped: ['evidence/boundary.json', 'evidence/policy.json'] })
  const boundary = JSON.parse(readFileSync(join(dir, 'evidence/boundary.json'), 'utf8'))
  expect(boundary).toEqual({ schemaVersion: '1', ...BOUNDARY, guestExit: 0, complete: true })
  expect(existsSync(join(dir, 'evidence/policy.json'))).toBe(false)
  const result = loadResult(readFileSync(join(dir, 'evidence/result.json'), 'utf8'))
  expect(result.environment?.boundary).toEqual(BOUNDARY)
})

test('collect refuses, writing nothing, a crafted stream, a disk with no stream, and an evidence directory already there', async () => {
  const dir = scratch()
  writeFileSync(join(dir, 'crafted.img'), disk(tar([...GOOD, { name: 'evidence/key', type: '2', linkname: '/root' }])))
  const crafted = await collectEvidence({ output: join(dir, 'crafted.img'), evidenceDir: join(dir, 'evidence'), boundary: BOUNDARY })
  expect(crafted).toEqual({ ok: false, reason: 'the guest\'s evidence stream was refused whole: "evidence/key" is a symbolic link, and the stream may carry only regular files and directories', guestExit: 0 })
  expect(existsSync(join(dir, 'evidence'))).toBe(false)
  writeFileSync(join(dir, 'empty.img'), Buffer.alloc(OUTPUT_HEADER_BYTES * 4))
  expect(await collectEvidence({ output: join(dir, 'empty.img'), evidenceDir: join(dir, 'evidence'), boundary: BOUNDARY })).toEqual({ ok: false, reason: 'the guest wrote no evidence stream to its output disk' })
  // A link the checkout carried where the evidence goes is never followed.
  mkdirSync(join(dir, 'elsewhere'))
  symlinkSync(join(dir, 'elsewhere'), join(dir, 'evidence'))
  writeFileSync(join(dir, 'good.img'), disk(tar(GOOD)))
  const laid = await collectEvidence({ output: join(dir, 'good.img'), evidenceDir: join(dir, 'evidence'), boundary: BOUNDARY })
  expect(laid.ok).toBe(false)
  expect(readdirSync(join(dir, 'elsewhere'))).toEqual([])
})

test('collect blocks a run that wrote no result, naming the exit the guest reported', async () => {
  const dir = scratch()
  writeFileSync(join(dir, 'output.img'), disk(tar([{ name: 'evidence/' }, { name: 'evidence/log.txt', body: 'x' }]), 4))
  expect(await collectEvidence({ output: join(dir, 'output.img'), evidenceDir: join(dir, 'evidence'), boundary: BOUNDARY }))
    .toEqual({ ok: false, reason: 'the run in the VM exited 4 and wrote no readable result.json', guestExit: 4 })
})

test('a result names only a boundary the runner writes', () => {
  const base = { schemaVersion: '1', verdict: 'passed', criteria: [], environment: { execution: 'containerised', versions: { qare: '1', node: '22', nareContract: 1 } } }
  const withBoundary = (boundary: unknown) => JSON.stringify({ ...base, environment: { ...base.environment, boundary } })
  expect(loadResult(withBoundary({ mode: 'block', boundary: 'none' })).environment?.boundary).toEqual({ mode: 'block', boundary: 'none' })
  expect(() => loadResult(withBoundary({ mode: 'record', boundary: 'vm' }))).toThrow(/unknown mode "record"/)
  expect(() => loadResult(withBoundary({ mode: 'block', boundary: 'container' }))).toThrow(/unknown boundary "container"/)
  expect(() => loadResult(withBoundary({ mode: 'block', boundary: 'vm', network: 'open' }))).toThrow(/network/)
  expect(loadResult(withBoundary({ mode: 'block', boundary: 'vm', network: 'allow-list', refused: ['x.example (dns)'], incomplete: ['cut'] })).environment?.boundary).toEqual({
    mode: 'block',
    boundary: 'vm',
    network: 'allow-list',
    refused: ['x.example (dns)'],
    incomplete: ['cut'],
  })
  expect(() => loadResult(withBoundary({ mode: 'block', boundary: 'vm', refused: [1] }))).toThrow(/refused/)
  expect(loadResult(JSON.stringify(base)).environment?.boundary).toBeUndefined()
})

// Phase 3: the images the runner pulled and handed in, by digest, and what
// could not be known before a build ran, are the runner's to record.
test('collect records the images the runner handed in, by digest, in its own boundary.json and nowhere the guest wrote', async () => {
  const dir = scratch()
  writeFileSync(join(dir, 'output.img'), disk(tar(GOOD)))
  const images = {
    images: [
      { ref: 'busybox:1.36', digest: `sha256:${'b'.repeat(64)}`, for: ['head service web (Dockerfile), FROM busybox:1.36'], handedIn: true },
      { ref: 'ghcr.io/acme/app:base', for: ['base.image'], handedIn: false, reason: 'docker pull exited 1: manifest unknown' },
    ],
    unresolved: [{ for: 'head service api', reason: 'its Dockerfile /repo/api/Dockerfile could not be read' }],
  }
  const outcome = await collectEvidence({ output: join(dir, 'output.img'), evidenceDir: join(dir, 'evidence'), boundary: BOUNDARY, images })
  expect(outcome.ok).toBe(true)
  const boundary = JSON.parse(readFileSync(join(dir, 'evidence/boundary.json'), 'utf8'))
  expect(boundary).toEqual({ schemaVersion: '1', ...BOUNDARY, images: images.images, unresolvedImages: images.unresolved, guestExit: 0, complete: true })
  // result.json carries the boundary, not the image list.
  expect(loadResult(readFileSync(join(dir, 'evidence/result.json'), 'utf8')).environment?.boundary).toEqual(BOUNDARY)
})

// Phase 4: the network boundary. What left the VM is the runner's record,
// and it decides what the verdict can be.
const PROVEN: Entry[] = [
  { name: 'evidence/' },
  {
    name: 'evidence/result.json',
    body: JSON.stringify({
      schemaVersion: '1',
      verdict: 'passed',
      criteria: [{ id: 'reached', outcome: 'proven', evidence: ['checks/c1/output.txt'] }],
      environment: { execution: 'containerised', versions: { qare: '2026.12.0', node: '22.0.0', nareContract: 1 } },
    }),
  },
  { name: 'evidence/checks/' },
  { name: 'evidence/checks/c1/output.txt', body: 'hello\n' },
]
const POLICY = boundaryPolicyOf([{ label: '.qa', profile: validateProfileConfig({ target: { url: url('https', 'staging.example.com'), health: { http: '/up', timeout: '30s' } }, outbound: { hosts: ['registry.example.org'] } }) }])
function firewall(refused: unknown[] = [], ipv6 = 0): string {
  const set = (name: string, elem: unknown[]) => ({ set: { family: 'inet', name, table: 'qare_vm', size: 4096, ...(elem.length === 0 ? {} : { elem }) } })
  return JSON.stringify({
    nftables: [
      set('passed', [{ elem: { val: { concat: ['93.184.215.14', 'tcp', 443] }, counter: { packets: 2, bytes: 120 } } }]),
      set('refused', refused),
      set('refused_other', []),
      { counter: { family: 'inet', name: 'guest_ipv6', table: 'qare_vm', packets: ipv6, bytes: 0 } },
      { counter: { family: 'inet', name: 'guest_frames', table: 'qare_vm', packets: 0, bytes: 0 } },
    ],
  })
}
const LOOKUPS = [{ name: 'registry.example.org', type: 'A', allowed: true, entry: 'registry.example.org', addresses: ['93.184.215.14'], count: 1 }]

test('collect writes the policy and the network record beside the evidence, and a run that kept to the list keeps its verdict (#314)', async () => {
  const dir = scratch()
  writeFileSync(join(dir, 'output.img'), disk(tar([...PROVEN, { name: 'evidence/policy.json', body: '{"allowed":["*"]}' }])))
  const outcome = await collectEvidence({
    output: join(dir, 'output.img'),
    evidenceDir: join(dir, 'evidence'),
    boundary: { ...BOUNDARY, network: undefined } as never,
    network: { policy: POLICY, resolver: { schemaVersion: '1', lookups: LOOKUPS, malformed: 0, complete: true }, firewall: parseFirewallRecord(firewall()) },
  })
  expect(outcome).toMatchObject({ ok: true, verdict: 'passed', dropped: ['evidence/policy.json'] })
  expect(JSON.parse(readFileSync(join(dir, 'evidence/policy.json'), 'utf8'))).toEqual(POLICY)
  const boundary = JSON.parse(readFileSync(join(dir, 'evidence/boundary.json'), 'utf8'))
  expect(boundary).toMatchObject({
    boundary: 'vm',
    network: 'allow-list',
    allowed: ['staging.example.com', 'registry.example.org'],
    lookups: LOOKUPS,
    connections: [{ address: '93.184.215.14', protocol: 'tcp', port: 443, names: ['registry.example.org'], allowed: true, packets: 2 }],
    proxied: [],
    silent: 0,
    ipv6Packets: 0,
    complete: true,
  })
  expect(boundary.refused).toBeUndefined()
  const result = loadResult(readFileSync(join(dir, 'evidence/result.json'), 'utf8'))
  expect(result.verdict).toBe('passed')
  const observations = { allowed: boundary.allowed, lookups: ['A registry.example.org'], proxied: [], truncated: false }
  expect(result.environment?.boundary).toMatchObject({ boundary: 'vm', network: 'allow-list', observations })
  const altered = (changes: object) => JSON.stringify({
    ...result,
    environment: { ...result.environment, boundary: { ...result.environment?.boundary, observations: { ...observations, ...changes } } },
  })
  expect(() => loadResult(altered({ lookups: [123] }))).toThrow(/observations/)
  expect(() => loadResult(altered({ allowed: Array(25).fill('one') }))).toThrow(/observations/)
  expect(() => loadResult(altered({ truncated: 'false' }))).toThrow(/observations/)
})

// Replay the public resolver and proxy observation from Actions run
// 51240032209 in #566. Keep the two checkouts local. The extra denied
// question exercises a refusal, which that hosted run did not have.
test('the verifier sees the hosted VM observation and refusal alongside distinct base and head run evidence (#565)', async () => {
  const guest = scratch()
  const host = scratch()
  const base = scratch()
  for (const [root, heading] of [[guest, 'Acceptance criteria'], [base, 'Done when']] as const) {
    mkdirSync(join(root, '.github'))
    writeFileSync(join(root, '.github/pull_request_template.md'), '<!--\n## ' + heading + '\n-->\n')
  }
  const text = 'The template collects exactly one supplied bullet'
  await runJob({
    id: 'compare', repoPath: guest, baseRef: 'before', headRef: 'after', post: 'none',
    evidenceDir: join(guest, 'evidence'), criteria: [{ id: 'template', text, checks: [{ kind: 'pr-template' }] }],
    profile: { inline: {
      app: {
        boot: { compose: 'compose.qa.yaml', service: 'web' }, health: { http: url('http', 'localhost:3000/up'), timeout: '30s' },
        seed: { command: 'true' }, login: { fixture: 'fixtures/users.yml', role: 'admin' },
      },
      stubs: [], visual: { widths: [], themes: [] }, suites: [], base: { criteria: 'all' },
    } },
  }, { runCompose: async () => ({ code: 0, stdout: '', stderr: '' }), probe: async () => ({ ok: true }), base: { repoPath: base } })
  const output = join(host, 'output.img')
  writeFileSync(output, disk(guestArchive(guest)))
  const name = 'en.wikipedia.org'
  const address = '208.80.153.224'
  const policy = boundaryPolicyOf([{ label: '.qa', profile: validateProfileConfig({ target: { url: url('https', name), health: { http: '/', timeout: '30s' } } }) }])
  const evidenceDir = join(host, 'evidence')
  const outcome = await collectEvidence({
    output, evidenceDir, boundary: BOUNDARY,
    network: {
      policy,
      resolver: {
        schemaVersion: '1', malformed: 0, complete: true,
        lookups: [
          { name, type: 'A', allowed: true, entry: name, addresses: [address], count: 1 },
          { name: 'denied.example', type: 'A', allowed: false, count: 1 },
        ],
        proxy: { connections: [{ name, address, port: 443, protocol: 'https', allowed: true, count: 1 }], silent: 0, capped: false },
      },
      firewall: { passed: [{ address, protocol: 'tcp', port: 443, packets: 1 }], refused: [], ipv6Packets: 0, otherFrames: 0, full: [] },
    },
  })
  expect(outcome).toMatchObject({ ok: true, verdict: 'refused' })
  const executed = loadResult(readFileSync(join(evidenceDir, 'result.json'), 'utf8'))
  const verifier = new FakeAgentRunner([{ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify({ findings: [] }) }])
  const { result } = await judgeExecuted(executed, { verifier, texts: { template: text }, diff: 'd', executeJob: 'failure' })
  expect(result.verdict).toBe('refused')
  expect(verifier.requests).toHaveLength(1)
  const input = JSON.parse(verifier.requests[0]!.prompt.split('\n').at(-1)!)
  expect(input.runEvidence).toMatchObject({
    executeJob: 'failure',
    vm: { complete: true, refused: ['denied.example (dns)'], observations: { allowed: [name], lookups: ['A ' + name], proxied: [name] } },
  })
  expect(input.criteria).toHaveLength(2)
  for (const [i, side, heading] of [[0, 'head', '## Acceptance criteria'], [1, 'base', '## Done when']] as const) {
    const path = side + '/checks/template/0/pr-template.json'
    expect(input.criteria[i].side ?? 'head').toBe(side)
    expect(input.criteria[i].evidence).toEqual([path])
    expect(JSON.parse(readFileSync(join(evidenceDir, path), 'utf8')).heading).toBe(heading)
  }
})

test('network observations separate allowed queries and carried connections and cap unique values (#565)', () => {
  const proxied = { address: '192.0.2.1', port: 443, protocol: 'https' as const, allowed: true, count: 1 }
  const summary = networkObservations({
    allowed: Array.from({ length: 25 }, (_, i) => 'cdn' + i),
    lookups: [...LOOKUPS, ...LOOKUPS, { ...LOOKUPS[0]!, name: '_http._tcp.registry.example.org', type: 'SRV' }, { ...LOOKUPS[0]!, name: 'denied', allowed: false }],
    proxied: [proxied, { ...proxied, name: 'registry.example.org' }, { ...proxied, name: 'denied', allowed: false }],
  })
  expect(summary).toMatchObject({ lookups: ['A registry.example.org', 'SRV _http._tcp.registry.example.org'], proxied: ['192.0.2.1', 'registry.example.org'], truncated: true })
  expect(summary.allowed).toHaveLength(24)
})

test('collect refuses the whole run for an undeclared destination, naming each in boundary.json and result.json (#314)', async () => {
  const dir = scratch()
  writeFileSync(join(dir, 'output.img'), disk(tar(PROVEN)))
  const outcome = await collectEvidence({
    output: join(dir, 'output.img'),
    evidenceDir: join(dir, 'evidence'),
    boundary: BOUNDARY,
    network: {
      policy: POLICY,
      resolver: { schemaVersion: '1', lookups: [...LOOKUPS, { name: 'exfil.example.net', type: 'A', allowed: false, count: 3 }], malformed: 0, complete: true },
      firewall: parseFirewallRecord(firewall([{ elem: { val: { concat: ['203.0.113.7', 'tcp', 4444] }, counter: { packets: 6, bytes: 360 } } }], 2)),
    },
  })
  expect(outcome).toMatchObject({ ok: true, verdict: 'refused' })
  const refused = ['exfil.example.net (dns)', '203.0.113.7:4444 (tcp, literal address)', 'IPv6 (2 packets)']
  expect(JSON.parse(readFileSync(join(dir, 'evidence/boundary.json'), 'utf8')).refused).toEqual(refused)
  const result = loadResult(readFileSync(join(dir, 'evidence/result.json'), 'utf8'))
  expect(result.verdict).toBe('refused')
  expect(result.criteria[0]?.outcome).toBe('proven')
  expect(result.environment?.boundary?.refused).toEqual(refused)
})

test('collect leaves a passing run blocked when the resolver\'s record could not be read (#314)', async () => {
  const dir = scratch()
  writeFileSync(join(dir, 'output.img'), disk(tar(PROVEN)))
  const outcome = await collectEvidence({ output: join(dir, 'output.img'), evidenceDir: join(dir, 'evidence'), boundary: BOUNDARY, network: { policy: POLICY, resolver: undefined, firewall: parseFirewallRecord(firewall()) } })
  expect(outcome).toMatchObject({ ok: true, verdict: 'blocked' })
  expect(JSON.parse(readFileSync(join(dir, 'evidence/boundary.json'), 'utf8'))).toMatchObject({ complete: false, incomplete: ["the resolver's record could not be read: it stopped before the VM did"] })
  const result = loadResult(readFileSync(join(dir, 'evidence/result.json'), 'utf8'))
  expect(result.criteria[0]).toMatchObject({ outcome: 'unverified', reason: expect.stringContaining("the VM boundary's record is not whole") })
  expect(result.environment?.boundary?.incomplete).toEqual(["the resolver's record could not be read: it stopped before the VM did"])
})

// The build cache's way out of the VM (#314, phase 6): main_execute's run
// inside the guest exports its layers, and the guest writes them to a disk of
// their own as one tar stream under cache/, read after the VM has stopped by
// the same rules as the evidence. Nothing in it is a verdict: a stream that
// breaks a rule saves no cache, and the run is unaffected.

const CACHE: Entry[] = [
  { name: 'cache/' },
  { name: 'cache/web/' },
  { name: 'cache/web/index.json', body: '{"schemaVersion":2,"manifests":[]}' },
  { name: 'cache/web/blobs/sha256/abc', body: 'layer bytes' },
]

test('a build cache stream under cache/ extracts to a fresh directory, held to the evidence stream\'s rules (#314, phase 6)', async () => {
  const dir = scratch()
  writeFileSync(join(dir, 'cache.img'), disk(tar(CACHE)))
  const outcome = await collectCacheStream({ output: join(dir, 'cache.img'), into: join(dir, 'qare-build-cache-new') })
  expect(outcome).toEqual({ ok: true, written: 2, bytes: Buffer.byteLength('{"schemaVersion":2,"manifests":[]}') + Buffer.byteLength('layer bytes') })
  expect(readFileSync(join(dir, 'qare-build-cache-new/web/index.json'), 'utf8')).toBe('{"schemaVersion":2,"manifests":[]}')
  expect(readFileSync(join(dir, 'qare-build-cache-new/web/blobs/sha256/abc'), 'utf8')).toBe('layer bytes')
  // The evidence stream's root is not the cache's, and the cache's is not the evidence's.
  expect(checkEvidenceStream(bufferSource(tar(CACHE)), 0, tar(CACHE).length)).toEqual({ ok: false, rule: '"cache/" is outside evidence/' })
  expect(checkEvidenceStream(bufferSource(tar(GOOD)), 0, tar(GOOD).length, CACHE_STREAM_BOUNDS, CACHE_ROOT)).toEqual({ ok: false, rule: '"evidence/" is outside cache/' })
})

test('a crafted cache stream, a disk with no stream and a directory already there save no cache, and write nothing (#314, phase 6)', async () => {
  const dir = scratch()
  const into = join(dir, 'qare-build-cache-new')
  for (const [entry, reason] of [
    [{ name: 'cache/web/index.json', type: '2', linkname: '/home/runner/.ssh/id_rsa' }, 'the guest\'s build cache stream was refused whole: "cache/web/index.json" is a symbolic link, and the stream may carry only regular files and directories'],
    [{ name: 'evidence/result.json', body: '{}' }, 'the guest\'s build cache stream was refused whole: "evidence/result.json" is outside cache/'],
    [{ name: '/etc/cron.d/qare', body: 'x' }, 'the guest\'s build cache stream was refused whole: "/etc/cron.d/qare" is an absolute path'],
  ] as const) {
    writeFileSync(join(dir, 'cache.img'), disk(tar([...CACHE.slice(0, 2), entry])))
    expect(await collectCacheStream({ output: join(dir, 'cache.img'), into })).toEqual({ ok: false, reason })
    expect(existsSync(into)).toBe(false)
  }
  writeFileSync(join(dir, 'empty.img'), Buffer.alloc(OUTPUT_HEADER_BYTES * 4))
  expect(await collectCacheStream({ output: join(dir, 'empty.img'), into })).toEqual({ ok: false, reason: 'the guest wrote no build cache stream to its cache disk' })
  expect(existsSync(into)).toBe(false)
  // A link standing where the cache goes is never followed.
  mkdirSync(join(dir, 'elsewhere'))
  symlinkSync(join(dir, 'elsewhere'), into)
  writeFileSync(join(dir, 'cache.img'), disk(tar(CACHE)))
  expect(await collectCacheStream({ output: join(dir, 'cache.img'), into })).toEqual({ ok: false, reason: `the build cache directory ${into} is already there, so the guest's cache was not laid over it` })
  expect(readdirSync(join(dir, 'elsewhere'))).toEqual([])
  // Bounded, as the evidence is: a cache past its bound is no cache.
  rmSync(into)
  expect(await collectCacheStream({ output: join(dir, 'cache.img'), into, bounds: { maxBytes: 4, maxEntries: 100 } })).toEqual({ ok: false, reason: 'the guest\'s build cache stream was refused whole: the stream carries more than 4 bytes' })
  expect(CACHE_STREAM_BOUNDS.maxBytes).toBeGreaterThan(2 * 1024 * 1024 * 1024)
})
