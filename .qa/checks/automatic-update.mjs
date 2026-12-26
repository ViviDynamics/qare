import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import './source.mjs'

// node -- .qa/checks/automatic-update.mjs in the web image. Real Chromium,
// the checkout's flow driver, and a single page on the cell's loopback.
const { makePlaywrightFlowSession } = await import('../../packages/core/src/flow-playwright.ts')
const { runFlowCheck } = await import('../../packages/core/src/flow.ts')
const { assertionRows } = await import('../../packages/core/src/snapshot.ts')

for (const automatic of [true, false]) {
  const requests = []
  let completed = false
  const server = createServer((request, response) => {
    if (request.url === '/favicon.ico') return response.writeHead(204).end()
    requests.push(request.method + ' ' + request.url)
    if (request.method === 'POST' && request.url === '/export') {
      setTimeout(() => {
        completed = true
        response.end(JSON.stringify({ status: 'Ready', count: '4 tasks' }))
      }, 1200)
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end(`<!doctype html><button>Start job</button>
      <table><thead><tr><th>Job</th><th>Status</th><th>Tasks</th></tr></thead>
      <tbody><tr><td>Export 1</td><td>Idle</td><td>Pending</td></tr></tbody></table>
      <script>
        document.querySelector('button').onclick = async () => {
          const cells = document.querySelector('tbody tr').cells
          cells[1].textContent = 'Queued'
          const result = await (await fetch('/export', { method: 'POST' })).json()
          if (${automatic}) {
            cells[1].textContent = result.status
            cells[2].textContent = result.count
          }
        }
      </script>`)
  })
  const session = await makePlaywrightFlowSession({ assertTimeoutMs: 4000 })
  const outDir = await mkdtemp(join(tmpdir(), 'qare-update-'))
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const result = await runFlowCheck({
      outDir, page: session.page, recording: false,
      actions: [
        { action: 'open', url },
        { action: 'click', element: { role: 'button', name: 'Start job' } },
        { action: 'assertText', text: 'Ready' },
      ],
    })
    const log = await readFile(join(outDir, 'actions.log'), 'utf8')
    const record = JSON.parse(await readFile(join(outDir, 'assert-2.json'), 'utf8'))
    const rows = automatic ? record.tableRows : assertionRows(record.snapshot, 'Queued')
    console.log('Chromium', JSON.stringify({ automatic, requests, completed, outcome: result.outcome, reason: result.reason, rows }))
    console.log('actions.log\n' + log)
    assert.deepEqual(requests, ['GET /', 'POST /export'])
    assert.equal(completed, true)
    assert.equal(rows.length, 1)
    const [row] = rows
    assert.deepEqual(row.headers, ['Job', 'Status', 'Tasks'])
    const queued = ['Export 1', 'Queued', 'Pending']
    if (automatic) {
      assert.equal(result.outcome, 'passed')
      assert.deepEqual(row.whileWaiting, queued)
      assert.deepEqual(row.cells, ['Export 1', 'Ready', '4 tasks'])
      assert.match(log, /appeared without another driver action/)
    } else {
      assert.equal(result.outcome, 'failed')
      assert.match(result.reason, /"Ready" is not visible/)
      assert.deepEqual(row.cells, queued)
      assert.doesNotMatch(log, /appeared without another driver action/)
    }
  } finally {
    server.close()
    server.closeAllConnections()
    await session.dispose()
    await rm(outDir, { recursive: true, force: true })
  }
}
