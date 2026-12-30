import dns from 'node:dns'
import { once } from 'node:events'
import { createServer } from 'node:http'

// Serve the selected example on loopback. Keep the profile's host names so
// the server can see which one the health probe and the HTTP check reached.
// Run one site at a time in this process. Only name resolution is stubbed.
export async function withExampleSite(config, host, exercise) {
  const requests = []
  const server = createServer((req, res) => {
    const hostname = req.headers.host?.split(':')[0]
    const ok = hostname === host && req.method === 'GET' && ['/up', '/site'].includes(req.url)
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' })
    requests.push([req.method, req.url, hostname, res.statusCode])
    res.end(JSON.stringify({ hostname }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const lookup = dns.lookup
  try {
    dns.lookup = (hostname, ...args) => {
      if (hostname !== host) throw new Error(`unexpected host ${hostname}`)
      return lookup('127.0.0.1', ...args)
    }
    const { port } = server.address()
    await exercise({
      config: config.replaceAll(/https:\/\/([a-z0-9{}.:-]+\.example\.test)/g, `http://$1:${port}`),
      url: `http://${host}:${port}`,
      requests,
    })
  } finally {
    dns.lookup = lookup
    await new Promise((resolve) => server.close(resolve))
  }
}
