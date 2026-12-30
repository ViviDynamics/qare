import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'vitest'

/** A disposable deployment under a path prefix, including health and a real criterion. */
export async function deployment(t: TestContext, report: (response: ServerResponse, visit: number, path: string) => void) {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-deployment-'))
  const requests: string[] = []
  let visit = 0
  const server = createServer((request, response) => {
    const path = request.url!
    requests.push(path)
    if (path === '/shop/up' || path === '/shop/site') response.end('ok')
    else report(response, ++visit, path)
  })
  t.onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(repoPath, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('expected a loopback port')
  return { repoPath, evidenceDir: join(repoPath, 'evidence'), requests, url: `http://127.0.0.1:${address.port}/shop` }
}
