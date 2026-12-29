// Exercise the two documented profiles through the built CLI. Only DNS and
// the local server's scheme and port change. Both requests must carry the
// selected host, even when the same process checks two different targets.
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { main } from '../../packages/cli/dist/index.js'

for (const [example, name, host, other] of [
  ['pool', 'blue', 'blue.example.test', 'blue-static.example.test'],
  ['preview', 'pr-42', 'qa-pr-42.example.test', 'static.example.test'],
]) {
  test(`${example} targets send the health probe and check to the selected host (#609)`, async (t) => {
    const source = new URL(`../target-sets/${example}/.qa/`, import.meta.url)
    const config = await readFile(new URL('config.yml', source), 'utf8')
    const dir = await mkdtemp(join(tmpdir(), 'qare-set-'))
    const requests = []
    const server = createServer((req, res) => {
      const hostname = req.headers.host.split(':')[0]
      requests.push([hostname, req.url])
      res.writeHead(hostname === host ? 200 : 404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ hostname }))
    })
    t.after(async () => {
      server.close()
      await rm(dir, { recursive: true, force: true })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.mock.method(dns, 'lookup', (hostname, options, callback) => {
      assert.equal(hostname, host)
      const address = { address: '127.0.0.1', family: 4 }
      if (options.all) callback(null, [address])
      else callback(null, address.address, address.family)
    })
    await mkdir(join(dir, '.qa'))
    await writeFile(join(dir, '.qa', 'QA.md'), await readFile(new URL('QA.md', source)))
    const port = server.address().port
    await writeFile(join(dir, '.qa', 'config.yml'), config.replaceAll(/https:\/\/([a-z0-9{}.:-]+\.example\.test)/g, `http://$1:${port}`))
    const job = {
      id: 'target-example', repoPath: dir, baseRef: 'main', headRef: 'HEAD', profile: { path: '.qa' },
      evidenceDir: join(dir, 'evidence'), post: 'none',
      criteria: [{ id: 'served', text: 'The selected site answers', checks: [
        { kind: 'http', method: 'GET', path: '/site', expect: { status: 200, json: [{ path: 'hostname', equals: host }] } },
      ] }],
    }
    const jobPath = join(dir, 'job.json')
    await writeFile(jobPath, JSON.stringify(job))
    let text = ''
    const writer = { write: (chunk) => { text += chunk } }
    const args = ['--job', jobPath, '--target-name', name]
    assert.equal(await main(['boundary', 'policy', ...args], writer, writer), 0, text)
    assert.deepEqual(JSON.parse(text).allowed.map((it) => it.host).sort(), [host, other].sort())
    assert.equal(await main(['run', ...args], writer, writer), 0, text)
    const result = JSON.parse(await readFile(join(dir, 'evidence', 'result.json'), 'utf8'))
    assert.deepEqual(result.target, { name, url: `http://${host}:${port}`, hosts: [host, other], comparison: 'none' })
    assert.equal(result.criteria[0].outcome, 'proven')
    assert.deepEqual(requests, [[host, '/up'], [host, '/site']])
  })
}
