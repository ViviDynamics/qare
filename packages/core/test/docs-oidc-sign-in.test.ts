import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { BROWSER_FLOW_DRIVER, parsePlan, validateProfileConfig } from '../src/index.js'

// #424: an app that signs in only through OIDC could be checked only signed
// out. docs/pipeline.md describes how it gets a signed-in session in a run,
// through a provider in the stack (#454) or a QA-only route, and the
// examples it gives are held to the loaders here, so they cannot drift.

const DOC = readFileSync(new URL('../../../docs/pipeline.md', import.meta.url), 'utf8')
const HEADING = '### Signing in to an app that uses OIDC alone'

function section(): string {
  const start = DOC.indexOf(HEADING)
  if (start === -1) throw new Error(`docs/pipeline.md has no section "${HEADING}"`)
  // The section runs to the next heading outside a code block: the example QA.md holds headings of its own.
  const lines = DOC.slice(start + HEADING.length).split('\n')
  let fenced = false
  const kept: string[] = []
  for (const line of lines) {
    if (line.startsWith('```')) fenced = !fenced
    else if (!fenced && /^#{2,3} /.test(line)) break
    kept.push(line)
  }
  return kept.join('\n')
}

function block(language: string, marker: string): string {
  const pattern = new RegExp('```' + language + '\\n([\\s\\S]*?)```', 'g')
  for (const match of section().matchAll(pattern)) if (match[1]?.includes(marker)) return match[1]
  throw new Error(`the section has no ${language} block holding ${JSON.stringify(marker)}`)
}

test('the example profile loads, with no app.login, and its QA.md names the sign-in route (#424)', () => {
  const profile = validateProfileConfig(parseYaml(block('yaml', 'stubs: []')))
  expect(profile.app).toBeDefined()
  expect(profile.app?.login).toBeUndefined()
  expect(block('markdown', '/__qa/sign-in')).toContain('/__qa/sign-in')
})

test('the example compose file turns the route on only in the QA stack (#424)', () => {
  const compose = parseYaml(block('yaml', 'QA_SIGN_IN')) as { services: Record<string, { environment?: Record<string, string> }> }
  expect(Object.values(compose.services).some((service) => service.environment?.QA_SIGN_IN === '1')).toBe(true)
})

test('the example flow loads against the browser driver and asserts where the sign-in lands (#424)', () => {
  const check = JSON.parse(block('json', '/__qa/sign-in')) as Record<string, unknown>
  const plan = parsePlan({ schemaVersion: '1', criteria: [{ id: 'c1', text: 'the owner sees their portfolio', checks: [check] }] }, [], BROWSER_FLOW_DRIVER)
  const actions = (plan.criteria[0] as { checks: Array<{ actions: Array<{ action: string }> }> }).checks[0]?.actions ?? []
  expect(actions[0]).toMatchObject({ action: 'open' })
  expect(actions.some((action) => action.action === 'assertUrl')).toBe(true)
})

test('the identity provider example profile loads, with the provider a stub the browser reaches on its issuer port (#454)', () => {
  const profile = validateProfileConfig(parseYaml(block('yaml', 'browser: true')))
  expect(profile.app?.login).toBeUndefined()
  expect(profile.stubs).toEqual([{ service: 'identity', hosts: ['idp.qa.test'], ports: [9400], browser: true, provided_by: { compose_service: 'idp' } }])
})

test("the identity provider example compose file publishes none of the provider's ports, and names the stub's host and port as the issuer (#454)", () => {
  const compose = parseYaml(block('yaml', 'OIDC_ISSUER')) as { services: Record<string, { ports?: string[]; environment?: Record<string, string> }> }
  expect(compose.services.idp?.ports).toBeUndefined()
  expect(new URL(compose.services.web?.environment?.OIDC_ISSUER ?? '').host).toBe('idp.qa.test:9400')
})

test('the identity provider example flow loads against the browser driver and follows the browser to the provider and back (#454)', () => {
  const check = JSON.parse(block('json', 'QA identity provider')) as Record<string, unknown>
  const plan = parsePlan({ schemaVersion: '1', criteria: [{ id: 'c1', text: 'a visitor signs in through the provider', checks: [check] }] }, [], BROWSER_FLOW_DRIVER)
  const actions = (plan.criteria[0] as { checks: Array<{ actions: Array<{ action: string; path?: string }> }> }).checks[0]?.actions ?? []
  expect(actions.map((action) => action.action)).toEqual(['open', 'click', 'assertText', 'click', 'assertUrl', 'assertText'])
  expect(actions[4]).toMatchObject({ action: 'assertUrl', path: '/dashboard' })
  expect(section()).toContain('examples/oidc-app')
})
