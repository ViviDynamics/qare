import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import './source.mjs'

// Executable checks of exploration in the pipeline (#377, and of a running
// target, #464), run against the
// checkout without a build: the plan job's own step scripts with docker
// stubbed, and the checkout's core source through source.mjs, with a page
// standing in for the browser so no daemon, network, model or credential is
// needed. Each check prints what it observed. Scratch is restricted to
// .qa/checks/scratch.

const core = (file) => import(`../../packages/core/src/${file}`)
// The run module first: it loads the core's modules in the order they expect.
await core('run.ts')
const { planRun, FakeAgentRunner, startExplorationServer, startExplorationBridge } = await core('index.ts')
const root = fileURLToPath(new URL('../../', import.meta.url))
const scratch = fileURLToPath(new URL('./scratch/', import.meta.url))
mkdirSync(scratch, { recursive: true })
const { parse } = await import('yaml')
const workflow = parse(readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8'))
const planSteps = workflow.jobs.plan.steps
const stepOf = (name) => {
  const found = planSteps.find((step) => step.name === name)
  assert.ok(found, `plan has no step ${name}`)
  return found
}
// The stubs are bash functions handed down in the environment, not files:
// the scratch directory a contained check gets may not be executable.
const stubs = {}
const tool = (name, body) => {
  stubs[`BASH_FUNC_${name}%%`] = `() { ${body}\n}`
}
const runScript = (script, dir, env) =>
  spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'), ...stubs, ...env } })

const APP = ['http:', '//127.0.0.1:41377'].join('')
const SAVE_AT = 'document/main/button "Save"'
const tree = {
  role: 'document',
  states: {},
  path: 'document',
  children: [{ role: 'main', states: {}, path: 'document/main', children: [{ role: 'button', name: 'Save', states: {}, path: SAVE_AT, children: [] }] }],
}
function fakeApp() {
  let at = `${APP}/`
  return {
    observe: async () => ({ url: at, title: 'Settings' }),
    snapshot: async () => tree,
    navigate: async (target) => void (at = target),
    capture: async () => Buffer.from('png'),
  }
}
const completed = (output) => ({ status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, output: JSON.stringify(output) })
const CRITERIA = [{ id: 'c1', text: 'saving the settings shows a confirmation' }]
const flowPlan = (element) => ({
  schemaVersion: '1',
  criteria: [{ id: 'c1', text: CRITERIA[0].text, checks: [{ kind: 'flow', name: 'save', actions: [{ action: 'open', url: '/settings' }, { action: 'click', element }, { action: 'assertText', text: 'Saved' }] }] }],
})
function rpc(endpoint, method, params) {
  return new Promise((resolve, reject) => {
    const target = new URL(endpoint)
    const outgoing = request({ hostname: target.hostname, port: target.port, path: target.pathname, method: 'POST', headers: { 'content-type': 'application/json' } }, (incoming) => {
      let raw = ''
      incoming.on('data', (chunk) => (raw += String(chunk)))
      incoming.on('end', () => resolve(JSON.parse(raw)))
    })
    outgoing.on('error', reject)
    outgoing.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
  })
}

/**
 * Load the checkout's CLI source too, not only core's, as host-mcp.mjs does:
 * @qare/core and @qare/action map to their source, and each package's .ts
 * runs as source.mjs runs core's, so qare explore is the checkout's, with no
 * build.
 */
function cliSource() {
  const packages = new URL('../../packages/', import.meta.url).href
  const entry = { '@qare/core': 'core', '@qare/action': 'action' }
  registerHooks({
    resolve(specifier, context, next) {
      if (entry[specifier] !== undefined) return next(`${packages}${entry[specifier]}/src/index.ts`, context)
      if (specifier.endsWith('.js') && context.parentURL?.startsWith(packages) && specifier.startsWith('.')) {
        const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL)
        if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context)
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (!url.startsWith(packages) || !url.endsWith('.ts')) return next(url, context)
      return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform', sourceUrl: url }) }
    },
  })
}

/**
 * check=target (#464): qare's own profile, set to explore its running target.
 * The checkout's profile loader reads a copy of .qa with explore: target
 * added; qare explore boot names the
 * target with nothing booted; qare explore serve drives a stand-in Wikipedia
 * page held to the declared hosts, behind the plan step's own bridge; planRun
 * plans a search flow read from the snapshot beside a sign-in flow from
 * examples/oidc-app that Wikipedia never showed, and the sign-in criterion
 * ends unplannable; runJob turns that alone into a blocked verdict, which the
 * execute step's own rule and the check run keep green.
 */
