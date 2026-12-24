// Keep the self-check's builds identical to the separate CI images job.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

// Use core's yaml in a built checkout or in the published runner image.
const require = createRequire(import.meta.url)
const { parse } = require(require.resolve('yaml', {
  paths: [fileURLToPath(new URL('../../packages/core/', import.meta.url)), '/opt/qare/lib/packages/core'],
}))

export const flavours = ['core', 'web', 'android', 'desktop-linux']

export function buildArgs(flavour) {
  const base = flavour === 'core' ? [] : ['--build-arg', 'QARE_IMAGE=qare-core:ci']
  return ['build', '-f', `images/${flavour}/Dockerfile`, ...base, '-t', `qare-${flavour}:ci`, '.']
}

export function recipeEvidence(read) {
  const workflow = '.github/workflows/ci.yml'
  const steps = parse(read(workflow)).jobs.images.steps
  const runs = steps.filter((step) => step.if === undefined && step.run).map((step) => step.run.trim())
  const evidence = []
  function build(flavour) {
    const command = 'docker ' + buildArgs(flavour).join(' ')
    const index = runs.indexOf(command)
    assert.ok(index >= 0, `Missing images step: ${command}`)
    evidence.push(`${workflow} jobs.images: ${runs[index]}`)
    return index
  }

  const core = build('core')
  for (const flavour of flavours.slice(1)) {
    const path = `images/${flavour}/Dockerfile`
    const derived = build(flavour)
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
