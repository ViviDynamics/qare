// Run with node -- scripts/check-policy-lock.mjs on an enrollment PR.
// Collection checks the blob and repository digest once this pin is on the base.
import assert from 'node:assert/strict'
import { lstatSync, readFileSync } from 'node:fs'

const lock = new URL('../.github/qare-policy.lock', import.meta.url)
const file = lstatSync(lock)
// Git uses the owner's execute bit to choose between 100755 and the 100644 that collection requires.
assert.ok(file.isFile() && (file.mode & 0o100) === 0, 'Expected a regular non-executable .github/qare-policy.lock')
const match = /^qare-v1 ([0-9a-f]{40}) ([0-9a-f]{64})\n$/.exec(readFileSync(lock, 'utf8'))
assert.ok(match, 'Expected one qare-v1 line with a 40-digit blob ID, a 64-digit digest and a final LF')
console.log(`One qare-v1 line, lowercase hexadecimal blob ID (${match[1].length}) and digest (${match[2].length}), final LF`)
