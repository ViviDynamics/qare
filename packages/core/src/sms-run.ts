import { writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { DEFAULT_CODE_PATTERN, extractCode, messageLinks } from './mailbox.js'
import type { QaProfile } from './profile.js'
import type { SmsCheck } from './sms-check.js'
import { catcherSource, validRange, type MessageSource } from './sms-source.js'
import { substituteValues, type RunValues } from './values.js'

export type MessageSourceFactory = (url: string) => MessageSource
export interface SmsSession {
  source: MessageSource
  runId: string
  number: string
  after: string
  sweep: Set<string>
}

const CONTROL_TIMEOUT_MS = 10_000

/** Reserve only after the stack is healthy. An isolated boot owns a separate session. */
export async function withSms<T>(
  sms: QaProfile['sms'], values: RunValues, factory: MessageSourceFactory = catcherSource,
  cleanup: string, run: (session?: SmsSession) => Promise<T>,
): Promise<T> {
  const runId = values.id
  if (!sms || !runId) return run()
  const after = new Date(Date.now() - 1).toISOString()
  let session: SmsSession
  try {
    const source = factory(substituteValues(sms.source.url, values))
    const number = await source.reserve(runId, sms.range, AbortSignal.timeout(CONTROL_TIMEOUT_MS))
    if (!validRange(sms.range.first, number) || number > sms.range.last) throw new Error('invalid SMS reservation')
    session = { source, runId, number, after, sweep: new Set() }
  } catch {
    // A transport exception can quote an entire message. Do not publish it.
    await writeFile(cleanup, JSON.stringify({ error: 'could not reserve an SMS number' }) + '\n')
    return run()
  }
  values.sms_number = session.number
  try {
    return await run(session)
  } finally {
    delete values.sms_number
    let record: { deleted: number } | { error: string }
    try {
      record = { deleted: await session.source.release(runId, session.number, AbortSignal.timeout(CONTROL_TIMEOUT_MS)) }
    } catch {
      record = { error: 'the SMS catcher did not confirm deletion' }
    }
    await writeFile(cleanup, JSON.stringify({ source: 'catcher', ...record }) + '\n')
  }
}

interface Receipt {
  bodyMatched: true
  codePresent: boolean
  links: number
  received_at: string
  polls: number
  wait_ms: number
}

type SmsOutcome =
  | { status: 'unverified'; reason: string; receipt?: Receipt }
  | { status: 'passed'; receipt: Receipt; link?: string; code?: string }

/** Only metadata leaves this check. The body never becomes evidence, even on an extraction failure. */
export async function readSms(session: SmsSession, check: SmsCheck, timeout: number): Promise<SmsOutcome> {
  const { source, number, runId, after, sweep } = session
  const started = Date.now()
  const deadline = started + timeout
  const signal = AbortSignal.timeout(timeout)
  let polls = 0
  const missing = { status: 'unverified' as const, reason: `no matching SMS arrived within ${timeout}ms` }
  while (Date.now() < deadline) {
    let messages
    try {
      messages = await source.list(runId, number, after, signal)
    } catch {
      if (signal.aborted && polls > 0) return missing
      return { status: 'unverified', reason: 'the SMS catcher could not be read' }
    }
    if (signal.aborted || Date.now() >= deadline) return missing
    polls++
    for (const message of messages) {
      const received = Date.parse(message.received_at)
      if (message.to !== number || !Number.isFinite(received) || received <= Date.parse(after)) continue
      const links = messageLinks(message.body)
      for (const link of links) sweep.add(link)
      for (const digits of message.body.match(new RegExp(DEFAULT_CODE_PATTERN, 'g')) ?? []) sweep.add(digits)
      if (!message.body.includes(check.body)) continue
      const code = check.code === undefined ? undefined : extractCode(message.body, check.code.pattern)
      const receipt: Receipt = {
        bodyMatched: true, codePresent: code !== undefined, links: links.length,
        received_at: new Date(received).toISOString(), polls, wait_ms: Date.now() - started,
      }
      if (check.code !== undefined && code === undefined)
        return { status: 'unverified', reason: `the SMS read by ${check.name} carries no one-time code`, receipt }
      if (code !== undefined) sweep.add(code)
      return { status: 'passed', receipt, code, link: links[0] }
    }
    await wait(Math.max(1, Math.min(250, deadline - Date.now())))
  }
  return missing
}
