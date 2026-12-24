// The self-run's image is a published release. A PR can pin a newer nare
// (#561), so the build job hands its pure Python wheel to the offline check.
// Read both pins from the same recipe that builds the candidate image.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const recipe = readFileSync(new URL('../../images/core/Dockerfile', import.meta.url), 'utf8')
export const url = /^ARG NARE_WHEEL=(.+)$/m.exec(recipe)?.[1]
export const digest = /^ARG NARE_SHA256=([a-f0-9]{64})$/m.exec(recipe)?.[1]
if (!digest || !/^https:\/\/github\.com\/ViviDynamics\/nare\/releases\/download\/(\d{4}\.\d+\.\d+)\/nare-\1-py3-none-any\.whl$/.test(url ?? ''))
  throw new Error('Expected a pinned pure Python nare release and SHA-256 in images/core/Dockerfile')
const wheel = fileURLToPath(new URL('../../qare-artefacts/nare.whl', import.meta.url))

function verify(bytes, source) {
  if (createHash('sha256').update(bytes).digest('hex') !== digest)
    throw new Error('The nare wheel does not match the SHA-256 in images/core/Dockerfile')
  console.log(`Verified ${source} against SHA-256 ${digest}`)
}

export function checkedWheel() {
  verify(readFileSync(wheel), 'staged qare-artefacts/nare.whl')
  return wheel
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === '--stage') {
    const bytes = execFileSync('curl', ['-fsSL', '--retry', '3', '--proto', '=https', '--max-time', '60', url])
    verify(bytes, url)
    writeFileSync(wheel, bytes, { flag: 'wx' })
  } else checkedWheel()
}
