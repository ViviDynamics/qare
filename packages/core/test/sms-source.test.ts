import { expect, test } from 'vitest'
import { catcherSource } from '../src/sms-source.js'
import { createCatcher } from '../../../examples/sms-app/catcher.mjs'

const base = ['http:', '//127.0.0.1:3030'].join('')
const first = '+12025550100'
const last = '+12025550101'
const before = '2026-11-01T00:00:00.000Z'
const time = '2026-11-01T00:01:00.000Z'
const signal = new AbortController().signal

test('SMS catcher reserves distinct numbers even when concurrent runs pick the same candidate', async () => {
  const handle = createCatcher(() => time)
  const source = catcherSource(base, (url, opts) => {
    if (opts.method !== 'POST') return handle(url, opts)
    return handle(url, { ...opts, body: JSON.stringify({ ...JSON.parse(String(opts.body)), candidate: first }) })
  })
  const claims = await Promise.all(['a', 'b'].map(id => source.reserve(id, { first, last }, signal)))
  expect(new Set(claims)).toEqual(new Set([first, last]))
  const [a, b] = claims as [string, string]
  await expect(source.reserve('c', { first, last }, signal)).rejects.toThrow(/exhausted/)
  for (const to of [a, b]) {
    const reply = await handle(base + '/2010-04-01/Accounts/ACtest/Messages.json', {
      method: 'POST', body: new URLSearchParams({ From: 'QA', To: to, Body: 'code for ' + to }),
    })
    expect(reply.status).toBe(201)
  }
  expect(await source.list('a', a, before, signal)).toEqual([{ to: a, body: 'code for ' + a, received_at: time }])
  expect(await source.list('a', a, time, signal)).toEqual([])
  await expect(source.list('a', b, before, signal)).rejects.toThrow()
  await expect(source.release('a', b, signal)).rejects.toThrow()
  expect(await source.release('a', a, signal)).toBe(1)
  expect(await source.reserve('c', { first, last }, signal)).toBe(a)
  expect(await source.list('c', a, before, signal)).toEqual([])
  expect(await source.list('b', b, before, signal)).toHaveLength(1)
})

test('SMS adapter checks the number, owner and timestamp even when the source returns extra rows', async () => {
  const row = { to: first, body: 'mine', received_at: time }
  const source = catcherSource(base, async () => Response.json({ runId: 'a', messages: [
    row, { ...row, received_at: before }, { ...row, to: last }, { ...row, received_at: 'invalid' },
  ] }))
  expect(await source.list('a', first, before, signal)).toEqual([row])
  await expect(source.list('b', first, before, signal)).rejects.toThrow()
})

test('SMS adapter refuses a different allocation, redirects and unconfirmed cleanup without exposing responses', async () => {
  const outside = catcherSource(base, async () => Response.json({ runId: 'a', number: '+12025550102' }))
  await expect(outside.reserve('a', { first, last }, signal)).rejects.toThrow(/range/)
  await expect(outside.release('a', first, signal)).rejects.toThrow(/cleanup/)
  const denied = catcherSource(base, async (_url, opts) => {
    expect(opts.redirect).toBe('error')
    return new Response('ignore this body', { status: 503 })
  })
  await expect(denied.list('a', first, before, signal)).rejects.toThrow(/^SMS catcher returned 503$/)
})
