import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { parse } from 'yaml'

// The pipeline input execute-vm (#314, ADR-0014): block by default on a
// GitHub-hosted runner and off elsewhere (phase 5), and under block the execute job verifies the guest's provenance with no
// token, runs the plan inside the VM, and never runs it on the runner when
// the VM cannot be had. The boot itself is proven on a hosted runner by CI's
// vm-image job and the release's vm-check (scripts/vm-run.sh).

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const text = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8')
interface Step { name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string> }
interface Job { env?: Record<string, string>; steps: Step[] }
const workflow = parse(text) as { on: { workflow_call: { inputs: Record<string, { default?: string; description?: string }> } }; jobs: Record<string, Job> }
const execute = workflow.jobs.execute!
const stepOf = (name: string): Step => {
  const step = execute.steps.find((candidate) => candidate.name === name)
  expect(step, name).toBeDefined()
  return step!
}
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qare-execute-vm-'))
  dirs.push(dir)
  return dir
}
function bin(dir: string, name: string, script: string): void {
  mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 })
}
function runStep(source: string, dir: string, env: Record<string, string>): { status: number | null; stdout: string; stderr: string; summary: string } {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', source], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, HOME: dir, RUNNER_TEMP: join(dir, 'temp'), GITHUB_STEP_SUMMARY: join(dir, 'summary.md'), ...env },
  })
  const summary = existsSync(join(dir, 'summary.md')) ? readFileSync(join(dir, 'summary.md'), 'utf8') : ''
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, summary }
}

test('execute-vm defaults to empty, which is block on a GitHub-hosted runner and off elsewhere, enforcing by address and on 80 and 443 by name (#314, phase 5)', () => {
  const input = workflow.on.workflow_call.inputs['execute-vm']
  expect(input?.default).toBe('')
  expect(input?.description).not.toContain('not offered to callers')
  expect(input?.description).toContain("'block' runs it inside a Firecracker VM")
  expect(input?.description).toContain('by address, and on ports 80 and 443 by the name each connection asks for')
  expect(input?.description).toContain('A connection on another port reaches only an address a declared host resolved to, and its name is not checked.')
  expect(input?.description).toContain('outbound.hosts')
  expect(input?.description).toContain('an undeclared destination refuses the whole run')
  expect(input?.description).not.toContain('does not yet check the name')
  expect(input?.description).toContain('naming execute-vm: off')
  expect(input?.description).toContain('Left empty, the default, it is block on a GitHub-hosted runner')
  expect(input?.description).toContain('and off on any other; an explicit off or block is honoured on either')
  expect(input?.description).toContain('each package index included, must be in the profile\'s outbound.hosts')
  expect(input?.description).not.toContain('it is off in this release')
  expect(input?.description).toContain('Any other value stops the run by name')
  expect(execute.env?.QARE_EXECUTE_VM).toBe('${{ inputs.execute-vm }}')
  // The warning release is over: nothing warns any more.
  expect(execute.steps.map((step) => step.name)).not.toContain('Warn that execute-vm becomes block on GitHub-hosted runners')
  expect(text).not.toContain('::warning title=execute-vm becomes block')
})

/** The env file a step wrote, as the variables it sets. */
function written(dir: string): Record<string, string> {
  const file = join(dir, 'github-env')
  if (!existsSync(file)) return {}
  return Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter((line) => line !== '').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
}

test('with execute-vm left empty, a GitHub-hosted runner runs execute under block and says so in the step summary, and any other runner stays off (#314, phase 5)', () => {
  const name = 'Choose where execute runs when execute-vm is not set'
  const step = stepOf(name)
  // An explicit off or block never reaches it.
  expect(step.if).toBe("env.QARE_EXECUTE_VM == ''")
  const names = execute.steps.map((candidate) => candidate.name)
  // It decides before anything reads the choice: the prepare step's condition, the run and the teardown.
  expect(names.indexOf(name)).toBeLessThan(names.indexOf('Prepare the VM boundary'))
  expect(names.indexOf(name)).toBeLessThan(names.indexOf('Run the plan'))
  const before = execute.steps.slice(0, names.indexOf(name))
  expect(JSON.stringify(before)).not.toContain('QARE_EXECUTE_VM')
  expect(Object.keys(step.env ?? {})).toEqual(['QARE_VERSION'])
  const dir = scratch()
  const hosted = runStep(step.run ?? '', dir, { RUNNER_ENVIRONMENT: 'github-hosted', QARE_VERSION: '2026.12.50', GITHUB_ENV: join(dir, 'github-env') })
  expect(hosted.status).toBe(0)
  expect(written(dir)).toEqual({ QARE_EXECUTE_VM: 'block' })
  // A notice in the step summary, not a warning annotation.
  expect(hosted.stdout).toBe('')
  expect(hosted.summary).toContain('### execute runs in a VM by default on GitHub-hosted runners')
  expect(hosted.summary).toContain('execute-vm is not set, so this run executes inside a VM under execute-vm: block, which qare 2026.12.50 makes the default on GitHub-hosted runners.')
  expect(hosted.summary).toContain('an undeclared destination refuses the run, naming it')
  expect(hosted.summary).toContain('under outbound.hosts in the profile (.qa/config.yml), every package index and registry a build or a test installs from included')
  expect(hosted.summary).toContain('or set execute-vm: off to run execute on the runner, with no VM boundary')
  // No dash as punctuation in a sentence the caller reads.
  expect(hosted.summary).not.toMatch(/[\u2013\u2014]/)
  // A self-hosted runner, or one that does not say, stays off, and nothing is said.
  for (const environment of ['self-hosted', '']) {
    const other = scratch()
    const result = runStep(step.run ?? '', other, { RUNNER_ENVIRONMENT: environment, QARE_VERSION: '2026.12.50', GITHUB_ENV: join(other, 'github-env') })
    expect(result.status).toBe(0)
    expect(written(other)).toEqual({ QARE_EXECUTE_VM: 'off' })
    expect(result.stdout).toBe('')
    expect(result.summary).toBe('')
  }
})

