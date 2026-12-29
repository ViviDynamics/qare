// Check the installed distribution, not just the launcher: two different
// versions can have byte-identical /usr/local/bin/nare scripts (#561).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

function checkInstall(expected, target) {
  assert.match(expected, /^[a-f0-9]{64}$/)
  const env = target ? { ...process.env, PYTHONPATH: target } : process.env
  const installed = JSON.parse(execFileSync('python3', ['-P', '-c', [
    'import json, importlib.metadata as m, nare',
    'dist = m.distribution("nare")',
    'source = json.loads(dist.read_text("direct_url.json"))',
    'if str(dist.locate_file("nare/__init__.py")) != nare.__file__: raise RuntimeError("another module shadows the installed nare")',
    'print(json.dumps(dict(version=dist.version, module=nare.__file__, sha256=source["archive_info"]["hashes"]["sha256"])))',
  ].join('\n')], { env, encoding: 'utf8' }))
  assert.equal(installed.sha256, expected)
  if (target) assert.equal(installed.module, join(target, 'nare/__init__.py'))
  const [cli, args] = target ? ['python3', [join(target, 'bin/nare'), 'contract']] : ['nare', ['contract']]
  const contract = JSON.parse(execFileSync(cli, args, { env, encoding: 'utf8' }))
  assert.equal(contract.nare, installed.version)
  assert.equal(contract.contract, 4)
  if (!target && process.argv[3] === '--json') {
    console.log(JSON.stringify({ ...installed, flavour: process.env.QARE_FLAVOUR, cli: contract.nare, contract: contract.contract }))
    return
  }
  console.log('Installed nare:', installed)
  console.log(`Verified nare CLI ${contract.nare} (contract ${contract.contract})`)
  return installed
}

if (process.argv[1] === '-') {
  // CI pipes this script into each built image with the expected wheel hash.
  checkInstall(process.argv[2])
} else {
  // The offline command cannot build images. Exercise the core recipe's
  // actual download, hash check and pip install using a file URL, a private
  // target and the dependencies already in the released image.
  const { checkedWheel, recipe, digest, url } = await import('../.qa/checks/nare-wheel.mjs')
  const install = recipe.match(/^RUN .*\n(?:.*\\\n)*.*$/gm)?.find((block) => block.includes('"$NARE_WHEEL"'))
  assert.ok(install?.includes('sha256sum --check --strict'))
  const root = mkdtempSync(join(tmpdir(), 'qare-install-'))
  try {
    const local = join(root, basename(url))
    const target = join(root, 'installed')
    copyFileSync(checkedWheel(), local)
    const wheelURL = pathToFileURL(local).href
    console.log(`Offline core install from the build artifact: NARE_WHEEL=${wheelURL}`)
    execFileSync('sh', ['-ec', install.slice(4).replaceAll('/tmp/qare-nare', './download')], {
      cwd: root, stdio: 'inherit',
      env: {
        ...process.env, NARE_WHEEL: wheelURL, NARE_SHA256: digest,
        PIP_TARGET: target, PIP_NO_INDEX: '1', PIP_NO_DEPS: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1',
      },
    })
    const installed = checkInstall(digest, target)
    // The offline download uses file://. Check the recipe's release URL
    // against the installed distribution and report the two sources separately.
    const version = installed.version
    assert.equal(url, `https://github.com/ViviDynamics/nare/releases/download/${version}/nare-${version}-py3-none-any.whl`)
    console.log(`Verified images/core/Dockerfile pin: NARE_WHEEL=${url} NARE_SHA256=${installed.sha256}`)
    const { recipeEvidence } = await import('../.qa/checks/nare-recipes.mjs')
    const evidence = recipeEvidence((path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8'))
    const { runtimeEvidence } = await import('../.qa/checks/nare-images.mjs')
    const report = JSON.parse(readFileSync(new URL('../qare-artefacts/nare-images.json', import.meta.url), 'utf8'))
    console.log('Measured in the QARE build job, checked offline against this checkout and installation:')
    console.log(runtimeEvidence(report, installed).join('\n'))
    console.log(evidence.join('\n'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
