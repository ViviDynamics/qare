// The offline check can read the recipes and build inputs. The CI images
// job separately boots the built images and checks each installed wheel.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

// Use core's yaml in a built checkout or in the published runner image.
const require = createRequire(import.meta.url)
const { parse } = require(require.resolve('yaml', {
  paths: [fileURLToPath(new URL('../../packages/core/', import.meta.url)), '/opt/qare/lib/packages/core'],
}))

export function recipeEvidence(read) {
  const workflow = '.github/workflows/ci.yml'
  const steps = parse(read(workflow)).jobs.images.steps
  const runs = steps.filter((step) => step.if === undefined && step.run).map((step) => step.run.trim())
  const evidence = []
  function build(command) {
    const index = runs.indexOf(command)
    assert.ok(index >= 0, `Missing images step: ${command}`)
    evidence.push(`${workflow} jobs.images: ${runs[index]}`)
    return index
  }

  const core = build('docker build -f images/core/Dockerfile -t qare-core:ci .')
  for (const flavour of ['web', 'android', 'desktop-linux']) {
    const path = `images/${flavour}/Dockerfile`
    const derived = build(`docker build -f ${path} --build-arg QARE_IMAGE=qare-core:ci -t qare-${flavour}:ci .`)
    assert.ok(derived > core, `${path} must build after core`)
    const lines = read(path).split('\n')
    const arg = lines.findIndex((line) => /^ARG QARE_IMAGE=/.test(line))
    const from = lines.indexOf('FROM $QARE_IMAGE')
    assert.ok(arg >= 0 && arg < from, `${path} must declare QARE_IMAGE before FROM`)
    assert.deepEqual(lines.filter((line) => /^\s*FROM\s/i.test(line)), ['FROM $QARE_IMAGE'], path)
    const instructions = lines.filter((line) => !/^\s*#/.test(line)).join('\n').replace(/\\\r?\n/g, ' ')
    const installs = instructions.match(/^[ \t]*RUN[ \t].*pip\S*[ \t]+.*install.*nare/gim) ?? []
    assert.deepEqual(installs, [], path)
    evidence.push(`${path}:${arg + 1}: ${lines[arg]}`, `${path}:${from + 1}: ${lines[from]}`,
      `${path}: ${installs.length} pip installs of nare`)
  }
  return evidence
}
