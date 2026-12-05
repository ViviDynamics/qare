import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { parse } from 'yaml'

// Exploration in the plan job (#377): the steps that boot and serve the base
// app hold nothing, the plan step holds what it held, and a profile that does
// not explore gets the plan step it had before. A target profile (#464) is
// served the same way, with nothing booted and no docker handed out.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
interface Step { name?: string; id?: string; if?: string; run?: string; uses?: string; env?: Record<string, string>; with?: Record<string, string> }
const pipeline = parse(readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8')) as { jobs: Record<string, { steps: Step[] }> }
const steps = pipeline.jobs.plan!.steps
const step = (name: string): Step => {
  const found = steps.find((candidate) => candidate.name === name)
  expect(found, name).toBeDefined()
  return found!
}

// The steps either kind of exploration runs, the ones only a booted base app
// needs, and the one only a target does.
const SHARED_STEPS = ['Pull the web image for exploration', 'Serve the app to the planner', 'Tear down the explored app', 'Upload the exploration logs']
const BASE_STEPS = ["Find the runner's docker for exploration", 'Boot the base app for the planner']
const TARGET_STEPS = ['Name the target for the planner']
const EXPLORE_STEPS = [...SHARED_STEPS, ...BASE_STEPS, ...TARGET_STEPS]
const BOTH = "(steps.explore.outputs.explore == 'base' || steps.explore.outputs.explore == 'target')"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function temporary(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qare-pipeline-explore-'))
  dirs.push(dir)
  return dir
}
function run(dir: string, source: string, env: Record<string, string>): { status: number | null; output: string; stderr: string } {
  const output = join(dir, 'output')
  writeFileSync(output, '')
  const result = spawnSync('bash', ['-c', source], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(dir, 'summary'), ...env }, encoding: 'utf8' })
  return { status: result.status, output: readFileSync(output, 'utf8'), stderr: result.stderr }
}

test('only a profile that says explore: base or explore: target turns the exploration steps on (#377, #464)', () => {
  const read = step('Read whether the profile explores')
  for (const [config, expected] of [
    ['explore: base\n', 'explore=base'],
    ['explore: base # the base app\n', 'explore=base'],
    ['explore: target\n', 'explore=target'],
    ['explore: target # the running target\n', 'explore=target'],
    ['flavour: web\n', 'explore=off'],
    ['explore: off\n', 'explore=off'],
    ['explore: head\n', 'explore=off'],
    [undefined, 'explore=off'],
  ] as const) {
    const dir = temporary()
    if (config !== undefined) {
      mkdirSync(join(dir, '.qa'))
      writeFileSync(join(dir, '.qa', 'config.yml'), `app: {}\n${config}`)
    }
    const result = run(dir, read.run!, { PROFILE: '.qa' })
    expect(result.status, String(config)).toBe(0)
    expect(result.output.trim(), String(config)).toBe(expected)
  }
  for (const name of SHARED_STEPS) expect(step(name).if, name).toContain(BOTH)
  for (const name of BASE_STEPS) expect(step(name).if, name).toBe("steps.explore.outputs.explore == 'base'")
  for (const name of TARGET_STEPS) expect(step(name).if, name).toBe("steps.explore.outputs.explore == 'target'")
})

test('the exploration steps hold no model key, no GitHub token and no secret, and run before the key is written (#377)', () => {
  const planIndex = steps.findIndex((candidate) => candidate.name === 'Plan the QA run')
  for (const name of ['Read whether the profile explores', ...EXPLORE_STEPS]) {
    const text = JSON.stringify(step(name))
    expect(text, name).not.toMatch(/secrets\.|GITHUB_TOKEN|GH_TOKEN|MODEL_KEY|model-key|--env-file|github\.token/)
  }
  for (const name of ["Find the runner's docker for exploration", 'Boot the base app for the planner', 'Name the target for the planner', 'Serve the app to the planner'])
    expect(steps.findIndex((candidate) => candidate.name === name), name).toBeLessThan(planIndex)
  // The key is written in the plan step alone, as before.
  const keyed = steps.filter((candidate) => (candidate.run ?? '').includes('key_file') || JSON.stringify(candidate.env ?? {}).includes('secrets.'))
  expect(keyed.map((candidate) => candidate.name)).toEqual(['Plan the QA run'])
})

