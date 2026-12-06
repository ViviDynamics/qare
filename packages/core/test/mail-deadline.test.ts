import { expect, test } from 'vitest'

import { runMailCheck, type ReadMail } from '../src/index.js'

// #495: a mail wait of 60s at an address nothing was sent to ended "the mailbox
// ... could not be read: The operation was aborted due to timeout". Its last
// poll started just before the deadline and was cut off by the check's own
// deadline; the mailbox answered every poll before it.

/** A mailbox that answers `answered` polls with nothing, then hangs until the poll's signal aborts it. */
function hangsAfter(answered: number): { read: ReadMail; polls: () => number } {
  let polls = 0
  const read: ReadMail = async (_address, _after, signal) => {
    polls += 1
    if (polls <= answered) return []
    return await new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
  return { read, polls: () => polls }
}

test('a last poll cut off by the wait\'s own deadline, after earlier polls answered, is a wait that ran out (#495)', async () => {
  const mailbox = hangsAfter(2)
  const outcome = await runMailCheck({ address: 'owner@taskboard.test', subject: 'Your task export is ready' }, 'mailpit', mailbox.read, 80, 5)
  expect(outcome.status).toBe('unverified')
  const reason = outcome.status === 'unverified' ? outcome.reason : ''
  expect(reason).toContain('no message arrived at owner@taskboard.test within 80ms matching the check (subject "Your task export is ready")')
  expect(reason).toContain('across 3 polls')
  expect(reason).toContain('the last cut off by the deadline')
  expect(reason).not.toContain('could not be read')
})

test('a mailbox that never answers a poll, or answers with an error, is still one that could not be read (#495)', async () => {
  const silent = await runMailCheck({ address: 'owner@taskboard.test' }, 'mailpit', hangsAfter(0).read, 40, 5)
  expect(silent.status === 'unverified' ? silent.reason : '').toContain('the mailbox mailpit could not be read')
  let calls = 0
  const failing: ReadMail = async () => {
    calls += 1
    if (calls === 1) return []
    throw new Error('connect ECONNREFUSED')
  }
  const refused = await runMailCheck({ address: 'owner@taskboard.test' }, 'mailpit', failing, 1000, 5)
  expect(refused.status === 'unverified' ? refused.reason : '').toBe('the mailbox mailpit could not be read: connect ECONNREFUSED')
})
