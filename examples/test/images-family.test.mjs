// The shipped image family (#88, #89): the recipes, the size budget and the
// pipeline's image lanes hold together. The docker half builds the family and
// checks that every derived flavour reinstalls nothing
// (images/check-derived.sh); these tests pin the parts the recipes and the
// workflows must keep saying.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recipeEvidence } from '../../.qa/checks/nare-recipes.mjs'
import { imageInputs, runtimeEvidence } from '../../.qa/checks/nare-images.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const { parse } = createRequire(new URL('../../packages/core/package.json', import.meta.url))('yaml')

test('the core image recipe builds the workspace, stamps the pinned versions and runs as qare', async () => {
  const dockerfile = await readFile(join(ROOT, 'images', 'core', 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /pnpm install --frozen-lockfile/, 'the workspace builds with the lockfile, so a build is reproducible')
  assert.match(dockerfile, /^ARG NARE_WHEEL=https:\/\/github\.com\/ViviDynamics\/nare\/releases\/download\/2026\.12\.24\/nare-2026\.12\.24-py3-none-any\.whl$/m, 'the shared runtime pins nare 2026.12.24')
  assert.match(dockerfile, /^ARG NARE_SHA256=a7baec8068b0aa70415beccb95a6434d689a987e959c880e6a802b90a0dcbb24$/m)
  assert.match(dockerfile, /useradd --uid 1000/, 'the qare user is the contract user')
  assert.match(dockerfile, /QARE_CONTAINER=1/, 'the image marks its runs containerised')
  assert.match(dockerfile, /\/opt\/qare\/config\/IMAGE\.json/, 'the image stamps its own record')
  assert.doesNotMatch(dockerfile, /playwright|chromium/i, 'the core image ships no client driver')
})

test('the builder strips node debug symbols before copying it into the runtime', async () => {
  const dockerfile = await readFile(join(ROOT, 'images', 'core', 'Dockerfile'), 'utf8')
  const builder = dockerfile.split('FROM python:3.12-slim-bookworm\n')[0]
  assert.match(builder, /binutils/, 'strip is available only in the build stage')
  assert.match(builder, /strip --strip-unneeded \/usr\/bin\/node/, 'unused debug symbols are removed before the runtime copy')
})

test('the core keeps compiled JavaScript and drops build-only declarations and source maps after compilation', async () => {
  const recipe = await readFile(join(ROOT, 'images', 'core', 'Dockerfile'), 'utf8')
  assert.match(recipe, /pnpm build[\s\S]+find packages\/\*\/dist -type f .*'\*\.d\.ts'.*'\*\.js\.map'.*-delete[\s\S]+COPY --from=builder --chown=qare:qare \/opt\/qare\/lib/)
})

test('the core image holds its size budget', async () => {
  const budget = Number((await readFile(join(ROOT, 'images', 'core', 'size-budget'), 'utf8')).trim())
  assert.ok(Number.isFinite(budget) && budget > 0, 'the budget is a positive byte count')
  assert.ok(budget < 500_000_000, 'the budget keeps the base the smallest thing that runs qare')
})

test('the web flavour builds FROM the overridable core and adds only the driver family', async () => {
  const dockerfile = await readFile(join(ROOT, 'images', 'web', 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /^ARG QARE_IMAGE=/m, 'the base is an ARG, so a build pins it')
  assert.match(dockerfile, /^FROM \$QARE_IMAGE$/m, 'the web flavour builds FROM the core image')
  assert.match(dockerfile, /DRIVER\.json/, 'the flavour stamps its driver versions beside its drivers')
  assert.match(dockerfile, /QARE_FLAVOUR=web/, 'the flavour names itself')
  assert.match(dockerfile, /xvfb/, 'the web flavour installs a virtual display')
})

test('the android flavour builds FROM the overridable core and adds only the emulator family', async () => {
  const dockerfile = await readFile(join(ROOT, 'images', 'android', 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /^ARG QARE_IMAGE=/m, 'the base is an ARG, so a build pins it')
  assert.match(dockerfile, /^FROM \$QARE_IMAGE$/m, 'the android flavour builds FROM the core image')
  assert.match(dockerfile, /^ARG CMDLINE_TOOLS_VERSION=/m, 'the sdk tools are pinned')
  assert.match(dockerfile, /^ARG ANDROID_SYSTEM_IMAGE=/m, 'the system image is pinned')
  assert.match(dockerfile, /DRIVER\.json/, 'the flavour stamps its driver versions beside its drivers')
  assert.match(dockerfile, /QARE_FLAVOUR=android/, 'the flavour names itself')
  assert.match(dockerfile, /drivers\/android\/check/, 'the flavour ships its preboot check')
  assert.match(dockerfile, /images\/android\/check/, 'the check is part of the recipe, not written at build time')
})

test('the android preboot check refuses before booting, naming the requirement', async () => {
  const check = await readFile(join(ROOT, 'images', 'android', 'check'), 'utf8')
  assert.match(check, /\/dev\/kvm/, 'the requirement the host must provide is named')
  assert.match(check, /refusing before boot/, 'the refusal says it happens before anything boots')
  assert.match(check, /exit 1/, 'the check fails the run when a requirement is missing')
})

test('the desktop-linux flavour builds FROM the overridable core and adds the accessibility tree', async () => {
  const dockerfile = await readFile(join(ROOT, 'images', 'desktop-linux', 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /^ARG QARE_IMAGE=/m, 'the base is an ARG, so a build pins it')
  assert.match(dockerfile, /^FROM \$QARE_IMAGE$/m, 'the desktop-linux flavour builds FROM the core image')
  assert.match(dockerfile, /^ARG ATSPI_VERSION=/m, 'the tree bridge is pinned')
  assert.match(dockerfile, /DRIVER\.json/, 'the flavour stamps its driver versions beside its drivers')
  assert.match(dockerfile, /QARE_FLAVOUR=desktop-linux/, 'the flavour names itself')
  assert.match(dockerfile, /xvfb/, 'the desktop-linux flavour installs a virtual display')
  assert.match(dockerfile, /at-spi2-core/, 'the desktop-linux flavour installs the tree bridge')
})

test('the CI workflow builds the images, holds the size budget and checks the derived image', async () => {
  const workflow = await readFile(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.match(workflow, /images\/core\/Dockerfile/, 'CI builds the core image')
  assert.match(workflow, /images\/core\/size-budget/, 'CI holds the core image to its size budget')
  assert.match(workflow, /images\/android\/Dockerfile --build-arg QARE_IMAGE=qare-core:ci/, 'CI builds the android flavour from the CI core')
  assert.match(workflow, /images\/desktop-linux\/Dockerfile --build-arg QARE_IMAGE=qare-core:ci/, 'CI builds the desktop-linux flavour from the CI core')
  assert.match(workflow, /images\/check-derived\.sh qare-core:ci qare-web:ci qare-android:ci qare-desktop-linux:ci/, 'CI checks that every derived image reinstalls nothing')
})

test('the release workflow publishes the family, the android flavour for amd64 only', async () => {
  const workflow = await readFile(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
  assert.match(workflow, /  images:/, 'an images job exists')
  assert.match(workflow, /ghcr\.io\/vividynamics\/qare-core:\$\{\{ github\.ref_name \}\}/, 'the core image publishes under the release tag')
  assert.match(workflow, /ghcr\.io\/vividynamics\/qare-web:\$\{\{ github\.ref_name \}\}/, 'the web flavour publishes under the release tag')
  assert.match(workflow, /ghcr\.io\/vividynamics\/qare-android:\$\{\{ github\.ref_name \}\}/, 'the android flavour publishes under the release tag')
  assert.match(workflow, /ghcr\.io\/vividynamics\/qare-desktop-linux:\$\{\{ github\.ref_name \}\}/, 'the desktop-linux flavour publishes under the release tag')
  const platforms = workflow.match(/linux\/amd64,linux\/arm64/g) ?? []
  assert.ok(platforms.length >= 2, 'the core and its client flavours build for both architectures')
  assert.match(workflow, /platforms: linux\/amd64$/m, 'the android flavour builds for amd64 only: its system image is an x86_64 build')
  assert.match(workflow, /QARE_IMAGE=ghcr\.io\/vividynamics\/qare-core:/, 'the flavours build FROM the published core')
  assert.match(workflow, /needs: \[images\]/, 'the guards build against the published family')
  assert.match(workflow, /needs: \[derived-image, android-check, vm-check\]/, 'the release publishes only after every guard passes')
})

test('the release workflow runs the android preboot check both ways', async () => {
  const workflow = await readFile(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
  assert.match(workflow, /android-check:/, 'an android-check job exists')
  assert.match(workflow, /--device \/dev\/kvm/, 'the check runs on a runner with hardware virtualisation')
  assert.match(workflow, /\/opt\/qare\/drivers\/android\/check/, 'the check that runs is the one the published image ships')
  const guard = workflow.split('\n  android-check:')[1]
  const without = guard.split('--user 0')[1]
  assert.ok(without, 'the check also runs without the device mapped')
  assert.match(without, /it must refuse before booting/, 'the run without virtualisation must refuse')
  assert.match(without, /name \/dev\/kvm/, 'the refusal must name the requirement it misses')
})

test('the pipeline pulls the image family instead of building qare from source', async () => {
  // The jobs live in the reusable pipeline (#145); qare.yml only calls it.
  const workflow = await readFile(join(ROOT, '.github', 'workflows', 'pipeline.yml'), 'utf8')
  const { jobs } = parse(workflow)
  assert.match(workflow, /QARE_IMAGE_REF/, 'the run names the image ref in its evidence')
  assert.match(workflow, /QARE_IMAGE_DIGEST/, 'the run names the image digest in its evidence')
  for (const job of ['plan', 'execute', 'judge']) {
    const { steps } = jobs[job]
    const image = steps.find((step) => step.id === 'image')
    assert.equal(image.env.FLAVOUR, job === 'execute' ? '${{ steps.flavour.outputs.flavour }}' : 'core')
    assert.equal(image.env.QARE_VERSION, '${{ needs.collect.outputs.qare-version }}')
    assert.match(image.run, /ghcr\.io\/vividynamics\/qare-\$FLAVOUR:\$QARE_VERSION/)
    assert.match(image.run, /docker pull "\$immutable"/)
    assert.doesNotMatch(JSON.stringify(jobs[job]), /pnpm install --frozen-lockfile/, `the ${job} job builds no qare from source`)
  }
})

test('the no-reinstall check compares the bytes the base ships', async () => {
  const check = await readFile(join(ROOT, 'images', 'check-derived.sh'), 'utf8')
  assert.match(check, /sha256sum/, 'the check compares file digests, not names')
  assert.match(check, /ARG QARE_IMAGE=/, 'the check holds the web recipe to the contract ARG')
})

test('the core and every derived image check the installed nare against the wheel pin before comparing launchers', async () => {
  const check = await readFile(join(ROOT, 'images', 'check-derived.sh'), 'utf8')
  assert.match(check, /expected=.*NARE_SHA256=.*core\/Dockerfile/)
  const loop = check.split('for derived in "$@"; do')[1].split('[ "$derived" = "$base" ] && continue')[0]
  assert.match(loop, /docker run --rm -i "\$derived" node --input-type=module - "\$expected" < .*scripts\/nare-install\.mjs"/)
})

test('offline evidence traces each recipe to the core built by the images job', () => {
  const evidence = recipeEvidence((path) => readFileSync(join(ROOT, path), 'utf8')).join('\n')
  for (const flavour of ['web', 'android', 'desktop-linux']) {
    assert.ok(evidence.includes(`images/${flavour}/Dockerfile --build-arg QARE_IMAGE=qare-core:ci`))
    assert.match(evidence, new RegExp(`images/${flavour}/Dockerfile:[0-9]+: FROM \\$QARE_IMAGE`))
  }
})

test('the offline install requires each measured CLI, the checkout recipes and the same core layers', () => {
  const sha = (n) => 'sha256:' + String(n).repeat(64)
  const pin = { version: '2026.10.1', sha256: 'a'.repeat(64) }
  const images = {}
  for (const [index, flavour] of ['core', 'web', 'android', 'desktop-linux'].entries()) {
    images[flavour] = {
      id: sha(index + 1),
      layers: index === 0 ? [sha(5)] : [sha(5), sha(index + 5)],
      install: { ...pin, flavour, cli: pin.version, contract: 4, module: '/usr/local/lib/python3.12/site-packages/nare/__init__.py' },
    }
  }
  const report = { inputs: imageInputs(), images }
  const output = runtimeEvidence(report, pin)
  for (const flavour of Object.keys(images)) {
    assert.ok(output.some((line) => line.includes(flavour) && line.includes(pin.sha256) && line.includes('contract 4')))
  }
  const bad = (mutate) => {
    const copy = structuredClone(report)
    mutate(copy)
    assert.throws(() => runtimeEvidence(copy, pin))
  }
  bad((r) => { delete r.images.android })
  bad((r) => { r.inputs['images/web/Dockerfile'] = 'old' })
  bad((r) => { r.images.web.layers[0] = sha(9) })
  bad((r) => { r.images.core.layers = [] })
  bad((r) => { r.images.android.install.flavour = 'web' })
  bad((r) => { r.images.android.install.sha256 = 'b'.repeat(64) })
  bad((r) => { r.images.core.install.version = 'old' })
  bad((r) => { r.images.web.install.cli = 'old' })
  bad((r) => { r.images['desktop-linux'].install.contract = 3 })
})

test('the offline recipe check rejects a different base, a missing override or a second install', () => {
  const mutate = (file, change) => () => recipeEvidence((path) => {
    const source = readFileSync(join(ROOT, path), 'utf8')
    return path === file ? change(source) : source
  })
  assert.throws(mutate('images/web/Dockerfile', (text) => text.replace('FROM $QARE_IMAGE', 'FROM other')), /web/)
  assert.throws(mutate('.github/workflows/ci.yml', (text) =>
    text.replace('images/android/Dockerfile --build-arg QARE_IMAGE=qare-core:ci', 'images/android/Dockerfile')), /android/)
  assert.throws(mutate('images/desktop-linux/Dockerfile', (text) => text + '\nRUN pip3 install nare\n'), /desktop-linux/)
  assert.throws(mutate('images/desktop-linux/Dockerfile', (text) =>
    text + '\nRUN python3 -m pip install ' + '\\\n  nare\n'), /desktop-linux/)
})