test('the prepare step runs only when the VM is asked for, after the flavour image is pulled, and holds no token (rule 7)', () => {
  const names = execute.steps.map((step) => step.name)
  const prepare = names.indexOf('Prepare the VM boundary')
  expect(prepare).toBeGreaterThan(names.indexOf('Pull the flavour image'))
  expect(prepare).toBeLessThan(names.indexOf('Run the plan'))
  const step = stepOf('Prepare the VM boundary')
  expect(step.if).toBe("env.QARE_EXECUTE_VM != 'off' && env.QARE_EXECUTE_VM != ''")
  expect(Object.keys(step.env ?? {})).toEqual(['QARE_VERSION', 'FLAVOUR'])
  // The attestation is read from the registry anonymously and verified
  // offline: no token reaches the job that runs pull request code.
  const source = JSON.stringify(step)
  for (const forbidden of ['secrets.', 'github.token', 'GH_TOKEN', 'GITHUB_TOKEN']) expect(source).not.toContain(forbidden)
  expect(step.run).toContain('gh attestation verify "oci://$immutable" --bundle attestation.json')
  expect(step.run).toContain('--repo ViviDynamics/qare --signer-workflow ViviDynamics/qare/.github/workflows/release.yml')
  // Nothing in execute names a secret or a token, with the VM or without.
  const job = JSON.stringify(execute)
  expect(job).not.toContain('secrets.')
  expect(job).not.toContain('github.token')
})

test('execute-vm takes off or block, and any other value stops the run by name', () => {
  const dir = scratch()
  const result = runStep(stepOf('Prepare the VM boundary').run!, dir, { QARE_EXECUTE_VM: 'record', QARE_VERSION: '2026.12.40' })
  expect(result.status).toBe(1)
  expect(result.stdout).toContain("::error::execute-vm takes 'off' or 'block', not 'record': nothing was run")
  expect(result.summary).toContain("execute-vm takes 'off' or 'block', not 'record'")
})

/** The prepare step with /dev/kvm standing for a device the test chooses: /dev/null is a character device, a missing path is none. */
function prepare(dir: string, kvm: string, env: Record<string, string> = {}) {
  bin(dir, 'uname', '[ "$1" = -m ] && echo "${FAKE_ARCH:-x86_64}" || echo Linux')
  const source = stepOf('Prepare the VM boundary').run!
  expect(source).toContain('[ -c /dev/kvm ]')
  return runStep(source.replace('[ -c /dev/kvm ]', `[ -c ${kvm} ]`), dir, { QARE_EXECUTE_VM: 'block', QARE_VERSION: '2026.12.40', ...env })
}
const state = (dir: string, name: string): string => readFileSync(join(dir, 'temp/qare-vm', name), 'utf8').trim()

test('a runner without /dev/kvm, or not x86_64, is refused by name before the registry is asked anything', () => {
  const dir = scratch()
  bin(dir, 'docker', 'echo "docker $*" >> "$HOME/calls"; exit 1')
  bin(dir, 'curl', 'echo "curl $*" >> "$HOME/calls"; exit 1')
  const missing = prepare(dir, join(dir, 'no-kvm'))
  expect(missing.status).toBe(0)
  expect(state(dir, 'verdict')).toBe('refused')
  expect(state(dir, 'reason')).toBe('refused: unmet requirement: a VM boundary (execute-vm: block): /dev/kvm is not there on this runner. Nothing was provisioned.')
  expect(existsSync(join(dir, 'temp/qare-vm/image'))).toBe(false)
  const arm = prepare(dir, '/dev/null', { FAKE_ARCH: 'aarch64' })
  expect(arm.status).toBe(0)
  expect(state(dir, 'reason')).toBe('refused: unmet requirement: a VM boundary (execute-vm: block): the VM boots on x86_64, and this runner is aarch64. Nothing was provisioned.')
  expect(existsSync(join(dir, 'calls'))).toBe(false)
})

