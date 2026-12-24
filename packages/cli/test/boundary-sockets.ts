import { createSocket } from 'node:dgram'
import { connect, createServer, type AddressInfo } from 'node:net'
import { askTcp } from '../../core/test/vm-sockets.js'

// Real sockets for the boundary resolver's command test (#314), on the
// machine's own loopback only. Kept out of the test file, as the core
// tests' egress-sockets.ts is, so the offline scanner holds every *.test.ts
// to reaching nothing.

/** Keep a real loopback socket open until the caller releases it. */
export async function holdPort(protocol: 'udp' | 'tcp', port = 0): Promise<{ port: number; close(): Promise<void> }> {
  if (protocol === 'udp') {
    const socket = createSocket('udp4')
    await new Promise<void>((done, fail) => {
      socket.once('error', fail)
      socket.bind(port, '127.0.0.1', () => (socket.off('error', fail), done()))
    })
    return { port: socket.address().port, close: () => new Promise((done) => socket.close(() => done())) }
  }
  const server = createServer()
  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    server.listen(port, '127.0.0.1', () => (server.off('error', fail), done()))
  })
  return { port: (server.address() as AddressInfo).port, close: () => new Promise((done) => server.close(() => done())) }
}

function query(name: string, type: number): Buffer {
  const labels = name.split('.').map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, 'latin1')]))
  return Buffer.concat([Buffer.from([0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]), ...labels, Buffer.from([0, type >> 8, type & 0xff, 0, 1])])
}

/** Check the TCP listener with the same DNS question as the UDP listener. */
export async function tcpRcode(port: number, name: string): Promise<number> {
  const reply = await askTcp(port, query(name, 1))
  return reply.readUInt16BE(2) & 0x0f
}

/** Ask a DNS server on the loopback for a name, and read the rcode and the addresses of its answer. */
export function ask(port: number, name: string, type = 1): Promise<{ rcode: number; addresses: string[] }> {
  return new Promise((done, fail) => {
    const socket = createSocket('udp4')
    const timer = setTimeout(() => (socket.close(), fail(new Error(`no answer for ${name}`))), 5000)
    socket.once('message', (reply) => {
      clearTimeout(timer)
      socket.close()
      const count = reply.readUInt16BE(6)
      let at = 12
      while (reply[at] !== 0) at += (reply[at] as number) + 1
      at += 5
      const addresses: string[] = []
      for (let index = 0; index < count; index++) {
        const length = reply.readUInt16BE(at + 10)
        addresses.push([...reply.subarray(at + 12, at + 12 + length)].join('.'))
        at += 12 + length
      }
      done({ rcode: reply.readUInt16BE(2) & 0x0f, addresses })
    })
    socket.send(query(name, type), port, '127.0.0.1')
  })
}

/** A DNS server on the loopback that answers each name in `answers` with its addresses, and every other with no such name. */
export async function fakeUpstream(answers: Record<string, string[]>): Promise<{ port: number; asked: string[]; close(): Promise<void> }> {
  const asked: string[] = []
  const socket = createSocket('udp4')
  socket.on('message', (message, from) => {
    let at = 12
    const labels: string[] = []
    while (message[at] !== 0) {
      labels.push(message.subarray(at + 1, at + 1 + (message[at] as number)).toString('latin1'))
      at += (message[at] as number) + 1
    }
    const name = labels.join('.')
    asked.push(name)
    const question = message.subarray(12, at + 5)
    const addresses = message.readUInt16BE(at + 1) === 1 ? (answers[name] ?? []) : []
    const header = Buffer.from([message[0] as number, message[1] as number, 0x81, answers[name] === undefined ? 0x83 : 0x80, 0, 1, 0, addresses.length, 0, 0, 0, 0])
    const records = addresses.map((address) => Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, ...address.split('.').map(Number)]))
    socket.send(Buffer.concat([header, question, ...records]), from.port, from.address)
  })
  await new Promise<void>((done) => socket.bind(0, '127.0.0.1', () => done()))
  return { port: socket.address().port, asked, close: () => new Promise((done) => socket.close(() => done())) }
}

/** Open a connection to a loopback port, send `bytes`, and read until the other end closes it. */
export function sendAndRead(port: number, bytes: Buffer): Promise<Buffer> {
  return new Promise((done) => {
    const socket = connect(port, '127.0.0.1')
    const got: Buffer[] = []
    const timer = setTimeout(() => socket.destroy(), 5000)
    socket.on('data', (chunk: Buffer) => got.push(chunk))
    socket.on('error', () => {})
    socket.on('close', () => {
      clearTimeout(timer)
      done(Buffer.concat(got))
    })
    socket.on('connect', () => socket.write(bytes))
  })
}
