// Only the PR build job has Docker. Hand the offline command a small report,
// never images or a socket. Both sides check the same recipes and probe.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildArgs, flavours } from './nare-recipes.mjs'
import { hashOf } from './workspace-manifest.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const probe = 'scripts/nare-install.mjs'

export function imageInputs() {
  const paths = [probe, '.qa/checks/nare-recipes.mjs', '.qa/checks/nare-images.mjs',
    ...flavours.map((flavour) => `images/${flavour}/Dockerfile`)]
  return Object.fromEntries(paths.map((path) => [path, hashOf(root, path)]))
}

export function runtimeEvidence({ inputs, images }, pin) {
  assert.deepEqual(inputs, imageInputs(), 'image recipes or probe differ from the checkout')
  const ids = new Set()
  const core = images.core.layers
  assert.ok(Array.isArray(core) && core.length > 0, 'missing core layers')
  return flavours.map((flavour) => {
    const { id, layers, install } = images[flavour]
    assert.match(id, /^sha256:[a-f0-9]{64}$/)
    assert.ok(!ids.has(id), `repeated image for ${flavour}`)
    ids.add(id)
    assert.ok(Array.isArray(layers) && (flavour === 'core' || layers.length > core.length))
    for (const layer of layers) assert.match(layer, /^sha256:[a-f0-9]{64}$/)
    assert.deepEqual(layers.slice(0, core.length), core, `${flavour} does not inherit the built core`)
    assert.equal(install.flavour, flavour)
    assert.equal(install.sha256, pin.sha256)
    assert.equal(install.version, pin.version)
    assert.equal(install.cli, pin.version)
    assert.equal(install.contract, 4)
    assert.match(install.module, /^\/usr\/local\/lib\/python3\.\d+\/site-packages\/nare\/__init__\.py$/)
    return `${flavour} ${id}, ${core.length}/${layers.length} core layers, ${install.module} ${install.version}, ` +
      `wheel SHA-256 ${install.sha256}, nare CLI ${install.cli} contract ${install.contract}`
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  assert.deepEqual(process.argv.slice(2), ['--stage'])
  const { digest, url } = await import('./nare-wheel.mjs')
  const input = readFileSync(probe)
  const report = { inputs: imageInputs(), images: {} }
  for (const flavour of flavours) {
    execFileSync('docker', buildArgs(flavour), { stdio: 'inherit' })
    const [image] = JSON.parse(execFileSync('docker', ['image', 'inspect', `qare-${flavour}:ci`], { encoding: 'utf8' }))
    const install = JSON.parse(execFileSync('docker', [
      'run', '--rm', '--network', 'none', '-i', image.Id, 'node', '--input-type=module', '-', digest, '--json',
    ], { input, encoding: 'utf8' }))
    report.images[flavour] = { id: image.Id, layers: image.RootFS.Layers, install }
  }
  console.log(runtimeEvidence(report, { version: url.split('/').at(-2), sha256: digest }).join('\n'))
  writeFileSync('qare-artefacts/nare-images.json', JSON.stringify(report) + '\n', { flag: 'wx' })
}
