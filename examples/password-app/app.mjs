// An app that signs in with an email and a password (#488): a sign-in form,
// a session cookie, and an Exports page only a signed-in user reaches. A
// visitor who opens /exports is sent to /signin?next=%2Fexports, and a
// signed-in user who opens /signin is sent on to /exports. The signed-in
// page echoes the password back, as a careless app might, so exploration's
// sweep is held to it. The account is the profile fixture's QA-only one.
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const PORT = 3000
const EMAIL = process.env.QA_EMAIL ?? 'owner@password-app.test'
const PASSWORD = process.env.QA_PASSWORD ?? 'owner-password-1'

/** Sessions by their cookie, each the email that signed in. */
const sessions = new Map()
let exports = 0

function signedIn(req) {
  const cookie = (req.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim().split('='))
    .find(([name]) => name === 'sid')
  return cookie === undefined ? undefined : sessions.get(cookie[1])
}

function page(res, status, title, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><html lang="en"><head><title>${title}</title></head><body><main>${body}</main></body></html>`)
}

function signInForm(res, status, next, alert = '') {
  page(
    res,
    status,
    'Sign in',
    `<h1>Sign in</h1>${alert === '' ? '' : `<p role="alert">${alert}</p>`}
<form method="post" action="/signin?next=${encodeURIComponent(next)}">
<label>Email <input type="email" name="email"></label>
<label>Password <input type="password" name="password"></label>
<button type="submit">Sign in</button>
</form>`,
  )
}

function body(req) {
  return new Promise((resolve) => {
    let text = ''
    req.on('data', (chunk) => (text += chunk))
    req.on('end', () => resolve(new URLSearchParams(text)))
  })
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://app')
  const user = signedIn(req)
  if (url.pathname === '/up') return page(res, 200, 'up', 'ok')
  if (url.pathname === '/') return user === undefined ? page(res, 200, 'Home', '<h1>Home</h1><a href="/signin">Sign in</a>') : redirect(res, '/exports')
  if (url.pathname === '/signin' && req.method === 'POST') {
    const form = await body(req)
    const next = url.searchParams.get('next') ?? '/exports'
    if (form.get('email') !== EMAIL || form.get('password') !== PASSWORD) return signInForm(res, 401, next, 'Email or password is incorrect.')
    const sid = randomBytes(16).toString('hex')
    sessions.set(sid, EMAIL)
    res.writeHead(303, { location: next.startsWith('/') ? next : '/exports', 'set-cookie': `sid=${sid}; HttpOnly; Path=/; SameSite=Lax` })
    return res.end()
  }
  if (url.pathname === '/signin') return user === undefined ? signInForm(res, 200, url.searchParams.get('next') ?? '/exports') : redirect(res, '/exports')
  if (url.pathname === '/exports' && req.method === 'POST') {
    if (user === undefined) return redirect(res, '/signin?next=%2Fexports')
    exports += 1
    return redirect(res, '/exports?queued=1')
  }
  if (url.pathname === '/exports') {
    if (user === undefined) return redirect(res, '/signin?next=%2Fexports')
    const queued = url.searchParams.has('queued') ? '<p role="status">Export queued.</p>' : ''
    return page(
      res,
      200,
      'Exports',
      `<h1>Exports</h1>${queued}<p>Signed in as ${user}, whose password is ${PASSWORD}.</p><p>${exports} exports so far.</p>
<form method="post" action="/exports"><button type="submit">Export my tasks</button></form>`,
    )
  }
  page(res, 404, 'Page not found', '<h1>Page not found</h1>')
}).listen(PORT, () => console.log(`password-app listening on ${PORT}`))

function redirect(res, location) {
  res.writeHead(302, { location })
  res.end()
}