test('the android flavour is refused under block, naming execute-vm: off, before the registry is asked anything (#314)', () => {
  const dir = scratch()
  bin(dir, 'docker', 'echo "docker $*" >> "$HOME/calls"; exit 1')
  bin(dir, 'curl', 'echo "curl $*" >> "$HOME/calls"; exit 1')
  const android = prepare(dir, '/dev/null', { FLAVOUR: 'android' })
  expect(android.status).toBe(0)
  expect(state(dir, 'verdict')).toBe('refused')
  expect(state(dir, 'reason')).toBe(
    'refused: unmet requirement: a VM boundary (execute-vm: block): the android flavour runs an emulator, which the VM does not offer; execute-vm: off runs it on the runner. Nothing was provisioned.',
  )
  expect(existsSync(join(dir, 'calls'))).toBe(false)
})

const DIGEST = `sha256:${'c'.repeat(64)}`
const BUNDLE = `sha256:${'d'.repeat(64)}`
const LAYER = `sha256:${'e'.repeat(64)}`

/** A registry and a docker that answer as ghcr and a hosted runner would, each switchable to fail. */
function fakes(dir: string): void {
  const files = join(dir, 'image-files')
  mkdirSync(files, { recursive: true })
  const manifest: Record<string, string> = {}
  // Every file the real VM.json lists, so a file the step leaves behind fails its check here.
  for (const name of ['vmlinux', 'kernel.config', 'rootfs.img', 'firecracker', 'jailer', 'qare-vm-run']) {
    writeFileSync(join(files, name), `${name} bytes`)
    manifest[name] = createHash('sha256').update(`${name} bytes`).digest('hex')
  }
  writeFileSync(join(files, 'VM.json'), JSON.stringify({ versions: { firecracker: 'v1.18.0' }, files: manifest }))
  bin(dir, 'docker', `echo "docker $*" >> "$HOME/calls"
case "$1 $2" in
  "buildx imagetools")
    if [ -n "\${FAKE_MISSING_FIRST:-}" ] && [ "$(grep -c '^docker buildx ' "$HOME/calls")" = 1 ]; then
      echo "ERROR: $4: not found" >&2
      exit 1
    fi
    echo "${DIGEST}" ;;
  "pull -q")
    if [ "$(grep -c '^docker pull ' "$HOME/calls")" -le "\${FAKE_FAILURES:-0}" ]; then
      echo 'BLOB_UNKNOWN: blob unknown to registry' >&2
      exit 1
    fi
    [ -z "\${FAKE_PULL_FAILS:-}" ] ;;
  "create --platform") echo cid ;;
  "cp -q") cp "${files}/\${3#cid:/}" "$4" ;;
  "rm cid") ;;
  *) exit 1 ;;
esac`)
  bin(dir, 'sleep', 'echo "sleep $1" >> "$HOME/calls"')
  bin(dir, 'curl', `echo "curl $*" >> "$HOME/calls"
url="\${*: -1}"
case "$url" in
  *token*) echo '{"token":"anonymous"}' ;;
  */manifests/sha256-*) [ -n "\${FAKE_NO_BUNDLE:-}" ] && echo '{"manifests":[]}' || echo '{"manifests":[{"artifactType":"application/vnd.dev.sigstore.bundle.v0.3+json","digest":"${BUNDLE}"}]}' ;;
  */manifests/${BUNDLE}) echo '{"layers":[{"digest":"${LAYER}"}]}' ;;
  */blobs/${LAYER}) while [ $# -gt 0 ]; do [ "$1" = -o ] && echo '{"bundle":true}' > "$2"; shift; done ;;
  *) exit 22 ;;
esac`)
  bin(dir, 'gh', 'echo "gh $*" >> "$HOME/calls"; [ -z "${FAKE_VERIFY_FAILS:-}" ] || { echo "verifying with issuer sigstore.dev: no matching attestation" >&2; exit 1; }')
}