async function target() {
  const { loadProfile, validateProfileConfig, jobFromPlan, runJob, renderCheckRun } = await core('index.ts')
  // 1. The profile: qare's own, copied to scratch with explore: target added.
  const profileDir = join(dir, 'profile', '.qa')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'QA.md'), readFileSync(join(root, '.qa', 'QA.md')))
  writeFileSync(join(profileDir, 'config.yml'), `${readFileSync(join(root, '.qa', 'config.yml'), 'utf8').replace(/^explore:.*\n/m, '')}\nexplore: target\n`)
  const own = await loadProfile(profileDir)
  assert.equal(own.explore, 'target')
  assert.equal(own.flavour, 'web')
  console.log(`qare's own .qa profile with explore: target added (the checkout's loadProfile): target ${own.target.url}, hosts ${own.target.hosts.join(', ')}, flavour ${own.flavour}, explore ${own.explore}`)
  const targetSection = { url: own.target.url, health: own.target.health, hosts: own.target.hosts }
  const said = (config) => {
    try {
      return `explore ${JSON.stringify(validateProfileConfig(config).explore ?? null)}`
    } catch (error) {
      return `refused (${error.message})`
    }
  }
  const off = said({ target: targetSection, flavour: 'web', explore: 'off' })
  const absent = said({ target: targetSection, flavour: 'web' })
  assert.equal(off, 'explore null')
  assert.equal(absent, 'explore null')
  console.log(`a target profile that says explore: off: ${off}; that leaves it out: ${absent} (the plan job explores nothing, as before)`)
  for (const [label, config] of [
    ['explore: base on a target profile', { target: targetSection, flavour: 'web', explore: 'base' }],
    ['explore: target without flavour: web', { target: targetSection, explore: 'target' }],
    ['explore: target on a booted profile', { app: { boot: { compose: 'compose.yml', service: 'web' }, health: { http: 'http://localhost:3000/up', timeout: '1s' }, seed: { command: 'true' } }, stubs: [], visual: { widths: [1280], themes: ['light'] }, suites: [], flavour: 'web', explore: 'target' }],
  ]) {
    const answer = said(config)
    assert.match(answer, /^refused/)
    console.log(`${label}: ${answer}`)
  }

  // 2. qare explore boot on qare's own profile: nothing booted.
  cliSource()
  const { exploreCommand } = await import(pathToFileURL(join(root, 'packages/cli/src/explore.ts')).href)
  const out = join(dir, 'explore-out')
  const composeCalls = []
  const lines = []
  const writer = { write: (chunk) => lines.push(chunk) }
  const booted = await exploreCommand(['boot', '--profile', profileDir, '--out', out], writer, writer, {
    boot: { runCompose: async (args) => (composeCalls.push(args), { code: 0, stdout: '', stderr: '' }), probe: async () => ({ ok: true }), pollIntervalMs: 1 },
  })
  assert.equal(booted, 0, lines.join(''))
  const app = JSON.parse(readFileSync(join(out, 'app.json'), 'utf8'))
  assert.deepEqual(composeCalls, [])
  assert.equal(existsSync(join(out, 'isolation.json')), false)
  console.log(`qare explore boot --profile <that profile> (the checkout's packages/cli/src/explore.ts) exited ${booted}: ${lines.join('').trim()}`)
  console.log(`app.json: ${JSON.stringify(app)}; compose calls: ${composeCalls.length}; isolation.json written: no`)

  // 3. qare explore serve on that app.json, with a stand-in Wikipedia page.
  const banner = (role, name) => ({ role, name, states: {}, path: `document/banner/${role} "${name}"`, children: [] })
  const mainPage = { role: 'document', states: {}, path: 'document', children: [{ role: 'banner', states: {}, path: 'document/banner', children: [banner('searchbox', 'Search Wikipedia'), banner('button', 'Search'), banner('link', 'Log in')] }] }
  let at = ''
  const opened = []
  const page = {
    open: async (url) => {
      opened.push(url)
      // A page of the target that redirects off its declared hosts.
      at = url.endsWith('/wiki/Special:Track') ? 'https://tracker.example/landing' : url
    },
    click: async () => {}, type: async () => {}, choose: async () => {}, waitFor: async () => {}, assertText: async () => {}, assertElement: async () => {}, screenshot: async () => {},
    observe: async () => ({ url: at, title: 'Wikipedia' }),
    snapshot: async () => mainPage,
  }
  let stop = () => {}
  const stopped = new Promise((resolve) => (stop = resolve))
  const ready = join(dir, 'serve.json')
  const serving = exploreCommand(['serve', '--app', app.url, '--hosts', app.hosts.join(','), '--port', '0', '--ready', ready], writer, writer, { session: async () => ({ page, dispose: async () => {} }), stopped })
  for (let tries = 0; !existsSync(ready) && tries < 500; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  const { endpoint } = JSON.parse(readFileSync(ready, 'utf8'))
  const { startExplorationBridge: bridgeOf, FakeAgentRunner: Fake, planRun: plan } = await core('index.ts')
  const bridge = await bridgeOf(endpoint)
  try {
    const tool = async (name, args = {}) => (await rpc(bridge.url, 'tools/call', { name, arguments: args })).result
    await tool('navigate', { url: '/wiki/Main_Page' })
    const shown = await tool('snapshot')
    assert.equal(shown.isError ?? false, false)
    const offOrigin = await tool('navigate', { url: 'https://upload.wikimedia.org/' })
    assert.equal(offOrigin.isError, true)
    await tool('navigate', { url: '/wiki/Special:Track' })
    const offHosts = await tool('snapshot')
    assert.equal(offHosts.isError, true)
    assert.match(offHosts.content[0].text, /tracker\.example, a host the target does not declare/)
    console.log(`serve opened the target at ${opened[0]}; navigate to another host refused: ${offOrigin.content[0].text.split('\n')[1]}`)
    console.log(`a page the target redirected to tracker.example is not snapshotted: ${offHosts.content[0].text.split('\n')[1]}`)
    console.log(`pages the plan step recorded: ${JSON.stringify(bridge.explored().map((entry) => ({ page: entry.page, paths: entry.paths })))}`)
    assert.deepEqual(bridge.explored().map((entry) => entry.page), ['/wiki/Main_Page'])

    // 4. The planner, held to what the target showed.
    const criteria = [
      { id: 'search', text: 'searching Wikipedia for Ada Lovelace opens her article' },
      { id: 'sign-in', text: 'signing in through the identity provider in examples/oidc-app shows the signed-in page' },
    ]
    const answer = JSON.stringify({
      schemaVersion: '1',
      criteria: [
        { id: 'search', text: criteria[0].text, checks: [{ kind: 'flow', name: 'search', actions: [
          { action: 'open', url: '/wiki/Main_Page' },
          { action: 'type', element: { role: 'searchbox', name: 'Search Wikipedia', at: 'document/banner/searchbox "Search Wikipedia"', page: '/wiki/Main_Page' }, value: 'Ada Lovelace' },
          { action: 'click', element: { role: 'button', name: 'Search', at: 'document/banner/button "Search"', page: '/wiki/Main_Page' } },
          { action: 'assertText', text: 'Augusta Ada King' },
        ] }] },
        { id: 'sign-in', text: criteria[1].text, checks: [{ kind: 'flow', name: 'sign in', actions: [
          { action: 'open', url: '/' },
          { action: 'click', element: { role: 'link', name: 'Sign in', at: 'document/banner/link "Sign in"', page: '/wiki/Main_Page' } },
          { action: 'assertText', text: 'Signed in' },
        ] }] },
      ],
    })
    const completedTwice = [completed(JSON.parse(answer)), completed(JSON.parse(answer))]
    const runner = new Fake(completedTwice)
    const planned = await plan(runner, {
      criteria,
      diff: 'diff --git a/examples/oidc-app/compose.yaml b/examples/oidc-app/compose.yaml',
      target: new URL(own.target.url).origin,
      batchSize: 2,
      exploration: { endpoint: bridge.url, tools: bridge.tools, explored: () => bridge.explored() },
    })
    assert.equal(runner.requests.length, 2)
    const correction = runner.requests[1].prompt.split('\n').find((line) => line.includes('criterion "sign-in"'))
    assert.ok(correction, 'the second turn was not corrected about sign-in')
    console.log(`the planner was corrected once: ${correction.trim()}`)
    assert.equal(planned.criteria[0].id, 'search')
    assert.equal(planned.criteria[0].checks[0].kind, 'flow')
    assert.equal(planned.criteria[1].id, 'sign-in')
    assert.equal(planned.criteria[1].checks, undefined)
    assert.match(planned.criteria[1].unplannable, /"link" "Sign in"/)
    console.log(`search, read from the snapshot: planned, ${planned.criteria[0].checks[0].actions.length} flow actions kept`)
    console.log(`sign-in, named again after the correction: unplannable: ${planned.criteria[1].unplannable}`)

    // 5. A blocked verdict made only of such a criterion stays green.
    const only = { schemaVersion: '1', criteria: [planned.criteria[1]] }
    const { job } = jobFromPlan(only, { id: 'explore-target', repoPath: dir, baseRef: 'main', headRef: 'HEAD', post: 'none', evidenceDir: join(dir, 'evidence'), profile: { inline: { target: targetSection, flavour: 'web' } } })
    const { result } = await runJob(job, { probe: async () => ({ ok: true }), pollIntervalMs: 1 })
    const unverified = result.criteria.filter((criterion) => criterion.outcome === 'unverified')
    assert.equal(result.verdict, 'blocked')
    assert.equal(unverified.length, 1)
    console.log(`runJob on the sign-in criterion alone: verdict ${result.verdict}; ${unverified[0].id} ${unverified[0].outcome}: ${unverified[0].reason.slice(0, 80)}...`)
    const rule = workflow.jobs.execute.steps.map((step) => step.run ?? '').find((run) => run.includes('startswith("the planner could not plan it")'))
    assert.ok(rule, 'execute has no step that keeps a planner-unplannable blocked verdict green')
    const prefixes = [...rule.matchAll(/startswith\("([^"]+)"\)/g)].map((match) => match[1])
    assert.ok(unverified.every((criterion) => prefixes.some((prefix) => criterion.reason.startsWith(prefix))))
    console.log(`execute's rule (pipeline.yml) keeps a blocked run green when every unverified reason starts with one of: ${prefixes.map((prefix) => JSON.stringify(prefix)).join(', ')}; this one does, so execute exits 0`)
    const checkRun = renderCheckRun(result)
    assert.equal(checkRun.conclusion, 'neutral')
    console.log(`the QARE check run judge posts: conclusion ${checkRun.conclusion}, ${checkRun.summary}`)
  } finally {
    await bridge.close()
    stop()
    await serving
  }
}

const check = process.argv[2]
const dir = mkdtempSync(join(scratch, `explore-${check}-`))
try {
  if (check === 'pipeline') {
    // The profile switch: only explore: base or explore: target turns the steps on.
    const read = stepOf('Read whether the profile explores')
    for (const config of ['explore: base', 'explore: target', 'flavour: web', 'explore: off']) {
      mkdirSync(join(dir, '.qa'), { recursive: true })
      writeFileSync(join(dir, '.qa', 'config.yml'), `app: {}\n${config}\n`)
      writeFileSync(join(dir, 'output'), '')
      assert.equal(runScript(read.run, dir, { PROFILE: '.qa' }).status, 0)
      console.log(`profile "${config}": ${readFileSync(join(dir, 'output'), 'utf8').trim()}`)
    }
    const names = ['Pull the web image for exploration', "Find the runner's docker for exploration", 'Boot the base app for the planner', 'Name the target for the planner', 'Serve the app to the planner', 'Tear down the explored app', 'Upload the exploration logs']
    const planIndex = planSteps.findIndex((step) => step.name === 'Plan the QA run')
    for (const name of names) {
      const step = stepOf(name)
      const text = JSON.stringify(step)
      assert.match(step.if, /steps\.explore\.outputs\.explore == '(base|target)'/)
      assert.doesNotMatch(text, /secrets\.|GITHUB_TOKEN|GH_TOKEN|MODEL_KEY|model-key|--env-file/)
      const at = planSteps.indexOf(step)
      console.log(`plan step "${name}": runs when ${step.if}; env ${JSON.stringify(Object.keys(step.env ?? {}))}; ${at < planIndex ? 'before' : 'after'} the plan step; names no secret, token or key file`)
    }
    const boot = stepOf('Boot the base app for the planner').run
    const named = stepOf('Name the target for the planner').run
    const serve = stepOf('Serve the app to the planner').run
    assert.match(boot, /qare explore boot --profile "\$PROFILE" --repo "\$PWD"/)
    assert.doesNotMatch(serve, /docker-access|docker\.sock|DOCKER_HOST/)
    assert.doesNotMatch(named, /docker-access|docker\.sock|DOCKER_HOST/)
    console.log('boot step: qare explore boot, handed the runner docker; serve step: qare explore serve, handed no docker access, mounting only', serve.match(/-v "[^"]*"/g).join(' '))
    // A target (#464): the name step and the serve step, with docker stubbed.
    tool('docker', 'printf "%s\\0" "$@" >> "$QARE_ARGS_FILE"; if [ "$1" = run ] && [ "$2" = -d ]; then printf \'{"endpoint":"http://127.0.0.1:47001"}\\n\' > "$PWD/.qare-explore/serve.json"; fi')
    const recorded = (file) => readFileSync(file, 'utf8').split('\0').filter(Boolean).map((arg) => arg.replaceAll(dir, '<workspace>'))
    mkdirSync(join(dir, '.qare-explore'), { recursive: true })
    const nameArgs = join(dir, 'name-args')
    const ranName = runScript(named, dir, { IMAGE_REF: 'image@sha256:fixture', PROFILE: '.qa', QARE_ARGS_FILE: nameArgs })
    assert.equal(ranName.status, 0, ranName.stderr)
    const nameCall = recorded(nameArgs)
    assert.ok(nameCall.includes('none') && nameCall[nameCall.indexOf('none') - 1] === '--network')
    assert.ok(!nameCall.some((arg) => /docker\.sock|DOCKER_HOST/.test(arg)))
    console.log(`name the target step (explore: target only): docker ${nameCall.join(' ')}`)
    // The image carries no jq, so a stand-in answers the serve step's reads of app.json and serve.json, and refuses any other filter.
    tool('jq', `node -e '
const [filter, file] = process.argv.slice(-2)
const app = JSON.parse(require("fs").readFileSync(file, "utf8"))
if (filter === ".url // .origin") console.log(app.url ?? app.origin)
else if (filter === ".endpoint") console.log(app.endpoint)
else if (filter === "(.hosts // []) | join(\\",\\")") console.log((app.hosts ?? []).join(","))
else { console.error("jq stand-in: unknown filter " + filter); process.exit(3) }' -- "$@"`)
    writeFileSync(join(dir, '.qare-explore', 'app.json'), JSON.stringify({ origin: 'https://en.wikipedia.org', url: 'https://en.wikipedia.org/', hosts: ['en.wikipedia.org', '*.wikipedia.org', '*.wikimedia.org'] }))
    const serveArgs = join(dir, 'serve-args')
    const ranServe = runScript(serve, dir, { IMAGE_REF: 'image@sha256:fixture', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1', QARE_ARGS_FILE: serveArgs })
    assert.equal(ranServe.status, 0, ranServe.stderr)
    const serveCall = recorded(serveArgs)
    assert.deepEqual(serveCall.slice(serveCall.indexOf('--app')), ['--app', 'https://en.wikipedia.org/', '--port', '0', '--ready', '<workspace>/.qare-explore/serve.json', '--hosts', 'en.wikipedia.org,*.wikipedia.org,*.wikimedia.org'])
    console.log(`serve step on a target's app.json: docker ${serveCall.join(' ')}`)
    // The plan step, with docker stubbed: off, the container it ran before; on, the endpoint and the loopback.
    const plan = stepOf('Plan the QA run')
    tool('docker', 'printf "%s\\0" "$@" > "$QARE_ARGS_FILE"')
    writeFileSync(join(dir, 'change.diff'), '')
    const argsOf = (endpoint) => {
      const args = join(dir, `args-${endpoint === '' ? 'off' : 'on'}`)
      const env = { IMAGE_REF: 'image@sha256:fixture', MODEL_KEY: 'stand-in', MODEL_KEY_ENV: 'MODEL_STAND_IN', NARE_PROVIDER: '', NARE_MODEL: '', NARE_STREAM: '', NARE_BASE_URL: '', NARE_CONTEXT_WINDOW: '', QARE_MAX_OUTPUT_TOKENS: '', QARE_PLAN_BATCH_SIZE: '', QARE_PLAN_CONCURRENCY: '', PROFILE: '.qa', EXPLORE_ENDPOINT: endpoint, QARE_ARGS_FILE: args }
      const ran = runScript(plan.run, dir, env)
      assert.equal(ran.status, 0, ran.stderr)
      return readFileSync(args, 'utf8').split('\0').filter(Boolean).map((arg, at, all) => (all[at - 1] === '--env-file' ? '<key file>' : arg.replaceAll(dir, '<workspace>')))
    }
    const off = argsOf('')
    const on = argsOf(['http:', '//127.0.0.1:47001'].join(''))
    assert.ok(!off.includes('--explore') && !off.includes('--network'))
    console.log(`plan step, exploration off: docker ${off.join(' ')}`)
    console.log(`plan step, exploration on:  docker ${on.join(' ')}`)
    const network = on.indexOf('--network')
    const explore = on.indexOf('--explore')
    const added = [...on.slice(network, network + 2), ...on.slice(explore, explore + 2)]
    const rest = on.filter((_, at) => at !== network && at !== network + 1 && at !== explore && at !== explore + 1)
    assert.deepEqual(rest, off)
    assert.deepEqual(added, ['--network', 'host', '--explore', ['http:', '//127.0.0.1:47001'].join('')])
    console.log(`what exploration adds to the plan step, and all it adds: ${added.join(' ')}`)
  } else if (check === 'plan') {
    // A real exploration server beside a stand-in page, the bridge in front of it, and the planner.
    const server = await startExplorationServer(fakeApp())
    const bridge = await startExplorationBridge(server.url)
    try {
      await rpc(bridge.url, 'tools/call', { name: 'navigate', arguments: { url: '/settings' } })
      const snapped = await rpc(bridge.url, 'tools/call', { name: 'snapshot', arguments: {} })
      console.log(`the session snapshotted: ${JSON.stringify(bridge.explored())}`)
      console.log(`what it was handed: ${snapped.result.content[0].text.split('\n')[0]}`)
      const inputs = {
        criteria: CRITERIA,
        diff: 'diff --git a/settings.ts b/settings.ts',
        app: { address: ['http:', '//localhost:{{run.app_port}}'].join('') },
        exploration: { endpoint: bridge.url, tools: bridge.tools, explored: () => bridge.explored() },
      }
      const seen = { role: 'button', name: 'Save', at: SAVE_AT, page: '/settings' }
      const kept = await planRun(new FakeAgentRunner([completed(flowPlan(seen))]), inputs)
      console.log(`an element read from the explored page is kept, with its page: ${JSON.stringify(kept.criteria[0].checks[0].actions[1].element)}`)
      for (const element of [{ role: 'button', name: 'Delete', at: 'document/main/button "Delete"', page: '/settings' }, { role: 'button', name: 'Save', at: SAVE_AT, page: '/billing' }, { role: 'button', name: 'Save' }]) {
        // Corrected once, then the flow is refused and its criterion is unplannable (#464).
        const runner = new FakeAgentRunner([completed(flowPlan(element)), completed(flowPlan(element))])
        const planned = await planRun(runner, inputs)
        assert.equal(runner.requests.length, 2)
        assert.equal(planned.criteria[0].checks, undefined)
        assert.ok(planned.criteria[0].unplannable)
        console.log(`an element the session did not see (${JSON.stringify(element)}) is corrected once, then refused: unplannable: ${planned.criteria[0].unplannable}`)
      }
      // Without exploration, the same element with no page is planned as before, and no tool is handed over.
      const blind = { ...inputs }
      delete blind.exploration
      const runner = new FakeAgentRunner([completed(flowPlan({ role: 'button', name: 'Save' }))])
      const plain = await planRun(runner, blind)
      assert.equal(runner.requests.length, 1)
      assert.equal(runner.requests[0].tools, undefined)
      console.log(`without exploration: one turn, no tool channel, element ${JSON.stringify(plain.criteria[0].checks[0].actions[1].element)}`)
    } finally {
      await bridge.close()
      await server.close()
    }
  } else if (check === 'target') {
    await target()
  } else {
    throw new Error(`unknown check ${JSON.stringify(check)}: pipeline, plan or target`)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
