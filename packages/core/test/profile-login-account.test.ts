import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { loadProfile, loginSecrets } from '../src/index.js'

// The password sign-in a profile names (#488): qare reads the login role's
// identifier and password from the fixture, so it can sign the exploring
// browser in itself and a flow can type the password without the plan
// carrying it.

const fixtureDir = fileURLToPath(new URL('../fixtures/qa-valid/.qa', import.meta.url))
const PASSWORD = 'fixture-only-password-7'

function profileWithFixture(fixture: string | undefined, login = 'login: { fixture: fixtures/users.yml, role: admin }'): string {
  const dir = mkdtempSync(join(tmpdir(), 'qare-login-account-'))
  cpSync(fixtureDir, dir, { recursive: true })
  const config = readFileSync(join(dir, 'config.yml'), 'utf8').replace('login: { fixture: fixtures/users.yml, role: admin }', login)
  writeFileSync(join(dir, 'config.yml'), config)
  mkdirSync(join(dir, 'fixtures'), { recursive: true })
  if (fixture !== undefined) writeFileSync(join(dir, 'fixtures', 'users.yml'), fixture)
  return dir
}

test('the login role is read from the fixture by its key: its email and its password (#488)', async () => {
  const dir = profileWithFixture(`admin:\n  email: admin@qa.example\n  password: ${PASSWORD}\nmember:\n  email: member@qa.example\n  password: other-password\n`)
  try {
    const profile = await loadProfile(dir)
    expect(profile.app?.login?.account).toEqual({ identifier: 'admin@qa.example', password: PASSWORD })
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('an entry whose role field names the role is read too, and a username stands in for an email (#488)', async () => {
  const dir = profileWithFixture(`users:\n  - { username: someone, role: member, password: nope }\n  - { username: qa-admin, role: admin, password: ${PASSWORD} }\n`)
  try {
    const profile = await loadProfile(dir)
    expect(profile.app?.login?.account).toEqual({ identifier: 'qa-admin', password: PASSWORD })
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('a fixture that is missing, does not parse or names no password leaves the profile loading as before (#488)', async () => {
  for (const fixture of [undefined, 'admin: [unclosed', 'admin:\n  email: admin@qa.example\n', 'reader:\n  email: x@qa.example\n  password: y\n']) {
    const dir = profileWithFixture(fixture)
    try {
      const profile = await loadProfile(dir)
      const account = profile.app?.login?.account
      expect(account?.password).toBeUndefined()
      expect(profile.app?.login).toMatchObject({ fixture: 'fixtures/users.yml', role: 'admin' })
    } finally {
      rmSync(dir, { recursive: true })
    }
  }
})

test('a fixture path that leaves the profile directory is never read (#488)', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'qare-login-outside-'))
  writeFileSync(join(outside, 'users.yml'), `admin:\n  email: a@qa.example\n  password: ${PASSWORD}\n`)
  const dir = profileWithFixture(undefined, `login: { fixture: ${join('..', outside.split('/').pop() as string, 'users.yml')}, role: admin }`)
  try {
    const profile = await loadProfile(dir)
    expect(profile.app?.login?.account).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true })
    rmSync(outside, { recursive: true })
  }
})

test('loginSecrets lists the password beside the second factor, and only values that are there (#488)', () => {
  expect(loginSecrets(undefined)).toEqual([])
  expect(loginSecrets({ fixture: 'f', role: 'r' })).toEqual([])
  expect(
    loginSecrets({
      fixture: 'f',
      role: 'r',
      account: { identifier: 'a@qa.example', password: PASSWORD },
      totp: { secret: 'GEZDGNBV', digits: 6, period: 30, algorithm: 'SHA1' },
      backupCode: { value: '4321-9876' },
    }),
  ).toEqual(['GEZDGNBV', '4321-9876', PASSWORD])
})

// #492: the role's API credential, read from the same fixture entry, so an
// http check can carry it without the plan ever holding it.
test('the login role may carry an API token, sent as a bearer token by default or in the header the fixture names (#492)', async () => {
  const bearer = profileWithFixture(`admin:\n  email: admin@qa.example\n  password: ${PASSWORD}\n  api_token: tok-fixture-492\n`)
  const named = profileWithFixture('admin:\n  email: admin@qa.example\n  api_token: key-fixture-492\n  api_header: X-Api-Key\n')
  try {
    const one = await loadProfile(bearer)
    expect(one.app?.login?.account).toEqual({ identifier: 'admin@qa.example', password: PASSWORD, apiToken: 'tok-fixture-492' })
    // The token is swept wherever the password is: from what a model reads and from what a run publishes.
    expect(loginSecrets(one.app?.login)).toEqual([PASSWORD, 'tok-fixture-492'])
    const two = await loadProfile(named)
    expect(two.app?.login?.account).toEqual({ identifier: 'admin@qa.example', apiToken: 'key-fixture-492', apiHeader: 'X-Api-Key' })
    expect(loginSecrets(two.app?.login)).toEqual(['key-fixture-492'])
  } finally {
    rmSync(bearer, { recursive: true })
    rmSync(named, { recursive: true })
  }
})

test('an api_header that is not a header name, or one the client writes, carries no credential (#492)', async () => {
  for (const header of ['X Api Key', 'Host', 'content-length']) {
    const dir = profileWithFixture(`admin:\n  email: admin@qa.example\n  api_token: tok-fixture-492\n  api_header: ${header}\n`)
    try {
      const account = (await loadProfile(dir)).app?.login?.account
      expect(account?.apiToken).toBeUndefined()
      // Still swept: the value is in the fixture whether or not a request can carry it.
      expect(loginSecrets((await loadProfile(dir)).app?.login)).toContain('tok-fixture-492')
    } finally {
      rmSync(dir, { recursive: true })
    }
  }
})