test('guest pull recovery keeps the attested digest and never creates a VM from an exhausted pull', () => {
  for (const failures of [1, 2]) {
    const dir = scratch()
    fakes(dir)
    const result = prepare(dir, '/dev/null', { FAKE_MISSING_FIRST: '1', FAKE_FAILURES: String(failures) })
    expect(result.status, result.stderr).toBe(0)
    const calls = readFileSync(join(dir, 'calls'), 'utf8')
    const image = `ghcr.io/vividynamics/qare-vm@${DIGEST}`
    expect(calls.match(/docker buildx imagetools inspect/g)).toHaveLength(2)
    expect(calls.match(/^sleep .*$/gm)).toEqual(['sleep 2', 'sleep 6'])
    expect(calls.match(/gh attestation verify/g)).toHaveLength(1)
    expect(calls.lastIndexOf('imagetools inspect')).toBeLessThan(calls.indexOf('gh attestation verify'))
    expect(calls.indexOf('gh attestation verify')).toBeLessThan(calls.indexOf('docker pull'))
    expect(calls.match(/^docker pull .*$/gm)).toEqual(Array(2).fill(`docker pull -q ${image}`))
    if (failures === 1) {
      expect(state(dir, 'image')).toBe(image)
    } else {
      expect(state(dir, 'verdict')).toBe('blocked')
      expect(calls).not.toContain('docker create')
      expect(existsSync(join(dir, 'temp/qare-vm/image'))).toBe(false)
    }
  }
})

test('under block the guest is resolved to its digest, its attestation read anonymously from the registry and verified, and its files held to VM.json', () => {
  const dir = scratch()
  fakes(dir)
  const result = prepare(dir, '/dev/null')
  expect(result.status, result.stderr).toBe(0)
  expect(existsSync(join(dir, 'temp/qare-vm/verdict'))).toBe(false)
  expect(state(dir, 'image')).toBe(`ghcr.io/vividynamics/qare-vm@${DIGEST}`)
  const calls = readFileSync(join(dir, 'calls'), 'utf8')
  expect(calls).toContain(`docker buildx imagetools inspect ghcr.io/vividynamics/qare-vm:2026.12.40`)
  expect(calls).toContain('ghcr.io/token?scope=repository:vividynamics/qare-vm:pull')
  expect(calls).toContain(`gh attestation verify oci://ghcr.io/vividynamics/qare-vm@${DIGEST} --bundle attestation.json --repo ViviDynamics/qare --signer-workflow ViviDynamics/qare/.github/workflows/release.yml`)
  // Verified before it is pulled, and pulled before anything is taken out of it.
  expect(calls.indexOf('gh attestation verify')).toBeLessThan(calls.indexOf('docker pull'))
  expect(calls.indexOf('docker pull')).toBeLessThan(calls.indexOf('docker create'))
  // No credential is sent anywhere but the registry's own anonymous token.
  expect(calls).not.toMatch(/Bearer (?!anonymous)/)
  expect(readFileSync(join(dir, 'temp/qare-vm/files/qare-vm-run'), 'utf8')).toBe('qare-vm-run bytes')
  expect(result.summary).toContain(`provenance verified against ViviDynamics/qare's release workflow`)
})

test('a guest with no attestation, one that does not verify, or a file that does not match VM.json is blocked by name, and nothing of it is pulled or run', () => {
  for (const [env, reason] of [
    [{ FAKE_NO_BUNDLE: '1' }, `the VM boundary (execute-vm: block) could not start: ghcr.io/vividynamics/qare-vm@${DIGEST} has no provenance attestation in the registry`],
    [{ FAKE_VERIFY_FAILS: '1' }, `the VM boundary (execute-vm: block) could not start: ghcr.io/vividynamics/qare-vm@${DIGEST} has no provenance attestation that verifies against ViviDynamics/qare's release workflow`],
  ] as const) {
    const dir = scratch()
    fakes(dir)
    const result = prepare(dir, '/dev/null', env)
    expect(result.status, result.stderr).toBe(0)
    expect(state(dir, 'verdict')).toBe('blocked')
    expect(state(dir, 'reason').startsWith(reason)).toBe(true)
    expect(existsSync(join(dir, 'temp/qare-vm/image'))).toBe(false)
    expect(readFileSync(join(dir, 'calls'), 'utf8')).not.toContain('docker pull')
  }
  const dir = scratch()
  fakes(dir)
  writeFileSync(join(dir, 'image-files/qare-vm-run'), 'tampered')
  prepare(dir, '/dev/null')
  expect(state(dir, 'verdict')).toBe('blocked')
  expect(state(dir, 'reason')).toBe(`the VM boundary (execute-vm: block) could not start: a file in ghcr.io/vividynamics/qare-vm@${DIGEST} does not match the SHA-256 its VM.json names`)
  expect(existsSync(join(dir, 'temp/qare-vm/image'))).toBe(false)
})

