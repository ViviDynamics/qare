// An app that signs in only through OpenID Connect (#454): no password, no
// QA-only route. Its provider is the stub in the same stack, named by an
// issuer URL the app reads from its environment. The app fetches the
// provider's configuration and exchanges each code over the stack's own
// network; the browser is sent to the provider and back.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

const PORT = 3000
const ISSUER = process.env.OIDC_ISSUER ?? 'http://idp.qa.test:9400'
const CLIENT_ID = process.env.OIDC_CLIENT_ID ?? 'qa-app'
const CLIENT_SECRET = process.env.OIDC_CLIENT_SECRET ?? 'qa-only-client-secret'

/** The provider's configuration, once it has been read: the app is up only then. */
let provider
/** Sessions by their cookie, each the email the provider signed in. */
const sessions = new Map()

async function discover() {
  for (;;) {
    try {
      const answer = await fetch(`${ISSUER}/.well-known/openid-configuration`)
      if (answer.ok) {
        provider = await answer.json()
        console.log(`read the provider's configuration from ${ISSUER}`)
        return
      }
    } catch (error) {
      console.log(`the provider at ${ISSUER} is not answering yet: ${error.cause?.code ?? error.message}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

function cookies(req) {
  return Object.fromEntries(
    (req.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim().split('='))
      .filter(([name, value]) => name !== '' && value !== undefined),
  )
}

/** The claims of an ID token the provider signed for this client, or undefined. */
function verified(token, nonce) {
  const [head, body, signature] = String(token).split('.')
  if (signature === undefined) return undefined
  const expected = createHmac('sha256', CLIENT_SECRET).update(`${head}.${body}`).digest()
  const given = Buffer.from(signature, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  if (claims.iss !== provider.issuer || claims.aud !== CLIENT_ID || claims.nonce !== nonce || claims.exp < Date.now() / 1000) return undefined
  return claims
}

function page(res, title, body, headers = {}) {
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', ...headers })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main>${body}</main></body></html>`)
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, { location, 'cache-control': 'no-store', ...headers })
  res.end()
}

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
  const signedIn = sessions.get(cookies(req).session)

  if (url.pathname === '/up') {
    res.writeHead(provider === undefined ? 503 : 200, { 'content-type': 'text/plain' })
    return res.end(provider === undefined ? 'waiting for the provider\n' : 'ok\n')
  }
  if (url.pathname === '/') {
    if (signedIn !== undefined) return redirect(res, '/dashboard')
    return page(res, 'Portfolio', '<h1>Portfolio</h1><p>Sign in with your organisation account to see your portfolio.</p><p><a href="/login">Sign in</a></p>')
  }
  if (url.pathname === '/login') {
    const state = randomBytes(16).toString('hex')
    const nonce = randomBytes(16).toString('hex')
    const to = new URL(provider.authorization_endpoint)
    to.search = new URLSearchParams({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: `${url.origin}/callback`, scope: 'openid email', state, nonce }).toString()
    return redirect(res, to.toString(), { 'set-cookie': `oidc=${state}.${nonce}; HttpOnly; SameSite=Lax; Path=/` })
  }
  if (url.pathname === '/callback') {
    const [state, nonce] = (cookies(req).oidc ?? '').split('.')
    if (state === undefined || url.searchParams.get('state') !== state) return page(res, 'Sign-in failed', '<h1>Sign-in failed</h1><p>The sign-in did not start here.</p>')
    const exchanged = await fetch(provider.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code') ?? '', redirect_uri: `${url.origin}/callback`, client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
    })
    const claims = exchanged.ok ? verified((await exchanged.json()).id_token, nonce) : undefined
    if (claims === undefined) return page(res, 'Sign-in failed', '<h1>Sign-in failed</h1><p>The provider did not vouch for this sign-in.</p>')
    const session = randomBytes(16).toString('hex')
    sessions.set(session, claims.email)
    return redirect(res, '/dashboard', { 'set-cookie': [`session=${session}; HttpOnly; SameSite=Lax; Path=/`, 'oidc=; Max-Age=0; Path=/'] })
  }
  if (url.pathname === '/dashboard') {
    if (signedIn === undefined) return redirect(res, '/')
    return page(res, 'Dashboard', `<h1>Dashboard</h1><p>Signed in as ${signedIn}</p>`)
  }
  res.writeHead(404, { 'content-type': 'text/plain' })
  res.end('not found\n')
}).listen(PORT, () => console.log(`app on ${PORT}, signing in through ${ISSUER}`))

discover()
