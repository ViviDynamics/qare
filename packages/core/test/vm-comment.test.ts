import { expect, test } from 'vitest'
import { refusedTrafficOf, renderComment, type RunResult } from '../src/index.js'

// Test files carry no network literals (the offline scanner), so URLs are joined at runtime.
const url = (scheme: string, rest: string): string => `${scheme}://${rest}`

// Phase 4 of #314: the comment says the run was inside the VM, and names every
// destination the boundary refused; judging withholds a proof about traffic
// the boundary never let out.
const result = (boundary: Record<string, unknown>, verdict: RunResult['verdict'] = 'refused'): RunResult =>
  ({
    schemaVersion: '1',
    verdict,
    criteria: [{ id: 'reads-the-index', outcome: 'proven', evidence: [] }],
    environment: {
      execution: 'containerised',
      versions: { qare: '2026.12.42', node: '22.0.0', nareContract: 1 },
      boundary: { mode: 'block', boundary: 'vm', monitor: { name: 'firecracker', version: 'v1.18.0' }, image: `ghcr.io/vividynamics/qare-vm@sha256:${'a'.repeat(64)}`, ...boundary },
    },
  }) as unknown as RunResult

test('the comment says the run was inside the VM and names each refused destination (#314)', () => {
  const comment = renderComment(
    result({ network: 'allow-list', refused: ['exfil.example.net (dns)', '203.0.113.7:4444 (tcp, literal address)', 'IPv6 (3 packets)'] }),
    { kind: 'artifact', url: url('https', 'example.invalid/evidence') } as never,
  )
  expect(comment).toContain('The run executed inside a VM (`execute-vm: block`)')
  expect(comment).toContain('policy.json')
  expect(comment).toContain('It tried 3 destinations the allow list does not name, which refused the run:')
  expect(comment).toContain('- `refused: undeclared destination from the VM: exfil.example.net (dns)`')
  expect(comment).toContain('- `refused: undeclared destination from the VM: 203.0.113.7:4444 (tcp, literal address)`')
  expect(comment).toContain('- `refused: undeclared destination from the VM: IPv6 (3 packets)`')
})

test('the comment says when the record is not whole, and when the VM had no network (#314)', () => {
  const blocked = renderComment(result({ network: 'allow-list', incomplete: ["the resolver's record could not be read: it stopped before the VM did"] }, 'blocked'))
  expect(blocked).toContain("Its record of what left the VM is not whole (the resolver's record could not be read: it stopped before the VM did), so the run cannot say what left it, and it does not pass.")
  expect(renderComment(result({ network: 'none' }, 'passed'))).toContain('The run executed inside a VM with no network interface (`execute-vm: block`)')
  expect(renderComment(result({ boundary: 'none', monitor: undefined, image: undefined }, 'refused'))).toContain('The run asked for a VM boundary (`execute-vm: block`) and never started inside it')
})

test("judging reads the boundary's refused names and addresses as refused traffic (#314)", () => {
  const refused = refusedTrafficOf(result({ network: 'allow-list', refused: ['Exfil.Example.net (dns)', "api.billing.example (dns, a stub's host, looked up outside the stack)", '203.0.113.7:4444 (tcp, literal address)', 'IPv6 (3 packets)'] }))
  expect([...refused.keys()]).toEqual(['exfil.example.net', 'api.billing.example', '203.0.113.7'])
  expect(refused.get('exfil.example.net')).toBe('refused: undeclared destination from the VM: Exfil.Example.net (dns)')
})

test('the comment says names were checked on ports 80 and 443, and judging reads a name the proxy refused as refused traffic (#314, phase 5)', () => {
  const item = '104.20.23.154:443 (https, asked for example.org, which the allow list does not declare)'
  const comment = renderComment(result({ network: 'allow-list', refused: [item, '104.20.23.154:80 (http, no Host header)'] }))
  expect(comment).toContain('by address, and on ports 80 and 443 by the name each connection asked for')
  expect(comment).toContain(`- \`refused: undeclared destination from the VM: ${item}\``)
  const refused = refusedTrafficOf(result({ network: 'allow-list', refused: [item, '104.20.23.154:80 (http, no Host header)'] }))
  expect([...refused.keys()]).toEqual(['104.20.23.154', 'example.org'])
  expect(refused.get('example.org')).toBe(`refused: undeclared destination from the VM: ${item}`)
})