/** The run step's environment, as compose-boot.sh hands it. */
function runEnv(dir: string): Record<string, string> {
  return {
    IMAGE_REF: `ghcr.io/vividynamics/qare-core@${DIGEST}`,
    IMAGE_TAG_REF: 'ghcr.io/vividynamics/qare-core:2026.12.40',
    IMAGE_DIGEST: `ghcr.io/vividynamics/qare-core@${DIGEST}`,
    BASE_SHA: 'base',
    HEAD_SHA: 'head',
    PR_NUMBER: '7',
    PROFILE: '.qa',
    FLAKE_ATTEMPTS: '2',
    QUARANTINE: '.qa',
    BUILD_CACHE: '',
    QARE_EXECUTE_VM: 'block',
    RUNNER_ENVIRONMENT: 'github-hosted',
    FAKE_DIR: dir,
  }
}

function runFakes(dir: string): void {
  mkdirSync(join(dir, 'temp/qare-vm/files'), { recursive: true })
  writeFileSync(join(dir, 'temp/qare-docker-access'), '--network\nhost\n-v\n/var/run/docker.sock:/var/run/docker.sock\n')
  // git: the base worktree is made, as on a runner.
  bin(dir, 'git', 'if [ "$1" = worktree ]; then mkdir -p "${@: -2:1}"; fi; [ "$1" = cat-file ] && exit 0; exit 0')
  // docker: records each call; refuse and images answer as the image would.
  bin(dir, 'docker', `printf '%s\\n' "$*" >> "$FAKE_DIR/docker-calls"
case "$*" in
  *"qare boundary refuse"*) mkdir -p evidence; echo '{"verdict":"refused","criteria":[]}' > evidence/result.json; exit 3 ;;
  *"qare boundary images"*) echo '{"images":[{"ref":"busybox:1.36","for":["app.boot.image"]}],"unresolved":[]}' ;;
  *"qare boundary policy"*) [ -z "\${FAKE_POLICY_FAILS:-}" ] || { echo 'qare boundary policy: no profile at .qa' >&2; exit 4; }; echo '{"schemaVersion":"1","allowed":[],"addresses":[],"unreachable":[],"stubs":[],"never":["10.0.0.0/8"]}' ;;
esac
exit 0`)
}

test('under block, a boundary the prepare step could not have is written as the run\'s result, and the plan never runs on the runner', () => {
  const dir = scratch()
  runFakes(dir)
  writeFileSync(join(dir, 'temp/qare-vm/verdict'), 'refused\n')
  writeFileSync(join(dir, 'temp/qare-vm/reason'), 'refused: unmet requirement: a VM boundary (execute-vm: block): /dev/kvm is not there on this runner. Nothing was provisioned.\n')
  const result = runStep(stepOf('Run the plan').run!, dir, runEnv(dir))
  // A refusal it recorded exits 0, as every refused run does.
  expect(result.status, result.stderr).toBe(0)
  // The image is tagged for the guest; the one container started is the refusal's.
  const calls = readFileSync(join(dir, 'docker-calls'), 'utf8').trim().split('\n').filter((call) => call.startsWith('run '))
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatch(/^run --network none --rm -u \S+ -e HOME=\/tmp /)
  expect(calls[0]).toContain('ghcr.io/vividynamics/qare-core:2026.12.40 qare boundary refuse --verdict refused --reason refused: unmet requirement: a VM boundary (execute-vm: block): /dev/kvm is not there on this runner. Nothing was provisioned. --plan plan.json --id pr-7')
  expect(calls[0]).not.toContain(' qare run ')
  expect(calls[0]).not.toContain('docker.sock')
})

