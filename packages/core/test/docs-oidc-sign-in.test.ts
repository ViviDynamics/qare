import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { BROWSER_FLOW_DRIVER, parsePlan, validateProfileConfig } from '../src/index.js'

// #424: an app that signs in only through OIDC could be checked only signed
// out. docs/pipeline.md describes how it gets a signed-in session in a run,
// and the example it gives is held to the loaders here, so it cannot drift.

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
  const profile = validateProfileConfig(parseYaml(block('yaml', '# .qa/config.yml')))
  expect(profile.app).toBeDefined()
  expect(profile.app?.login).toBeUndefined()
  expect(block('markdown', '/__qa/sign-in')).toContain('/__qa/sign-in')
})

test('the example compose file turns the route on only in the QA stack (#424)', () => {
  const compose = parseYaml(block('yaml', '# compose.qa.yaml')) as { services: Record<string, { environment?: Record<string, string> }> }
  expect(Object.values(compose.services).some((service) => service.environment?.QA_SIGN_IN === '1')).toBe(true)
})

test('the example flow loads against the browser driver and asserts where the sign-in lands (#424)', () => {
  const check = JSON.parse(block('json', '/__qa/sign-in')) as Record<string, unknown>
  const plan = parsePlan({ schemaVersion: '1', criteria: [{ id: 'c1', text: 'the owner sees their portfolio', checks: [check] }] }, [], BROWSER_FLOW_DRIVER)
  const actions = (plan.criteria[0] as { checks: Array<{ actions: Array<{ action: string }> }> }).checks[0]?.actions ?? []
  expect(actions[0]).toMatchObject({ action: 'open' })
  expect(actions.some((action) => action.action === 'assertUrl')).toBe(true)
})

test('the section points at the follow-up for a real identity provider (#424)', () => {
  expect(section()).toContain('#454')
})