test('the serve step is handed no docker access, and the boot step is the only exploration step that is (#377)', () => {
  const serve = step('Serve the app to the planner').run!
  expect(serve).not.toContain('docker-access')
  expect(serve).not.toContain('docker.sock')
  expect(serve).not.toContain('DOCKER_HOST')
  // Nothing of the workspace is mounted beside the browser but the ready file's
  // directory and, for a booted base app, its profile, read-only (#488).
  expect(serve.match(/-v "[^"]*"/g)).toEqual(['-v "$profile_dir:$profile_dir:ro"', '-v "$dir:$dir"'])
  expect(step('Boot the base app for the planner').run).toContain('qare-explore-docker-access')
  // Finding docker writes the access list, booting and reaping the base app use it; nothing else touches it.
  for (const name of EXPLORE_STEPS.filter((candidate) => ![...BASE_STEPS, 'Tear down the explored app'].includes(candidate)))
    expect(step(name).run ?? '', name).not.toMatch(/qare-explore-docker-access|docker\.sock|DOCKER_HOST/)
  // The prebuilt base image is never what exploration boots.
  for (const name of EXPLORE_STEPS) expect(step(name).run ?? '', name).not.toMatch(/base-image|build-cache/)
})

function planStepEnv(dir: string, endpoint: string): Record<string, string> {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'docker'), `#!/bin/bash\nprintf '%s\\0' "$@" > "$QARE_ARGS_FILE"\n`, { mode: 0o755 })
  writeFileSync(join(dir, 'change.diff'), '')
  writeFileSync(join(dir, 'change-planner.diff'), '')
  return {
    PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: dir, IMAGE_REF: 'fixture-image',
    MODEL_KEY: 'test-only', MODEL_KEY_ENV: 'MODEL_TEST_KEY', NARE_PROVIDER: '', NARE_MODEL: '',
    NARE_STREAM: '', NARE_BASE_URL: '', NARE_CONTEXT_WINDOW: '', QARE_MAX_OUTPUT_TOKENS: '',
    QARE_PLAN_BATCH_SIZE: '', QARE_PLAN_CONCURRENCY: '', PROFILE: '.qa', EXPLORE_ENDPOINT: endpoint,
    QARE_ARGS_FILE: join(dir, 'docker-args'),
  }
}

test('with exploration off the plan step runs the container it ran before; on, it adds the endpoint and the loopback and nothing else (#377)', () => {
  const plan = step('Plan the QA run')
  expect(plan.env?.EXPLORE_ENDPOINT).toBe('${{ steps.serve.outputs.endpoint }}')
  const off = temporary()
  expect(run(off, plan.run!, planStepEnv(off, '')).status).toBe(0)
  const offArgs = readFileSync(join(off, 'docker-args'), 'utf8').split('\0').filter(Boolean)
  expect(offArgs).not.toContain('--explore')
  expect(offArgs).not.toContain('--network')
  expect(offArgs.slice(offArgs.indexOf('fixture-image'))).toEqual([
    'fixture-image', 'qare', 'plan', '--criteria', 'criteria.json', '--diff', 'change-planner.diff', '--out', 'plan.json',
    '--nare', '/usr/local/bin/nare', '--profile', '.qa',
  ])

  const on = temporary()
  const endpoint = ['http:', '//127.0.0.1:47001'].join('')
  expect(run(on, plan.run!, planStepEnv(on, endpoint)).status).toBe(0)
  const onArgs = readFileSync(join(on, 'docker-args'), 'utf8').split('\0').filter(Boolean)
  expect(onArgs.slice(onArgs.indexOf('fixture-image'))).toEqual([...offArgs.slice(offArgs.indexOf('fixture-image')), '--explore', endpoint])
  // The key file is minted fresh each run; past it, the only difference is the loopback.
  const keyless = (args: string[], dir: string): string[] =>
    args.map((arg, at) => (args[at - 1] === '--env-file' ? '<key file>' : arg.replaceAll(dir, '<workspace>')))
  const before = keyless(onArgs.slice(0, onArgs.indexOf('fixture-image')), on)
  const network = before.indexOf('--network')
  expect(before.slice(network, network + 2)).toEqual(['--network', 'host'])
  expect([...before.slice(0, network), ...before.slice(network + 2)]).toEqual(keyless(offArgs.slice(0, offArgs.indexOf('fixture-image')), off))
})

test('a target is named for the planner with no docker access and no network, and boots nothing (#464)', () => {
  const name = step('Name the target for the planner').run!
  expect(name).toContain('qare explore boot --profile "$PROFILE" --out .qare-explore')
  expect(name).toContain('--network none')
  expect(name).not.toMatch(/docker-access|docker\.sock|DOCKER_HOST|--repo/)
})

// The endpoint the stand-in serve container reports, assembled at runtime as the other tests do.
const SERVED = ['http:', '//127.0.0.1:47001'].join('')

function serveWith(app: Record<string, unknown>): string[] {
  const { args } = served(app)
  return args.slice(args.indexOf('fixture-image'))
}

