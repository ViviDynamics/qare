import { createSocket } from 'node:dgram'
import { connect } from 'node:net'

// Real sockets for the boundary resolver's tests (#314), on the machine's own
// loopback only. Kept out of the test file, as egress-sockets.ts is, so the
// offline scanner holds every *.test.ts to reaching nothing.

/** Send one DNS message over UDP and read the reply. */
export function askUdp(port: number, message: Buffer): Promise<Buffer> {
  return new Promise((done, fail) => {
    const socket = createSocket('udp4')
    socket.once('message', (reply) => {
      socket.close()
      done(reply)
    })
    socket.once('error', fail)
    socket.send(message, port, '127.0.0.1')
  })
}

/** Send one DNS message over TCP, framed by its length, and read the reply. */
export function askTcp(port: number, message: Buffer): Promise<Buffer> {
  return new Promise((done, fail) => {
    const socket = connect(port, '127.0.0.1')
    let got = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      got = Buffer.concat([got, chunk])
      if (got.length >= 2 && got.length >= 2 + got.readUInt16BE(0)) {
        socket.end()
        done(got.subarray(2, 2 + got.readUInt16BE(0)))
      }
    })
    socket.once('error', fail)
    socket.write(Buffer.concat([Buffer.from([message.length >> 8, message.length & 0xff]), message]))
  })
}