test('under block, the run goes to qare-vm-run with the same run line, the guest\'s own docker access, the inputs at their paths and the images the job needs', () => {
  const dir = scratch()
  runFakes(dir)
  mkdirSync(join(dir, 'temp/qare-docker-client'), { recursive: true })
  writeFileSync(join(dir, 'temp/qare-docker-client/docker'), '')
  writeFileSync(join(dir, 'temp/qare-docker-client/docker-compose'), '')
  writeFileSync(join(dir, 'temp/qare-vm/image'), `ghcr.io/vividynamics/qare-vm@${DIGEST}\n`)
  writeFileSync(join(dir, 'temp/qare-vm/files/qare-vm-run'), 'printf "%s\\n" "$@" > "$FAKE_DIR/vm-args"; mkdir -p evidence; echo "{\\"verdict\\":\\"passed\\",\\"criteria\\":[]}" > evidence/result.json; exit 0\n')
  const result = runStep(stepOf('Run the plan').run!, dir, runEnv(dir))
  expect(result.status, result.stderr).toBe(0)
  const args = readFileSync(join(dir, 'vm-args'), 'utf8').trim().split('\n')
  const at = (name: string): string | undefined => args[args.indexOf(name) + 1]
  expect(at('--files')).toBe(join(dir, 'temp/qare-vm/files'))
  expect(at('--vm-image')).toBe(`ghcr.io/vividynamics/qare-vm@${DIGEST}`)
  expect(at('--image')).toBe('ghcr.io/vividynamics/qare-core:2026.12.40')
  expect(at('--workspace')).toBe(dir)
  expect(args.filter((_, index) => args[index - 1] === '--input')).toEqual([join(dir, 'temp/qare-base'), join(dir, 'temp/qare-quarantine')])
  expect(at('--extra')).toBe(join(dir, 'temp/qare-quarantine/quarantine.json'))
  // The images were listed from the job's own arguments, with no network, no
  // docker socket, the checkouts read-only and the runner's compose plugin.
  expect(at('--images')).toBe(join(dir, 'temp/qare-vm/images.json'))
  expect(JSON.parse(readFileSync(join(dir, 'temp/qare-vm/images.json'), 'utf8')).images[0].ref).toBe('busybox:1.36')
  const listing = readFileSync(join(dir, 'docker-calls'), 'utf8').split('\n').find((call) => call.includes('qare boundary images')) ?? ''
  expect(listing).toMatch(/^run --rm --network none -u \S+ -e HOME=\/tmp /)
  expect(listing).toContain(`-v ${dir}:${dir}:ro`)
  expect(listing).toContain(`-v ${join(dir, 'temp/qare-base')}:${join(dir, 'temp/qare-base')}:ro`)
  expect(listing).toContain(`-v ${join(dir, 'temp/qare-docker-client/docker-compose')}:/usr/local/lib/docker/cli-plugins/docker-compose:ro`)
  expect(listing).toContain('qare boundary images --plan plan.json --id pr-7')
  expect(listing).toContain(`--base-repo ${join(dir, 'temp/qare-base')}`)
  expect(listing).not.toContain('docker.sock')
  // The allow list was derived the same way, and handed to the VM's runner side (phase 4).
  expect(at('--policy')).toBe(join(dir, 'temp/qare-vm/policy.json'))
  expect(JSON.parse(readFileSync(join(dir, 'temp/qare-vm/policy.json'), 'utf8')).schemaVersion).toBe('1')
  const policy = readFileSync(join(dir, 'docker-calls'), 'utf8').split('\n').find((call) => call.includes('qare boundary policy')) ?? ''
  expect(policy).toMatch(/^run --rm --network none -u \S+ -e HOME=\/tmp /)
  expect(policy).toContain('qare boundary policy --plan plan.json --id pr-7')
  expect(policy).not.toContain('docker.sock')
  const line = args.slice(args.indexOf('--') + 1)
  // The guest knows the flavour image by its tag; the evidence still names the digest.
  expect(line).toContain('QARE_IMAGE_REF=ghcr.io/vividynamics/qare-core:2026.12.40')
  expect(line).toContain(`QARE_IMAGE_DIGEST=ghcr.io/vividynamics/qare-core@${DIGEST}`)
  // The guest's run reads the images it was handed from its own daemon.
  expect(line).toContain('QARE_IMAGES_HANDED_IN=1')
  const image = line.indexOf('ghcr.io/vividynamics/qare-core:2026.12.40')
  expect(line.slice(image + 1, image + 5)).toEqual(['qare', 'run', '--plan', 'plan.json'])
  expect(line.slice(-2)).toEqual(['--evidence', 'evidence'])
  // The runner's docker is never handed into the VM, and the build cache stays out.
  expect(line.join(' ')).not.toContain('docker.sock')
  expect(line).not.toContain('--network')
  expect(line.join(' ')).not.toContain('build-cache')
  // The guest copied the quarantine store in itself; the step does not lay the runner's over it.
  expect(existsSync(join(dir, 'evidence/quarantine.json'))).toBe(false)
  // The flavour image was tagged for the guest, and the plan ran nowhere else.
  const calls = readFileSync(join(dir, 'docker-calls'), 'utf8')
  expect(calls).toContain(`tag ghcr.io/vividynamics/qare-core@${DIGEST} ghcr.io/vividynamics/qare-core:2026.12.40`)
  expect(calls).not.toContain(' qare run ')
})

test('under block, an allow list that cannot be derived blocks the run by name, and the VM is never booted without it (#314)', () => {
  const dir = scratch()
  runFakes(dir)
  writeFileSync(join(dir, 'temp/qare-vm/image'), `ghcr.io/vividynamics/qare-vm@${DIGEST}\n`)
  writeFileSync(join(dir, 'temp/qare-vm/files/qare-vm-run'), 'echo booted > "$FAKE_DIR/vm-booted"; exit 0\n')
  const result = runStep(stepOf('Run the plan').run!, dir, { ...runEnv(dir), FAKE_POLICY_FAILS: '1' })
  // The refusal's fake exits 3, as a refused run does; this one is a block, but the fake answers alike.
  expect(result.status, result.stderr).toBe(0)
  expect(existsSync(join(dir, 'vm-booted'))).toBe(false)
  const refusal = readFileSync(join(dir, 'docker-calls'), 'utf8').split('\n').find((call) => call.includes('qare boundary refuse')) ?? ''
  expect(refusal).toContain('--verdict blocked --reason the VM boundary (execute-vm: block) could not start: the allow list could not be derived from the profile: qare boundary policy: no profile at .qa')
})

