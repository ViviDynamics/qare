import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { BROWSER_FLOW_DRIVER, parsePlan } from '../src/index.js'

// #488: docs/pipeline.md says how exploration reaches pages behind a
// password sign-in, and the fixture and flow it shows are held to the
// loaders here, so they cannot drift from what qare reads.

const DOC = readFileSync(new URL('../../../docs/pipeline.md', import.meta.url), 'utf8')
const SPEC = readFileSync(new URL('../../../docs/SPEC.md', import.meta.url), 'utf8')
const HEADING = '#### Behind a password sign-in'

function section(): string {
  const start = DOC.indexOf(HEADING)
  if (start === -1) throw new Error(`docs/pipeline.md has no section "${HEADING}"`)
  const lines = DOC.slice(start + HEADING.length).split('\n')
  let fenced = false
  const kept: string[] = []
  for (const line of lines) {
    if (line.startsWith('```')) fenced = !fenced
    else if (!fenced && /^#{2,4} /.test(line)) break
    kept.push(line)
  }
  return kept.join('\n')
}

function block(language: string): string {
  const found = new RegExp('```' + language + '\\n([\\s\\S]*?)```').exec(section())?.[1]
  if (found === undefined) throw new Error(`the section has no ${language} block`)
  return found
}

test('the section sits under planning against the running base app and says how the planner reaches signed-in pages (#488)', () => {
  expect(DOC.indexOf(HEADING)).toBeGreaterThan(DOC.indexOf('### Planning against the running base app'))
  expect(DOC.indexOf(HEADING)).toBeLessThan(DOC.indexOf('### Planning against a running target'))
  const text = section()
  for (const said of ['app.login', 'signs it in through', '"signedOut": true', 'password` action', 'never reaches the model', 'explores signed out']) expect(text).toContain(said)
})

test('the example fixture gives the role an email and a password, and the example flow loads with a password action and no password (#488)', () => {
  const fixture = parseYaml(block('yaml')) as Record<string, { email?: string; password?: string }>
  const password = fixture.owner?.password
  expect(fixture.owner?.email).toBeDefined()
  expect(password).toBeDefined()
  const check = JSON.parse(block('json')) as Record<string, unknown>
  expect(JSON.stringify(check)).not.toContain(password as string)
  const plan = parsePlan({ schemaVersion: '1', criteria: [{ id: 'c1', text: 'the owner exports their tasks', checks: [check] }] }, [], BROWSER_FLOW_DRIVER)
  const actions = (plan.criteria[0] as { checks: Array<{ actions: Array<{ action: string; element?: { page?: string } }> }> }).checks[0]?.actions ?? []
  expect(actions.map((action) => action.action)).toContain('password')
  // Every element carries the page it was read from, as an explored plan must.
  expect(actions.filter((action) => action.element !== undefined).every((action) => action.element?.page !== undefined)).toBe(true)
})

test('the SPEC names the password action and the signed-in exploration (#488)', () => {
  expect(SPEC).toContain('{"action":"password","element":{...}}')
  expect(SPEC).toContain('"signedOut": true')
})
