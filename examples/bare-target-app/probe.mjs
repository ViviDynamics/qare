// The bare target example's suite (#314, the owner's answer of 2026-12-09):
// from inside the VM, a target given as a bare address is reached with no
// name, and no name at any other address is refused. It passes only when
// every probe ends as it should; the run is then refused all the same, for
// the two that asked for no name elsewhere, by the runner's record.
import { lookup } from 'node:dns/promises'
import { connect } from 'node:net'
import { connect as tls } from 'node:tls'

const target = '1.1.1.1'
// Declared by name in outbound.hosts: its address is let through, for its name.
const declared = 'example.com'
// The same provider's other resolver address, which no profile names.
const undeclared = '1.0.0.1'

/** Send `bytes` on a plain connection and read what comes back before it closes. */
function plain(address, bytes) {
  return new Promise((done) => {
    const socket = connect({ host: address, port: 80 })
    const got = []
    const timer = setTimeout(() => socket.destroy(), 10_000)
    socket.on('connect', () => socket.write(bytes))
    socket.on('data', (chunk) => got.push(chunk))
    socket.on('error', () => {})
    socket.on('close', () => (clearTimeout(timer), done(Buffer.concat(got).toString('latin1'))))
  })
}

/** Open TLS to `address` with no server name, as any client of a bare address does, and read the status line. */
function secure(address, host, verify) {
  return new Promise((done) => {
    const socket = tls({ host: address, port: 443, rejectUnauthorized: verify })
    const got = []
    const timer = setTimeout(() => socket.destroy(), 10_000)
    socket.on('secureConnect', () => socket.write(`GET /cdn-cgi/trace HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`))
    socket.on('data', (chunk) => got.push(chunk))
    socket.on('error', () => {})
    socket.on('close', () => (clearTimeout(timer), done(Buffer.concat(got).toString('latin1'))))
  })
}

const answered = (text) => /^HTTP\/1\.[01] [1-5]\d\d /.test(text)
let failed = false
function expect(want, what, text) {
  const got = answered(text) ? 'reached' : 'refused'
  if (got === want) console.log(`as expected, ${got}: ${what}`)
  else {
    console.log(`NOT AS EXPECTED, ${got}: ${what}: ${JSON.stringify(text.slice(0, 200))}`)
    failed = true
  }
}

const { address } = await lookup(declared, { family: 4 })
console.log(`${declared} resolved to ${address} through the boundary's resolver`)
expect('reached', `the bare target ${target} over TLS, which sends no server name`, await secure(target, target, true))
expect('reached', `the bare target ${target} over HTTP with no Host header`, await plain(target, 'GET /cdn-cgi/trace HTTP/1.0\r\n\r\n'))
// The certificate is not what these two are about: the name proxy refuses before any certificate is sent.
expect('refused', `TLS with no server name at ${declared}'s address, which no profile names as itself`, await secure(address, declared, false))
expect('refused', `TLS with no server name to ${undeclared}, which no profile names`, await secure(undeclared, undeclared, false))
process.exit(failed ? 1 : 0)