test('under block, the teardown step leaves the runner\'s daemon alone: the stack ended with the VM', () => {
  const dir = scratch()
  mkdirSync(join(dir, 'evidence'))
  writeFileSync(join(dir, 'evidence/isolation.json'), '{"project":"qare-pr-7"}')
  mkdirSync(join(dir, 'temp'))
  writeFileSync(join(dir, 'temp/qare-docker-access'), '')
  bin(dir, 'docker', 'echo "$*" >> "$HOME/calls"')
  const result = runStep(stepOf('Tear down what the run booted').run!, dir, { QARE_EXECUTE_VM: 'block', IMAGE_REF: 'qare-core:ci' })
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('what it booted ended with the VM')
  expect(existsSync(join(dir, 'calls'))).toBe(false)
})

// Phase 6 (#314): main_execute runs in the VM as execute does, and the build
// cache goes in on the inputs disk and, from main_execute, comes back out on a
// disk of its own.
const mainExecute = workflow.jobs.main_execute!
const mainStepOf = (name: string): Step => {
  const step = mainExecute.steps.find((candidate) => candidate.name === name)
  expect(step, name).toBeDefined()
  return step!
}

test('main_execute reads execute-vm as execute does, and chooses and prepares the VM with execute\'s own steps, word for word (#314, phase 6)', () => {
  expect(mainExecute.env?.QARE_EXECUTE_VM).toBe('${{ inputs.execute-vm }}')
  const names = mainExecute.steps.map((step) => step.name)
  for (const name of ['Choose where execute runs when execute-vm is not set', 'Prepare the VM boundary']) {
    const own = mainStepOf(name)
    const executes = stepOf(name)
    expect(own.run, name).toBe(executes.run)
    expect(own.if, name).toBe(executes.if)
    expect(Object.keys(own.env ?? {}), name).toEqual(Object.keys(executes.env ?? {}))
    expect(own.env?.QARE_VERSION, name).toBe('${{ needs.main_collect.outputs.qare-version }}')
    expect(names.indexOf(name)).toBeGreaterThan(names.indexOf('Pull the flavour image'))
    expect(names.indexOf(name)).toBeLessThan(names.indexOf('Run the plan on main'))
  }
  expect(names.indexOf('Choose where execute runs when execute-vm is not set')).toBeLessThan(names.indexOf('Prepare the VM boundary'))
  // Nothing before the choice reads it, and nothing in main_execute names a secret or a token.
  expect(JSON.stringify(mainExecute.steps.slice(0, names.indexOf('Choose where execute runs when execute-vm is not set')))).not.toContain('QARE_EXECUTE_VM')
  const job = JSON.stringify(mainExecute)
  expect(job).not.toContain('secrets.')
  expect(job).not.toContain('github.token')
})

/** The main lane's run step's environment. */
function mainEnv(dir: string): Record<string, string> {
  const env = runEnv(dir)
  delete env.BASE_SHA
  delete env.PR_NUMBER
  return { ...env, HEAD_SHA: 'head', RUN_ID: '9', RUN_ATTEMPT: '1' }
}

function vmFakes(dir: string): void {
  runFakes(dir)
  writeFileSync(join(dir, 'temp/qare-vm/image'), `ghcr.io/vividynamics/qare-vm@${DIGEST}\n`)
  writeFileSync(join(dir, 'temp/qare-vm/files/qare-vm-run'), 'printf "%s\\n" "$@" > "$FAKE_DIR/vm-args"; mkdir -p evidence; echo "{\\"verdict\\":\\"passed\\",\\"criteria\\":[]}" > evidence/result.json; exit 0\n')
}

const vmArgs = (dir: string): { args: string[]; at: (name: string) => string | undefined; all: (name: string) => string[]; line: string[] } => {
  const args = readFileSync(join(dir, 'vm-args'), 'utf8').trim().split('\n')
  const line = args.slice(args.indexOf('--') + 1)
  return { args, line, at: (name) => args[args.indexOf(name) + 1], all: (name) => args.filter((_, index) => args[index - 1] === name && index < args.indexOf('--')) }
}

