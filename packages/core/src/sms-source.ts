import { randomInt } from 'node:crypto'

export interface SmsRange {
  first: string
  last: string
}

export interface TextMessage {
  to: string
  body: string
  received_at: string
}

/** A number belongs to one run until that run deletes the messages and releases it. */
export interface MessageSource {
  reserve(runId: string, range: SmsRange, signal: AbortSignal): Promise<string>
  list(runId: string, number: string, after: string, signal: AbortSignal): Promise<TextMessage[]>
  release(runId: string, number: string, signal: AbortSignal): Promise<number>
}

export function validRange(first: string, last: string): boolean {
  const phone = /^\+[1-9][0-9]{6,14}$/
  return phone.test(first) && phone.test(last) && first.length === last.length && first <= last && Number(last) - Number(first) < 10000
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type Request = (url: string, opts: RequestInit) => Promise<Response>

export function catcherSource(base: string, request: Request = fetch): MessageSource {
  const call = async (path: string, opts: RequestInit): Promise<Record<string, unknown>> => {
    const response = await request(base.replace(/\/$/, '') + path, { ...opts, redirect: 'error' })
    if (response.status === 409 && opts.method === 'POST') throw new Error('the SMS number range is exhausted')
    if (!response.ok) throw new Error(`SMS catcher returned ${response.status}`)
    const data: unknown = await response.json()
    if (!record(data)) throw new Error('invalid SMS catcher reply')
    return data
  }
  return {
    async reserve(runId, { first, last }, signal) {
      if (!validRange(first, last)) throw new Error('invalid SMS number range')
      const candidate = '+' + randomInt(Number(first), Number(last) + 1)
      const reply = await call('/leases', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId, first, last, candidate }),
      })
      const number = reply.number
      if (reply.runId !== runId || typeof number !== 'string' || !validRange(first, number) || number > last)
        throw new Error('SMS catcher did not reserve a number in the declared range for this run')
      return number
    },
    async list(runId, number, after, signal) {
      const reply = await call('/messages?' + new URLSearchParams({ runId, number, after }), { signal })
      if (reply.runId !== runId || !Array.isArray(reply.messages)) throw new Error('invalid SMS listing for this run')
      const messages: TextMessage[] = []
      for (const item of reply.messages) {
        if (!record(item) || typeof item.body !== 'string' || typeof item.received_at !== 'string') throw new Error('invalid SMS message')
        if (item.to === number && Date.parse(item.received_at) > Date.parse(after))
          messages.push({ to: number, received_at: item.received_at, body: item.body })
      }
      return messages
    },
    async release(runId, number, signal) {
      const reply = await call('/leases?' + new URLSearchParams({ runId, number }), { method: 'DELETE', signal })
      if (reply.runId !== runId || reply.number !== number || typeof reply.deleted !== 'number' || !Number.isSafeInteger(reply.deleted) || reply.deleted < 0)
        throw new Error('SMS catcher did not confirm cleanup for this run')
      return reply.deleted
    },
  }
}
