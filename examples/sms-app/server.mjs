import { createServer } from 'node:http'
import { createApp } from './app.mjs'
import { createCatcher } from './catcher.mjs'

export function smsServer({ app, catcher }) {
  return createServer(async (req, res) => {
    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 16384) return res.writeHead(413).end()
      }
      const response = catcher
        ? req.url === '/ready' ? new Response('ready') : await catcher('http://sms.qa.test' + req.url, { method: req.method, body })
        : await app(req.url, req.method, body)
      res.writeHead(response.status, { 'Content-Type': response.headers.get('Content-Type') ?? 'text/plain' })
      res.end(await response.text())
    } catch {
      res.writeHead(503).end()
    }
  })
}

if (import.meta.main) {
  if (process.argv[2] === 'catcher') smsServer({ catcher: createCatcher() }).listen(9200, '0.0.0.0')
  else smsServer({ app: createApp() }).listen(3000, '0.0.0.0')
}