test('under block, main_execute\'s run goes to qare-vm-run with one side, the quarantine store and the build cache in and out by disk, and never runs on the runner (#314, phase 6)', () => {
  const dir = scratch()
  vmFakes(dir)
  const result = runStep(mainStepOf('Run the plan on main').run!, dir, { ...mainEnv(dir), BUILD_CACHE: 'true' })
  expect(result.status, result.stderr).toBe(0)
  const { at, all, line } = vmArgs(dir)
  const cache = join(dir, 'temp/qare-build-cache')
  const written = join(dir, 'temp/qare-build-cache-new')
  expect(at('--workspace')).toBe(dir)
  // No base side: the base and the head are one commit.
  expect(all('--input')).toEqual([join(dir, 'temp/qare-quarantine'), cache])
  expect(at('--extra')).toBe(join(dir, 'temp/qare-quarantine/quarantine.json'))
  expect(at('--cache-out')).toBe(written)
  expect(at('--policy')).toBe(join(dir, 'temp/qare-vm/policy.json'))
  expect(at('--images')).toBe(join(dir, 'temp/qare-vm/images.json'))
  // The run line: the same run, the cache read and written at its own paths, the evidence last.
  const image = line.indexOf('ghcr.io/vividynamics/qare-core:2026.12.40')
  expect(line.slice(image + 1, image + 3)).toEqual(['qare', 'run'])
  expect(line[line.indexOf('--id') + 1]).toBe('main-9-1')
  expect(line[line.indexOf('--base') + 1]).toBe('head')
  expect(line).not.toContain('--base-repo')
  expect(line[line.indexOf('--build-cache-from') + 1]).toBe(cache)
  expect(line[line.indexOf('--build-cache-to') + 1]).toBe(written)
  expect(line).toContain(`${cache}:${cache}`)
  expect(line).toContain(`${written}:${written}`)
  expect(line.slice(-2)).toEqual(['--evidence', 'evidence'])
  expect(line.join(' ')).not.toContain('docker.sock')
  expect(line.join(' ')).not.toContain('BUILDX_')
  // The plan ran nowhere else, and the listing and the allow list ran with no network.
  const calls = readFileSync(join(dir, 'docker-calls'), 'utf8')
  expect(calls).not.toContain(' qare run ')
  for (const kind of ['images', 'policy']) {
    const call = calls.split('\n').find((entry) => entry.includes(`qare boundary ${kind}`)) ?? ''
    expect(call, kind).toMatch(/^run --rm --network none -u \S+ -e HOME=\/tmp /)
    expect(call, kind).toContain(`qare boundary ${kind} --plan plan.json --id main-9-1`)
    expect(call, kind).not.toContain('build-cache')
  }
  // With the cache off, nothing of it goes in or comes out.
  const off = scratch()
  vmFakes(off)
  expect(runStep(mainStepOf('Run the plan on main').run!, off, { ...mainEnv(off), BUILD_CACHE: '' }).status).toBe(0)
  expect(vmArgs(off).args.join(' ')).not.toContain('build-cache')
  expect(vmArgs(off).args).not.toContain('--cache-out')
})

test('under block, main_execute writes the boundary the prepare step could not have as its result, and runs nothing on the runner (#314, phase 6)', () => {
  const dir = scratch()
  runFakes(dir)
  writeFileSync(join(dir, 'temp/qare-vm/verdict'), 'blocked\n')
  writeFileSync(join(dir, 'temp/qare-vm/reason'), 'the VM boundary (execute-vm: block) could not start: the guest image ghcr.io/vividynamics/qare-vm:2026.12.40 could not be resolved to its registry digest\n')
  const result = runStep(mainStepOf('Run the plan on main').run!, dir, mainEnv(dir))
  expect(result.status, result.stderr).toBe(0)
  const calls = readFileSync(join(dir, 'docker-calls'), 'utf8').trim().split('\n').filter((call) => call.startsWith('run '))
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatch(/^run --network none --rm -u \S+ -e HOME=\/tmp /)
  expect(calls[0]).toContain('qare boundary refuse --verdict blocked --reason the VM boundary (execute-vm: block) could not start: the guest image')
  expect(calls[0]).toContain('--id main-9-1')
  expect(calls[0]).not.toContain('docker.sock')
})

test('under block, a pull request\'s run hands the restored build cache in and writes none (#314, phase 6)', () => {
  const dir = scratch()
  vmFakes(dir)
  const result = runStep(stepOf('Run the plan').run!, dir, { ...runEnv(dir), BUILD_CACHE: 'true' })
  expect(result.status, result.stderr).toBe(0)
  const { args, all, line } = vmArgs(dir)
  const cache = join(dir, 'temp/qare-build-cache')
  expect(all('--input')).toEqual([join(dir, 'temp/qare-base'), join(dir, 'temp/qare-quarantine'), cache])
  expect(args).not.toContain('--cache-out')
  expect(line[line.indexOf('--build-cache-from') + 1]).toBe(cache)
  expect(line).not.toContain('--build-cache-to')
  expect(line).toContain(`${cache}:${cache}`)
  expect(line.join(' ')).not.toContain('qare-build-cache-new')
  expect(line.slice(-2)).toEqual(['--evidence', 'evidence'])
})
