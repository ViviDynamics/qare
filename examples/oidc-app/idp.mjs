// A stub OpenID Connect provider for the oidc-app example (#454): the
// authorization code flow and nothing else, in plain node. It knows one
// client and one user. The browser reaches it by its issuer's host name
// through the run's relay, and the app reaches it by the same name through
// the run's resolver, so both use one issuer URL, as against a real provider.
import { createHmac, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const ISSUER = process.env.OIDC_ISSUER ?? 'http://idp.qa.test:9400'
const PORT = Number(new URL(ISSUER).port || 80)
const CLIENT_ID = process.env.OIDC_CLIENT_ID ?? 'qa-app'
// A stub's secret, shared with the app in the example's compose file: it signs the ID token (HS256).
const CLIENT_SECRET = process.env.OIDC_CLIENT_SECRET ?? 'qa-only-client-secret'
const USER = { sub: 'owner-1', email: 'owner@qa.test' }

/** Codes handed out and not yet exchanged, each good once. */
const codes = new Map()

const base64url = (value) => Buffer.from(value).toString('base64url')
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function idToken(claims) {
  const head = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = base64url(JSON.stringify(claims))
  const signature = createHmac('sha256', CLIENT_SECRET).update(`${head}.${body}`).digest('base64url')
  return `${head}.${body}.${signature}`
}

/** A redirect URI the stub accepts: the app's own callback, on whatever local port the run published it. */
function allowedRedirect(uri) {
  try {
    const url = new URL(uri)
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/callback'
  } catch {
    return false
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => resolve(new URLSearchParams(body)))
  })
}

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers })
  res.end(body)
}

const json = (res, status, value) => send(res, status, 'application/json', JSON.stringify(value))

createServer(async (req, res) => {
  const url = new URL(req.url, ISSUER)
  if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
    return json(res, 200, {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['HS256'],
    })
  }

  if (url.pathname === '/authorize') {
    const params = req.method === 'POST' ? await readBody(req) : url.searchParams
    const clientId = params.get('client_id')
    const redirectUri = params.get('redirect_uri')
    if (params.get('response_type') !== 'code' || clientId !== CLIENT_ID || !allowedRedirect(redirectUri))
      return send(res, 400, 'text/plain', 'unknown client, response type or redirect URI\n')
    if (req.method === 'GET') {
      // The provider's own sign-in page: the browser is here, on the provider's host.
      const hidden = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'nonce']
        .map((name) => `<input type="hidden" name="${name}" value="${escape(params.get(name) ?? '')}">`)
        .join('')
      return send(
        res,
        200,
        'text/html',
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>QA identity provider</title></head><body><main><h1>QA identity provider</h1><p>Signing in to ${escape(clientId)}.</p><form method="post" action="/authorize">${hidden}<button type="submit">Continue as ${escape(USER.email)}</button></form></main></body></html>`,
      )
    }
    const code = randomBytes(16).toString('hex')
    codes.set(code, { clientId, redirectUri, nonce: params.get('nonce') ?? undefined })
    const back = new URL(redirectUri)
    back.searchParams.set('code', code)
    if (params.get('state') !== null) back.searchParams.set('state', params.get('state'))
    return send(res, 302, 'text/plain', '', { location: back.toString() })
  }

  if (req.method === 'POST' && url.pathname === '/token') {
    const form = await readBody(req)
    const grant = codes.get(form.get('code') ?? '')
    codes.delete(form.get('code') ?? '')
    if (
      form.get('grant_type') !== 'authorization_code' ||
      grant === undefined ||
      form.get('client_id') !== CLIENT_ID ||
      form.get('client_secret') !== CLIENT_SECRET ||
      form.get('redirect_uri') !== grant.redirectUri
    )
      return json(res, 400, { error: 'invalid_grant' })
    const now = Math.floor(Date.now() / 1000)
    return json(res, 200, {
      access_token: randomBytes(16).toString('hex'),
      token_type: 'Bearer',
      expires_in: 300,
      id_token: idToken({ iss: ISSUER, aud: CLIENT_ID, sub: USER.sub, email: USER.email, iat: now, exp: now + 300, ...(grant.nonce === undefined ? {} : { nonce: grant.nonce }) }),
    })
  }

  send(res, 404, 'text/plain', 'not found\n')
}).listen(PORT, () => console.log(`stub identity provider for ${ISSUER} on ${PORT}`))
