import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

// The hosted Compose job and the concurrent browser trial check the same evidence.
export async function verifySignIn(evidenceDir, { first, last }) {
  const checks = join(evidenceDir, 'checks/sms-signin')
  const receipt = JSON.parse(await readFile(join(checks, '1/sms.json'), 'utf8'))
  assert.equal(receipt.bodyMatched, true)
  assert.equal(receipt.codePresent, true)
  const log = await readFile(join(checks, '2/actions.log'), 'utf8')
  const request = await readFile(join(checks, '0/actions.log'), 'utf8')
  const number = request.match(/name=Test number=(\+\d+)/)?.[1]
  assert.ok(number && number.length === first.length && number >= first && number <= last)
  assert.ok(log.includes('name=Test number=' + number))
  assert.ok(log.includes('name=Code=[redacted]'))
  assert.match(log, /Welcome to your dashboard/)
  assert.match(log, /final\.png withheld/)
  assert.doesNotMatch(log, /\b\d{6}\b/)
  assert.ok(!(await readdir(join(checks, '2'))).some(file => file.endsWith('.png')))
  const cleanup = JSON.parse(await readFile(join(evidenceDir, 'sms-cleanup.json'), 'utf8'))
  assert.equal(cleanup.deleted, 1)
  return number
}
