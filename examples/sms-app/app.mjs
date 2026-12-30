import { randomInt } from 'node:crypto'

// Each flow starts with a fresh browser. The phone number ties the two visits together.
const provider = 'http://sms.qa.test:9200'
const form = (action, label, fields) => `<form action="${action}" method="post">
  <label>Test number <input name="number" required></label>
  ${fields}
  <button>${label}</button>
</form>`
const page = (body, status = 200) => new Response(`<!doctype html><title>Test dashboard</title><main>${body}</main>`,
  { status, headers: { 'Content-Type': 'text/html' } })

export function createApp(request = fetch) {
  const pending = new Map()
  return async (path, method, body) => {
    // Only the app is published. Expose the catcher's three test operations at a fixed origin.
    if (path === '/up') return request(provider + '/ready')
    if (/^\/sms\/(?:leases|messages)(?:\?|$)/.test(path)) {
      return request(provider + path.slice(4), { method, body: method === 'POST' ? body : undefined, redirect: 'error' })
    }
    if (method === 'GET' && path === '/') return page(form('/send', 'Text me a code', ''))
    if (method === 'GET' && path === '/enter') return page(form('/verify', 'Continue', '<label>Code <input name="code" required></label>'))
    const fields = new URLSearchParams(body)
    const number = fields.get('number')
    if (method === 'POST' && path === '/send' && number) {
      const code = String(randomInt(100000, 1000000))
      const response = await request(provider + '/2010-04-01/Accounts/ACtest/Messages.json', {
        method: 'POST', redirect: 'error',
        body: new URLSearchParams({ From: 'Demo', To: number, Body: 'Your sign-in code is ' + code }),
      })
      if (!response.ok) return page('Could not send a code', 400)
      pending.set(number, code)
      return page('Check your text messages')
    }
    if (method === 'POST' && path === '/verify') {
      if (!number || !pending.has(number) || fields.get('code') !== pending.get(number)) return page('Try a new code', 403)
      pending.delete(number)
      return page('Welcome to your dashboard')
    }
    return page('Not found', 404)
  }
}