/** The serve step run against a stand-in docker: every argument it ran, and what it put in the summary. */
function served(app: Record<string, unknown>, ready: Record<string, unknown> = { endpoint: SERVED }, env: Record<string, string> = {}): { args: string[]; summary: string; dir: string } {
  const dir = temporary()
  mkdirSync(join(dir, '.qare-explore'))
  mkdirSync(join(dir, '.qa'))
  writeFileSync(join(dir, '.qare-explore', 'app.json'), JSON.stringify(app))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  // docker run records its arguments and writes the ready file the serve side would.
  writeFileSync(
    join(bin, 'docker'),
    [
      '#!/bin/bash',
      `if [ "$1" = run ]; then printf '%s\\0' "$@" > "$QARE_ARGS_FILE"; printf '%s\\n' '${JSON.stringify(ready)}' > "$PWD/.qare-explore/serve.json"; exit 0; fi`,
      'echo true',
    ].join('\n'),
    { mode: 0o755 },
  )
  const result = run(dir, step('Serve the app to the planner').run!, { PATH: `${bin}:${process.env.PATH ?? ''}`, IMAGE_REF: 'fixture-image', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1', QARE_ARGS_FILE: join(dir, 'docker-args'), ...env })
  expect(result.status, result.stderr).toBe(0)
  expect(result.output).toContain(`endpoint=${SERVED}`)
  const args = readFileSync(join(dir, 'docker-args'), 'utf8').split('\0').filter(Boolean)
  return { args, summary: readFileSync(join(dir, 'summary'), { encoding: 'utf8', flag: 'a+' }), dir }
}

test('a booted base app is served with its profile mounted read-only, so the serve side can sign in with app.login, and the summary says how it explores (#488)', () => {
  const base = ['http:', '//localhost:41377'].join('')
  const signedIn = served({ origin: base, project: 'qare-explore', contained: true }, { endpoint: SERVED, signedIn: 'owner' }, { PROFILE: '.qa' })
  const profileDir = join(realpathSync(signedIn.dir), '.qa')
  expect(signedIn.args.slice(signedIn.args.indexOf('fixture-image'))).toEqual([
    'fixture-image', 'qare', 'explore', 'serve', '--app', base, '--port', '0', '--ready', expect.stringContaining('serve.json'), '--profile', profileDir,
  ])
  expect(signedIn.args).toContain(`${profileDir}:${profileDir}:ro`)
  expect(signedIn.summary).toContain('the planner explores the base app signed in as the login role owner')
  const signedOut = served({ origin: base, project: 'qare-explore', contained: true }, { endpoint: SERVED, notSignedIn: 'the login fixture fixtures/users.yml gives the role owner no password to sign in with' }, { PROFILE: '.qa' })
  expect(signedOut.summary).toContain('the planner explores the base app signed out: the login fixture fixtures/users.yml gives the role owner no password')
  // A target is never handed a profile: it has no app.login, and nothing of the workspace goes beside its browser.
  const target = served({ origin: base, url: `${base}/`, hosts: ['localhost'] }, { endpoint: SERVED }, { PROFILE: '.qa' })
  expect(target.args).not.toContain('--profile')
})

test("the serve step opens a target where its URL points and holds its snapshots to the target's hosts; a base app is served as before (#377, #464)", () => {
  const target = ['https:', '//en.wikipedia.org/'].join('')
  expect(serveWith({ origin: ['https:', '//en.wikipedia.org'].join(''), url: target, hosts: ['en.wikipedia.org', '*.wikimedia.org'] })).toEqual([
    'fixture-image', 'qare', 'explore', 'serve', '--app', target, '--port', '0', '--ready', expect.stringContaining('serve.json'), '--hosts', 'en.wikipedia.org,*.wikimedia.org',
  ])
  const base = ['http:', '//localhost:41377'].join('')
  expect(serveWith({ origin: base, project: 'qare-explore' })).toEqual(['fixture-image', 'qare', 'explore', 'serve', '--app', base, '--port', '0', '--ready', expect.stringContaining('serve.json')])
})

// #485: the explore boot runs the base stack contained, as execute runs a
// run's: the step hands qare the image it runs in, which is what the
// stack's resolver and relay run from. A stack that cannot be contained is
// not booted beside the model key, and the plan goes on without exploring.
function bootWith(code: number, wrote: { app?: object; skipped?: object }): { status: number | null; output: string; summary: string; args: string[]; stderr: string } {
  const dir = temporary()
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(dir, 'qare-explore-docker-access'), '--network\nhost\n')
  const files = [
    wrote.app === undefined ? '' : `printf '%s' '${JSON.stringify(wrote.app)}' > "$PWD/.qare-explore/app.json"`,
    wrote.skipped === undefined ? '' : `printf '%s' '${JSON.stringify(wrote.skipped)}' > "$PWD/.qare-explore/skipped.json"`,
  ]
  writeFileSync(join(bin, 'docker'), ['#!/bin/bash', `printf '%s\\0' "$@" > "$QARE_ARGS_FILE"`, ...files, `exit ${code}`].join('\n'), { mode: 0o755 })
  const result = run(dir, step('Boot the base app for the planner').run!, {
    PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: dir, IMAGE_REF: 'ghcr.io/vividynamics/qare-web@sha256:abc', IMAGE_TAG_REF: 'ghcr.io/vividynamics/qare-web:2026.12.9',
    PROFILE: '.qa', QARE_ARGS_FILE: join(dir, 'docker-args'),
  })
  const summary = join(dir, 'summary')
  return {
    ...result,
    summary: readFileSync(summary, { encoding: 'utf8', flag: 'a+' }),
    args: readFileSync(join(dir, 'docker-args'), 'utf8').split('\0').filter(Boolean),
  }
}

test('the explore boot hands qare the image it runs in, so the stack is contained as execute contains it (#485)', () => {
  const boot = step('Boot the base app for the planner')
  expect(boot.id).toBe('boot')
  expect(boot.env).toMatchObject({ IMAGE_REF: '${{ steps.explore-image.outputs.digest }}', IMAGE_TAG_REF: '${{ steps.explore-image.outputs.ref }}' })
  // The same three execute's run step names: the ref the resolver and relay run from, and its digest and tag together.
  expect(boot.run).toContain('-e QARE_IMAGE_REF="$IMAGE_REF"')
  expect(boot.run).toContain('-e QARE_IMAGE_DIGEST="$IMAGE_REF"')
  expect(boot.run).toContain('-e QARE_IMAGE_TAG="$IMAGE_TAG_REF"')
  const { status, args, output, summary } = bootWith(0, { app: { origin: ['http:', '//localhost:41377'].join(''), project: 'qare-x', contained: true } })
  expect(status).toBe(0)
  const env = args.flatMap((arg, at) => (args[at - 1] === '-e' ? [arg] : []))
  expect(env).toEqual(expect.arrayContaining(['QARE_IMAGE_REF=ghcr.io/vividynamics/qare-web@sha256:abc', 'QARE_IMAGE_DIGEST=ghcr.io/vividynamics/qare-web@sha256:abc', 'QARE_IMAGE_TAG=ghcr.io/vividynamics/qare-web:2026.12.9']))
  expect(args.slice(args.indexOf('ghcr.io/vividynamics/qare-web@sha256:abc'))).toEqual(['ghcr.io/vividynamics/qare-web@sha256:abc', 'qare', 'explore', 'boot', '--profile', '.qa', '--repo', expect.any(String), '--out', '.qare-explore'])
  expect(output.trim()).toBe('explored=contained')
  expect(summary).toContain('the base app explored is contained')
})

test('a base app that could not be contained is not explored: the summary says why, serving is skipped, and the plan goes on (#485)', () => {
  const reason = 'the service web runs with network_mode host, which no network of the stack can contain'
  const skipped = bootWith(3, { skipped: { reason } })
  expect(skipped.status).toBe(0)
  expect(skipped.output.trim()).toBe('explored=skipped')
  expect(skipped.summary).toContain('the base app was not explored: it could not be contained')
  expect(skipped.summary).toContain(reason)
  expect(step('Serve the app to the planner').if).toContain("steps.boot.outputs.explored != 'skipped'")
  // The plan step explores only when serving named an endpoint, so a skipped serve plans as exploration off does.
  expect(step('Plan the QA run').env?.EXPLORE_ENDPOINT).toBe('${{ steps.serve.outputs.endpoint }}')
  // The teardown still reaps whatever the boot built or started.
  expect(step('Tear down the explored app').if).not.toContain('steps.boot')
})

test('a boot that fails, or says it is up without saying it is contained, still stops the plan job by name (#485)', () => {
  for (const [code, wrote] of [
    [1, {}],
    // A 3 with no reason written is not a refusal anyone can read: it stops.
    [3, {}],
    [0, { app: { origin: ['http:', '//localhost:41377'].join(''), project: 'qare-x' } }],
  ] as const) {
    const failed = bootWith(code, wrote)
    expect(failed.status, JSON.stringify([code, wrote])).toBe(1)
    expect(failed.output).not.toContain('explored=')
    expect(failed.summary).toContain('the base app did not come up for exploration')
  }
})
