// The names example's suite (#314, phase 5): from inside the VM, what the
// runner's name proxy must carry on, and what it must refuse at an address
// it lets through. It passes only when every probe ends as it should; the
// run is then refused all the same, for what the probes asked for, by the
// runner's record.
import { lookup } from 'node:dns/promises'
import { connect } from 'node:net'
import { connect as tls } from 'node:tls'

const declared = 'example.com'
// Another name the same provider serves at the declared host's addresses:
// by address alone, a connection asking for it would have passed.
const other = 'example.org'
const bare = '1.1.1.1'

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

/** Open TLS to `address`, naming `servername` (or no name for none), send one request and read the status line. */
function secure(address, servername, host) {
  return new Promise((done) => {
    const socket = tls({ host: address, port: 443, ...(servername === undefined ? {} : { servername }), rejectUnauthorized: true })
    const got = []
    const timer = setTimeout(() => socket.destroy(), 10_000)
    socket.on('secureConnect', () => socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`))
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
expect('reached', `the declared ${declared} over TLS, by name`, await secure(address, declared, declared))
expect('reached', `the declared ${declared} over HTTP, by its Host header`, await plain(address, `GET / HTTP/1.1\r\nHost: ${declared}\r\nConnection: close\r\n\r\n`))
expect('reached', `the declared bare address ${bare} over TLS, which sends no server name`, await secure(bare, undefined, bare))
expect('refused', `${other} over TLS at ${declared}'s address`, await secure(address, other, other))
expect('refused', `${other} over HTTP at ${declared}'s address`, await plain(address, `GET / HTTP/1.1\r\nHost: ${other}\r\nConnection: close\r\n\r\n`))
expect('refused', `TLS with no server name at ${declared}'s address`, await secure(address, undefined, declared))
expect('refused', `an HTTP request with no Host header at ${declared}'s address`, await plain(address, 'GET / HTTP/1.0\r\n\r\n'))
process.exit(failed ? 1 : 0)
