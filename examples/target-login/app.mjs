// A throwaway editor instance for scripts/target-login.mjs. Bind it to loopback only.
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'

export function editorApp({ password, token, acceptCode }) {
  const pending = new Set()
  return createServer(async (req, res) => {
    function reply(status, body) {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(body)
    }
    const route = `${req.method} ${req.url}`
    if (route === 'GET /shop/up') return reply(200, 'Ready')
    if (route === 'GET /shop/api/draft') {
      if (req.headers.authorization !== `Bearer ${token}`) return reply(401, 'Unauthorized')
      return reply(200, 'Your saved draft')
    }
    if (route === 'GET /shop/login') {
      return reply(200, `<form method="post">
        <label>Name <input name="name"></label>
        <label>Password <input type="password" name="password" data-testid="password"></label>
        <button>Continue</button></form>`)
    }
    if (route === 'POST /shop/login') {
      const form = new URLSearchParams(await text(req))
      if (form.get('name') !== 'qa-editor' || form.get('password') !== password) return reply(401, 'Try again')
      const challenge = randomBytes(18).toString('hex')
      pending.add(challenge)
      res.setHeader('Set-Cookie', `step=${challenge}; Path=/shop; HttpOnly; SameSite=Strict`)
      return reply(200, `<form method="post" action="/shop/confirm">
        <label>Verification code <input name="code"></label>
        <button>Confirm</button></form>`)
    }
    if (route === 'POST /shop/confirm') {
      const form = new URLSearchParams(await text(req))
      const challenge = req.headers.cookie?.match(/(?:^|; )step=([a-f0-9]+)/)?.[1]
      if (!pending.delete(challenge) || !acceptCode(form.get('code'))) return reply(401, 'Try again')
      return reply(200, '<h1>Your saved draft</h1>')
    }
    reply(404, 'Missing page')
  })
}
