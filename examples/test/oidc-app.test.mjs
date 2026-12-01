// The example that signs in through an identity provider in the stack
// (#454), held together without docker: its profile marks the provider a
// stub the browser reaches, its compose file publishes nothing of the
// provider's, its plan follows the browser to the provider and back, and CI
// runs the pipeline's execute steps against it in the web image. The boot
// itself is CI's electron-driver job, which needs a docker daemon and a
// browser this suite must not.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPlan, loadProfile } from '../../packages/core/dist/index.js'

// yaml is a dependency of the core package, not of the workspace root.
const { parse } = createRequire(new URL('../../packages/core/package.json', import.meta.url))('yaml')
const root = fileURLToPath(new URL('../../', import.meta.url))
const example = join(root, 'examples/oidc-app')

test('the oidc-app profile marks its identity provider a stub the browser reaches, on the issuer port', async () => {
  const profile = await loadProfile(join(example, '.qa'))
  assert.deepEqual(profile.app.boot, { compose: 'examples/oidc-app/compose.yaml', service: 'web' })
  assert.deepEqual(profile.stubs, [{ service: 'identity', hosts: ['idp.qa.test'], ports: [9400], browser: true, provided_by: { compose_service: 'idp' } }])
  // No login fixture and no QA-only route: the provider is the only way in.
  assert.equal(profile.app.login, undefined)
})

test('the provider publishes no port, and the app and the provider name one issuer', async () => {
  const compose = parse(await readFile(join(example, 'compose.yaml'), 'utf8'))
  assert.equal(compose.services.idp.ports, undefined)
  assert.deepEqual(compose.services.web.ports, ['127.0.0.1:${QARE_APP_PORT:-3000}:3000'])
  assert.equal(compose.services.web.environment.OIDC_ISSUER, 'http://idp.qa.test:9400')
  assert.equal(compose.services.idp.environment.OIDC_ISSUER, compose.services.web.environment.OIDC_ISSUER)
  // The app has no sign-in of its own to fall back on.
  const app = await readFile(join(example, 'app.mjs'), 'utf8')
  const routes = [...app.matchAll(/url\.pathname === '([^']+)'/g)].map((match) => match[1])
  assert.deepEqual(routes, ['/up', '/', '/login', '/callback', '/dashboard'])
  assert.doesNotMatch(app, /type="password"/)
})

test('the plan follows the browser to the provider and back, and turns a signed-out visitor away', async () => {
  const plan = loadPlan(await readFile(join(example, 'plan.json'), 'utf8'))
  const [signIn, guarded] = plan.criteria.map((criterion) => criterion.checks[0].actions)
  assert.deepEqual(signIn.map((action) => action.action), ['open', 'click', 'assertText', 'click', 'assertUrl', 'assertText'])
  assert.equal(signIn[2].text, 'QA identity provider')
  assert.deepEqual(signIn[4], { action: 'assertUrl', path: '/dashboard' })
  assert.deepEqual(guarded[1], { action: 'assertUrl', path: '/' })
})

test("CI runs the pipeline's execute steps against it in the web image", async () => {
  const workflow = parse(await readFile(join(root, '.github/workflows/ci.yml'), 'utf8'))
  const steps = workflow.jobs['electron-driver'].steps
  const build = steps.findIndex((step) => /images\/web\/Dockerfile/.test(step.run ?? ''))
  const boot = steps.findIndex((step) => /^scripts\/oidc-boot\.sh qare-web:ci$/m.test(step.run ?? ''))
  assert.ok(build >= 0 && boot > build, 'the oidc boot runs after the web image is built')
  const script = await readFile(join(root, 'scripts/oidc-boot.sh'), 'utf8')
  assert.match(script, /example=examples\/oidc-app/)
  assert.match(script, /\.verdict == "passed"/)
})
