import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYamlConfig } from 'yaml'
import { expect, test } from 'vitest'
import { ProfileValidationError, loadProfile, validateProfileConfig } from '../src/index.js'

const fixtureDir = fileURLToPath(new URL('../fixtures/qa-valid/.qa', import.meta.url))
const HEALTH_URL = ['http:', '//localhost:3000/up'].join('')

const fixtureConfig = () => readFileSync(join(fixtureDir, 'config.yml'), 'utf8')

function copiedProfile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qare-profile-'))
  cpSync(fixtureDir, dir, { recursive: true })
  return dir
}

async function profileError(run: () => Promise<unknown>): Promise<ProfileValidationError> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(ProfileValidationError)
    return error as ProfileValidationError
  }
  throw new Error('expected the loader to throw ProfileValidationError')
}

test('the valid .qa/ fixture loads with the expected profile shape', async () => {
  const profile = await loadProfile(fixtureDir)

  expect(profile.app).toEqual({
    boot: { compose: 'compose.qa.yaml', service: 'admin' },
    health: { http: HEALTH_URL, timeout: '120s' },
    seed: { command: 'bin/rails db:seed:qa' },
    login: { fixture: 'fixtures/users.yml', role: 'admin' },
  })
  expect(profile.stubs).toEqual([
    { service: 'billing', hosts: ['api.billing-vendor.example'], provided_by: { compose_service: 'billing-stub' } },
    { service: 'mail', hosts: ['api.mailgun.net'], provided_by: { compose_service: 'mailpit' } },
  ])
  expect(profile.visual).toEqual({ widths: [1440, 390], themes: ['light', 'dark'] })
  expect(profile.suites).toEqual([
    { name: 'browser-e2e', command: 'npm --prefix e2e test', kind: 'flow' },
  ])
})

test('a stub may declare the ports its service answers on, and a bad port is refused (#224)', async () => {
  const dir = copiedProfile()
  const withPorts = (ports: string): string =>
    fixtureConfig().replace('hosts: ["api.billing-vendor.example"]', `hosts: ["api.billing-vendor.example"]\n${ports}`)
  writeFileSync(join(dir, 'config.yml'), withPorts('    ports: [8080, 9090]'))
  expect((await loadProfile(dir)).stubs?.[0]).toEqual({
    service: 'billing',
    hosts: ['api.billing-vendor.example'],
    ports: [8080, 9090],
    provided_by: { compose_service: 'billing-stub' },
  })

  writeFileSync(join(dir, 'config.yml'), withPorts('    ports: zero'))
  expect((await profileError(() => loadProfile(dir))).message).toContain('stub ports must be an array of port numbers')
  for (const ports of ['    ports: [0]', '    ports: [65536]', '    ports: [80.5]']) {
    writeFileSync(join(dir, 'config.yml'), withPorts(ports))
    const error = await profileError(() => loadProfile(dir))
    expect(error.field).toBe('stubs[0].ports')
    expect(error.message).toContain('a stub port is a number in 1..65535')
  }
  for (const ports of ['    ports: [80]', '    ports: [443]']) {
    writeFileSync(join(dir, 'config.yml'), withPorts(ports))
    const error = await profileError(() => loadProfile(dir))
    expect(error.field).toBe('stubs[0].ports')
    expect(error.message).toContain("a stub port may not be 80 or 443: those are the gate's own two")
  }

  writeFileSync(
    join(dir, 'config.yml'),
    fixtureConfig().replace(
      'hosts: ["api.billing-vendor.example"]',
      'hosts: ["*.billing-vendor.example"]\n    ports: [8080]',
    ),
  )
  const wildcard = await profileError(() => loadProfile(dir))
  expect(wildcard.field).toBe('stubs[0].hosts')
  expect(wildcard.message).toContain('a stub that names ports must name each host exactly, not as a wildcard')

  writeFileSync(
    join(dir, 'config.yml'),
    fixtureConfig().replace('hosts: ["api.billing-vendor.example"]', 'hosts: ["API.Billing-Vendor.Example"]'),
  )
  expect((await loadProfile(dir)).stubs?.[0]?.hosts).toEqual(['api.billing-vendor.example'])
})

test('a stub may say the run browser reaches it too, and a value that is not true or false is refused (#454)', async () => {
  const dir = copiedProfile()
  const withBrowser = (line: string): string =>
    fixtureConfig().replace('hosts: ["api.billing-vendor.example"]', `hosts: ["api.billing-vendor.example"]\n${line}`)
  writeFileSync(join(dir, 'config.yml'), withBrowser('    ports: [9400]\n    browser: true'))
  expect((await loadProfile(dir)).stubs?.[0]).toEqual({
    service: 'billing',
    hosts: ['api.billing-vendor.example'],
    ports: [9400],
    browser: true,
    provided_by: { compose_service: 'billing-stub' },
  })

  // False is what an absent field means, so the stub reads as one without it.
  writeFileSync(join(dir, 'config.yml'), withBrowser('    browser: false'))
  expect((await loadProfile(dir)).stubs?.[0]).toEqual({ service: 'billing', hosts: ['api.billing-vendor.example'], provided_by: { compose_service: 'billing-stub' } })

  for (const line of ['    browser: yes please', '    browser: 1', '    browser: { port: 9400 }']) {
    writeFileSync(join(dir, 'config.yml'), withBrowser(line))
    const error = await profileError(() => loadProfile(dir))
    expect(error.field).toBe('stubs[0].browser')
    expect(error.message).toContain('stub browser must be true or false')
  }
})

test('a base section states what the base side costs: which criteria, and how long (#147)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\nbase:\n  criteria: ledger\n  budget: 10m\n`)
  expect((await loadProfile(dir)).base).toEqual({ criteria: 'ledger', budget: '10m' })
  // Absent means the whole plan runs at the base, unbounded.
  expect((await loadProfile(fixtureDir)).base).toBeUndefined()

  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\nbase:\n  criteria: some\n`)
  const criteria = await profileError(() => loadProfile(dir))
  expect(criteria.field).toBe('base.criteria')
  expect(criteria.message).toContain('"all", "ledger" or "none"')

  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\nbase:\n  budget: soon\n`)
  expect((await profileError(() => loadProfile(dir))).field).toBe('base.budget')

  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\nbase:\n  budgett: 10m\n`)
  expect((await profileError(() => loadProfile(dir))).field).toBe('base.budgett')
  rmSync(dir, { recursive: true })
})

test('a target profile has one side, so it takes no base section (#147)', () => {
  expect(() =>
    validateProfileConfig({ target: { url: ['https:', '//example.test'].join(''), health: { http: '/', timeout: '5s' } }, base: { budget: '1m' } }),
  ).toThrow(/one side/)
})

test('a profile without QA.md fails naming QA.md', async () => {
  const dir = copiedProfile()
  rmSync(join(dir, 'QA.md'))

  const error = await profileError(() => loadProfile(dir))
  // Absence is the more specific ProfileMissingError (#107), which is still a
  // ProfileValidationError so every existing handler catches it.
  expect(error).toBeInstanceOf(ProfileValidationError)
  expect(error.name).toBe('ProfileMissingError')
  expect(error.field).toBe('QA.md')
  expect(error.message).toContain('QA.md')

  rmSync(dir, { recursive: true })
})

test('a config.yml with non-numeric visual widths fails naming the field', async () => {
  const dir = copiedProfile()
  writeFileSync(
    join(dir, 'config.yml'),
    fixtureConfig().replace('widths: [1440, 390]', 'widths: [wide, narrow]'),
  )

  const error = await profileError(() => loadProfile(dir))
  expect(error.name).toBe('ProfileValidationError')
  expect(error.field).toBe('visual.widths[0]')
  expect(error.message).toContain('visual.widths[0]')
  expect(error.message).toContain('must be a number')

  rmSync(dir, { recursive: true })
})

test('a config.yml with an unknown suite kind fails naming the field', async () => {
  const dir = copiedProfile()
  writeFileSync(
    join(dir, 'config.yml'),
    fixtureConfig().replace('kind: flow', 'kind: screenshot'),
  )

  const error = await profileError(() => loadProfile(dir))
  expect(error.name).toBe('ProfileValidationError')
  expect(error.field).toBe('suites[0].kind')
  expect(error.message).toContain('unknown suite kind "screenshot"')

  rmSync(dir, { recursive: true })
})

test('a redact section loads its values and patterns', async () => {
  const dir = copiedProfile()
  writeFileSync(
    join(dir, 'config.yml'),
    `${fixtureConfig()}\nredact:\n  values: [jane@pilot.example]\n  patterns: ['CUST-\\d{6}']\n`,
  )

  const profile = await loadProfile(dir)

  expect(profile.redact).toEqual({ values: ['jane@pilot.example'], patterns: ['CUST-\\d{6}'] })
  rmSync(dir, { recursive: true })
})

test('a profile with no redact section has none', async () => {
  expect((await loadProfile(fixtureDir)).redact).toBeUndefined()
})

test('a redact pattern that does not compile fails the profile, naming redact', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\nredact:\n  patterns: ['(unclosed']\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('redact')
  expect(error.message).toContain('(unclosed')
  rmSync(dir, { recursive: true })
})

test('a redact section that is not a mapping fails naming it', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\nredact: [a]\n`)

  expect((await profileError(() => loadProfile(dir))).field).toBe('redact')
  rmSync(dir, { recursive: true })
})

test('a redact section loads its mask selectors (#119)', async () => {
  const dir = copiedProfile()
  writeFileSync(
    join(dir, 'config.yml'),
    `${fixtureConfig()}\nredact:\n  masks:\n    - css=.fixture-banner\n    - 'text="jane@pilot.example"'\n`,
  )

  const profile = await loadProfile(dir)

  expect(profile.redact?.masks).toEqual(['css=.fixture-banner', 'text="jane@pilot.example"'])
  rmSync(dir, { recursive: true })
})

test('a mask selector that does not parse fails the profile when it loads, naming redact (#119)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\nredact:\n  masks:\n    - foo=.fixture-banner\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('redact')
  expect(error.message).toContain('foo=.fixture-banner')
  rmSync(dir, { recursive: true })
})

const LOGIN_TOTP_YAML = `login:
    fixture: fixtures/users.yml
    role: admin
    totp:
      secret: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`

const LOGIN_FULL_TOTP_YAML = `login:
    fixture: fixtures/users.yml
    role: admin
    totp:
      secret: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
      digits: 8
      period: 60
      algorithm: SHA256`

const LOGIN_BAD_DIGITS_YAML = `login:
    fixture: fixtures/users.yml
    role: admin
    totp:
      secret: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
      digits: 5`

const LOGIN_BACKUP_ONLY_YAML = `login:
    fixture: fixtures/users.yml
    role: admin
    backupCode:
      value: 4321-9876`

test('a login.totp section loads with sane defaults for digits, period and algorithm (#64)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), fixtureConfig().replace('login: { fixture: fixtures/users.yml, role: admin }', LOGIN_TOTP_YAML.trimEnd()))

  const profile = await loadProfile(dir)
  expect(profile.app?.login.totp).toEqual({
    secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    digits: 6,
    period: 30,
    algorithm: 'SHA1',
  })

  rmSync(dir, { recursive: true })
})

test('a login.totp section honors the digits, period and algorithm it declares (#64)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), fixtureConfig().replace('login: { fixture: fixtures/users.yml, role: admin }', LOGIN_FULL_TOTP_YAML.trimEnd()))

  const profile = await loadProfile(dir)
  expect(profile.app?.login.totp).toEqual({
    secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    digits: 8,
    period: 60,
    algorithm: 'SHA256',
  })

  rmSync(dir, { recursive: true })
})

test('a login.totp with a nonsensical digit count fails naming the field (#64)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), fixtureConfig().replace('login: { fixture: fixtures/users.yml, role: admin }', LOGIN_BAD_DIGITS_YAML.trimEnd()))

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('app.login.totp.digits')

  rmSync(dir, { recursive: true })
})

test('a backup code without a totp section fails: it is an alternative, not a substitute (#64)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), fixtureConfig().replace('login: { fixture: fixtures/users.yml, role: admin }', LOGIN_BACKUP_ONLY_YAML.trimEnd()))

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('app.login.backupCode')

  rmSync(dir, { recursive: true })
})

const MCP_HEALTH = { url: ['http:', '//staging.example.test'].join(''), health: { http: '/health', timeout: '1s' } }
const MCP_COMMAND_SERVER = { name: 'rig', command: 'node rig.mjs', tools: ['power_on'], steps: ['plan'] }

test('a profile registers a host MCP server to start or reach, with its allowlist and steps (#93)', async () => {
  const dir = copiedProfile()
  writeFileSync(
    join(dir, 'config.yml'),
    [
      fixtureConfig(),
      'mcp:',
      '  - name: rig',
      '    command: node rig.mjs --port 8080',
      '    tools: [power_on, read_led]',
      '    steps: [plan]',
    ].join('\n'),
  )
  const profile = await loadProfile(dir)
  expect(profile.mcp).toEqual([
    { name: 'rig', command: 'node rig.mjs --port 8080', tools: ['power_on', 'read_led'], steps: ['plan'] },
  ])

  writeFileSync(
    join(dir, 'config.yml'),
    [
      fixtureConfig(),
      'mcp:',
      '  - name: hosted',
      `    url: ${['http:', '//tools.hosted.internal/mcp'].join('')}`,
      '    tools: [ping]',
      '    steps: [plan, execute]',
    ].join('\n'),
  )
  const hosted = await loadProfile(dir)
  expect(hosted.mcp).toEqual([
    { name: 'hosted', url: ['http:', '//tools.hosted.internal/mcp'].join(''), tools: ['ping'], steps: ['plan', 'execute'] },
  ])

  rmSync(dir, { recursive: true })
})

test('a plan-step server or tool nare cannot carry to the model is refused when the profile loads, and an execute-only one is not (#399)', () => {
  expect(() => validateProfileConfig({ target: MCP_HEALTH, mcp: [{ ...MCP_COMMAND_SERVER, name: 'device rig' }] })).toThrow(
    /server name "device rig" is not one nare can address a server by/,
  )
  expect(() => validateProfileConfig({ target: MCP_HEALTH, mcp: [{ ...MCP_COMMAND_SERVER, tools: ['page.text'] }] })).toThrow(
    /tool "page.text" on server "rig" is not one nare can offer a model/,
  )
  expect(() =>
    validateProfileConfig({
      target: MCP_HEALTH,
      mcp: [
        { ...MCP_COMMAND_SERVER, name: 'a_', tools: ['_b'] },
        { ...MCP_COMMAND_SERVER, name: 'a', tools: ['__b'] },
      ],
    }),
  ).toThrow(/nare would offer "a____b" twice/)
  // The execute step calls its tools from qare's code, with no model and no nare between.
  expect(() =>
    validateProfileConfig({ target: MCP_HEALTH, mcp: [{ ...MCP_COMMAND_SERVER, name: 'device rig', tools: ['page.text'], steps: ['execute'] }] }),
  ).not.toThrow()
})

test('a registered MCP server is refused when it says nothing about how to reach it, or both ways at once (#93)', async () => {
  expect(() => validateProfileConfig({ target: MCP_HEALTH, mcp: [{ name: 'rig', tools: ['x'], steps: ['plan'] }] })).toThrow(
    /must say how to start or reach it/,
  )
  expect(() =>
    validateProfileConfig({
      target: MCP_HEALTH,
      mcp: [{ name: 'rig', command: 'node rig.mjs', url: ['http:', '//x.internal'].join(''), tools: ['x'], steps: ['plan'] }],
    }),
  ).toThrow(/one of command/)
})

test('an MCP server with no tools, an unknown step or a duplicate name is refused (#93)', async () => {
  const base = { command: 'node rig.mjs' }
  expect(() => validateProfileConfig({ target: MCP_HEALTH, mcp: [{ name: 'rig', ...base, tools: [], steps: ['plan'] }] })).toThrow(
    /at least one tool/,
  )
  expect(() => validateProfileConfig({ target: MCP_HEALTH, mcp: [{ name: 'rig', ...base, tools: ['x'], steps: ['deploy'] }] })).toThrow(
    /unknown step "deploy"/,
  )
  expect(() => validateProfileConfig({ target: MCP_HEALTH, mcp: [{ name: 'rig', ...base, tools: ['x'], steps: [] }] })).toThrow(
    /must name the steps/,
  )
  expect(() =>
    validateProfileConfig({
      target: MCP_HEALTH,
      mcp: [
        { name: 'rig', ...base, tools: ['x'], steps: ['plan'] },
        { name: 'rig', url: ['http:', '//x.internal'].join(''), tools: ['x'], steps: ['plan'] },
      ],
    }),
  ).toThrow(/already registered/)
})

test('a server name that could not be addressed as server.tool is refused (#93)', async () => {
  const base = { command: 'node rig.mjs', tools: ['x'], steps: ['plan'] }
  expect(() => validateProfileConfig({ target: MCP_HEALTH, mcp: [{ name: 'a/b', ...base }] })).toThrow(/server name/)
  expect(() => validateProfileConfig({ target: MCP_HEALTH, mcp: [{ name: '..', ...base }] })).toThrow(/server name/)
})

test('two servers whose names and tools build the same channel name are refused (#93)', () => {
  expect(() =>
    validateProfileConfig({
      target: MCP_HEALTH,
      mcp: [
        { name: 'a', command: 'node a.mjs', tools: ['b.c'], steps: ['execute'] },
        { name: 'a.b', command: 'node ab.mjs', tools: ['c'], steps: ['execute'] },
      ],
    }),
  ).toThrow(/names "a\.b\.c" twice/)
  // Different tools on different servers build different names, and are fine.
  expect(() =>
    validateProfileConfig({
      target: MCP_HEALTH,
      mcp: [
        { name: 'a', command: 'node a.mjs', tools: ['c'], steps: ['execute'] },
        { name: 'a.b', command: 'node ab.mjs', tools: ['d'], steps: ['execute'] },
      ],
    }),
  ).not.toThrow()
})

test('a command that a shell would interpret is refused, like command checks are (#93)', async () => {
  expect(() =>
    validateProfileConfig({ target: MCP_HEALTH, mcp: [{ name: 'rig', command: 'node rig.mjs && rm -rf /', tools: ['x'], steps: ['plan'] }] }),
  ).toThrow(/shell would interpret/)
})

test('a server that needs a credential is refused in the step that runs pull request code, by name (#93)', () => {
  const run = () =>
    validateProfileConfig({
      target: MCP_HEALTH,
      mcp: [{ ...MCP_COMMAND_SERVER, steps: ['plan', 'execute'], credential: 'rig-token' }],
    })
  expect(run).toThrow(ProfileValidationError)
  expect(run).toThrow(/cannot run in the execute step/)
  expect(run).toThrow(/pull request code/)
  expect(run).toThrow(/rig-token/)
  // The same server in the plan step alone is fine: the planner holds no secret.
  expect(() => validateProfileConfig({ target: MCP_HEALTH, mcp: [{ ...MCP_COMMAND_SERVER, credential: 'rig-token' }] })).not.toThrow()
})

test('a url that carries userinfo is refused: the server is never reached with it (#167 review)', () => {
  const run = () =>
    validateProfileConfig({
      target: MCP_HEALTH,
      mcp: [{ name: 'rig', url: ['http:', '//ops:secret@127.0.0.1:1/mcp'].join(''), tools: ['x'], steps: ['plan'] }],
    })
  expect(run).toThrow(ProfileValidationError)
  expect(run).toThrow(/carries userinfo/)
})

test('a tool name carrying the channel delimiter is refused (#167 review)', () => {
  const run = () =>
    validateProfileConfig({
      target: MCP_HEALTH,
      mcp: [{ ...MCP_COMMAND_SERVER, tools: ['read,raw'] }],
    })
  expect(run).toThrow(ProfileValidationError)
  expect(run).toThrow(/comma delimiter or a control character/)
})

test('a profile names the image flavour its checks need, and an unknown one fails naming the field (#88)', () => {
  const web = validateProfileConfig({ target: MCP_HEALTH, flavour: 'web' })
  expect(web.flavour).toBe('web')
  expect(validateProfileConfig({ target: MCP_HEALTH }).flavour).toBeUndefined()
  expect(validateProfileConfig({ target: MCP_HEALTH, visual: { widths: [], themes: [] } }).flavour).toBeUndefined()

  const refused = () => validateProfileConfig({ target: MCP_HEALTH, flavour: 'desktop' })
  expect(refused).toThrow(ProfileValidationError)
  try {
    refused()
  } catch (error) {
    expect((error as ProfileValidationError).field).toBe('flavour')
  }
  expect(() => validateProfileConfig({ target: MCP_HEALTH, flavour: 3 })).toThrow(/flavour/)
})

test('a profile with declared commands loads and carries them (#156)', async () => {
  const dir = copiedProfile()
  writeFileSync(
    join(dir, 'config.yml'),
    `${fixtureConfig()}\ncommands:\n  test:\n    run: 'pnpm --filter {{package}} exec vitest run -t {{pattern}}'\n    about: runs the tests in one package whose name matches the pattern\n`,
  )

  const profile = await loadProfile(dir)

  expect(profile.commands).toEqual({
    test: { run: 'pnpm --filter {{package}} exec vitest run -t {{pattern}}', about: 'runs the tests in one package whose name matches the pattern' },
  })
  rmSync(dir, { recursive: true })
})

test('a declared test command carries its filter and report format (#157)', async () => {
  const dir = copiedProfile()
  const config = `${fixtureConfig()}\ncommands:\n  test:\n    run: 'pnpm --filter {{package}} exec vitest run -t {{pattern}}'\n    about: runs the tests in one package whose name matches the pattern\n    filter: pattern\n    report: vitest-json\n`
  writeFileSync(join(dir, 'config.yml'), config)
  const profile = await loadProfile(dir)
  expect(profile.commands?.test).toEqual({
    run: 'pnpm --filter {{package}} exec vitest run -t {{pattern}}',
    about: 'runs the tests in one package whose name matches the pattern',
    filter: 'pattern',
    report: 'vitest-json',
  })
})

test('a declared command that names a filter must name the report that reads it (#157)', async () => {
  const dir = copiedProfile()
  const config = `${fixtureConfig()}\ncommands:\n  test:\n    run: 'pnpm exec vitest run -t {{pattern}}'\n    about: runs the tests\n    filter: pattern\n`
  writeFileSync(join(dir, 'config.yml'), config)
  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
})

test('a declared report format must be one the runner can read (#157)', async () => {
  const dir = copiedProfile()
  const config = `${fixtureConfig()}\ncommands:\n  test:\n    run: 'pnpm exec vitest run -t {{pattern}}'\n    about: runs the tests\n    filter: pattern\n    report: unittest\n`
  writeFileSync(join(dir, 'config.yml'), config)
  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
})

test('a declared filter must name a placeholder of the command itself (#157)', async () => {
  const dir = copiedProfile()
  const config = `${fixtureConfig()}\ncommands:\n  test:\n    run: 'pnpm exec vitest run'\n    about: runs the tests\n    filter: pattern\n    report: vitest-json\n`
  writeFileSync(join(dir, 'config.yml'), config)
  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
})

test('a target profile may declare commands too (#156)', () => {
  const profile = validateProfileConfig({
    target: MCP_HEALTH,
    commands: { cli: { run: 'node packages/cli/dist/index.js', about: 'the qare CLI, built by the execute job' } },
  })

  expect(profile.commands).toEqual({
    cli: { run: 'node packages/cli/dist/index.js', about: 'the qare CLI, built by the execute job' },
  })
})

test('a command whose run carries shell syntax fails the profile, naming the command (#156)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: 'pnpm test | grep ok'\n    about: runs the tests\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
  expect(error.message).toContain('"|"')
  rmSync(dir, { recursive: true })
})

test('a command with two placeholders in one run token is refused (#200 review round 3)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: 'node {{script}} --tests={{pattern}}-{{suite}}'\n    about: runs the tests\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
  expect(error.message).toContain('at most one placeholder per whitespace-separated token')
  rmSync(dir, { recursive: true })
})

test('a command whose run carries a malformed placeholder fails the profile, naming the command (#156)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: 'pnpm test {pattern}'\n    about: runs the tests\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
  expect(error.message).toContain('malformed placeholder')
  rmSync(dir, { recursive: true })
})

test('a command named like a prototype key is a command, not a prototype change (#156)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  __proto__:\n    run: node probe.mjs\n    about: probes the app\n`)

  const profile = await loadProfile(dir)
  expect(Object.entries(profile.commands ?? {})).toHaveLength(1)
  expect((profile.commands ?? {})['__proto__'].about).toBe('probes the app')
  rmSync(dir, { recursive: true })
})

test('a command whose run starts with an env assignment fails the profile, naming the command (#156)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: 'FOO=bar pnpm test'\n    about: runs the tests\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
  expect(error.message).toContain('must name its program itself')
  rmSync(dir, { recursive: true })
})

test('a command whose run starts with a shell builtin fails the profile, naming the command (#156)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: 'cd app'\n    about: moves into the app\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
  expect(error.message).toContain('"cd"')
  rmSync(dir, { recursive: true })
})

test('a command whose program is a placeholder fails the profile, naming the command (#156)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: '{{tool}} test'\n    about: runs the tests\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
  expect(error.message).toContain('must name its program itself')
  rmSync(dir, { recursive: true })
})

test('a declared command without an about line fails the profile, naming the command (#156)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: pnpm test\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test.about')
  expect(error.message).toContain('about')
  rmSync(dir, { recursive: true })
})

test('a command whose name is not a safe name fails the profile (#156)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  'a/b':\n    run: pnpm test\n    about: runs the tests\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.a/b')
  expect(error.message).toContain('a/b')
  rmSync(dir, { recursive: true })
})

test('a named command may opt out of containment and declare scratch (#224)', () => {
  const profile = validateProfileConfig({
    target: MCP_HEALTH,
    commands: {
      seed: { run: 'node scripts/seed.mjs', about: 'seeds the stub', egress: 'uncontained' },
      test: { run: 'pnpm test', about: 'runs the tests', scratch: ['coverage', 'artifacts/junit'] },
    },
  })
  expect(profile.commands?.seed?.egress).toBe('uncontained')
  expect(profile.commands?.seed?.scratch).toBeUndefined()
  expect(profile.commands?.test?.scratch).toEqual(['coverage', 'artifacts/junit'])
  expect(profile.commands?.test?.egress).toBeUndefined()
})

test('a command whose egress is not contained or uncontained fails the profile (#224)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: pnpm test\n    about: runs the tests\n    egress: sandboxed\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test.egress')
  expect(error.message).toContain('contained or uncontained')
  rmSync(dir, { recursive: true })
})

test('a scratch path that escapes the repository fails the profile (#224)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: pnpm test\n    about: runs the tests\n    scratch: ['../outside']\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test.scratch')
  expect(error.message).toContain('../outside')
  rmSync(dir, { recursive: true })
})

test('a scratch path that is absolute or empty fails the profile (#224)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: pnpm test\n    about: runs the tests\n    scratch: ['/tmp/coverage']\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test.scratch')
  expect(error.message).toContain('/tmp/coverage')
  rmSync(dir, { recursive: true })
})

test('a command that opts out of containment and declares scratch is refused (#224)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\ncommands:\n  test:\n    run: pnpm test\n    about: runs the tests\n    egress: uncontained\n    scratch: ['coverage']\n`)

  const error = await profileError(() => loadProfile(dir))
  expect(error.field).toBe('commands.test')
  expect(error.message).toContain('uncontained')
  expect(error.message).toContain('scratch')
  rmSync(dir, { recursive: true })
})

test('the loaded profile carries its QA.md instructions (#156)', async () => {
  const profile = await loadProfile(fixtureDir)

  expect(profile.instructions).toBe('QA instructions: what the app is, what matters, and how to log in.\n')
})

// Assembled, never literal: no network marker sits as a literal in a test.
const A11Y_TARGET = ['https:', '//app.example'].join('')

test('an a11y section states the rule set, the impacts that fail, what is accepted, and whether it is standing (#149)', async () => {
  const dir = copiedProfile()
  writeFileSync(
    join(dir, 'config.yml'),
    `${fixtureConfig()}\na11y:\n  standard: wcag21aa\n  fail: [moderate, serious, critical]\n  standing: true\n  accept:\n    - rule: color-contrast\n      page: /legacy\n      element: 'document/main/button "Go"'\n      reason: tracked in the redesign\n`,
  )
  expect((await loadProfile(dir)).a11y).toEqual({
    standard: 'wcag21aa',
    fail: ['moderate', 'serious', 'critical'],
    standing: true,
    accept: [{ rule: 'color-contrast', page: '/legacy', element: 'document/main/button "Go"', reason: 'tracked in the redesign' }],
  })
  // Absent means no standing audit; a planned a11y check takes the defaults.
  expect((await loadProfile(fixtureDir)).a11y).toBeUndefined()
  // An empty section is the defaults, spelled out by nobody.
  expect(validateProfileConfig({ target: { url: A11Y_TARGET, health: { http: '/', timeout: '5s' } }, a11y: {} }).a11y).toEqual({})
  rmSync(dir, { recursive: true })
})

test('an a11y section that names an unknown rule set, impact or field fails naming it (#149)', () => {
  const target = { url: A11Y_TARGET, health: { http: '/', timeout: '5s' } }
  const error = (a11y: unknown): ProfileValidationError => {
    try {
      validateProfileConfig({ target, a11y })
    } catch (caught) {
      return caught as ProfileValidationError
    }
    throw new Error('expected the a11y section to be refused')
  }
  expect(error({ standard: 'wcag3' }).field).toBe('a11y.standard')
  expect(error({ standard: 'wcag3' }).message).toContain('wcag22aa')
  expect(error({ fail: ['severe'] }).field).toBe('a11y.fail[0]')
  expect(error({ fail: [] }).field).toBe('a11y.fail')
  expect(error({ standing: 'yes' }).field).toBe('a11y.standing')
  expect(error({ rules: ['x'] }).field).toBe('a11y.rules')
  // An accepted violation is debt somebody chose to carry: it names why.
  expect(error({ accept: [{ rule: 'color-contrast' }] }).field).toBe('a11y.accept[0].reason')
  expect(error({ accept: [{ reason: 'because' }] }).field).toBe('a11y.accept[0].rule')
  expect(error({ accept: [{ rule: 'x', reason: 'y', selector: 'z' }] }).field).toBe('a11y.accept[0].selector')
})

test('app.boot.build.timeout bounds the image build, and is held to being a duration (#241)', async () => {
  const dir = copiedProfile()
  const withBoot = (boot: string): string => fixtureConfig().replace('boot: { compose: compose.qa.yaml, service: admin }', boot)
  writeFileSync(join(dir, 'config.yml'), withBoot('boot: { compose: compose.qa.yaml, service: admin, build: { timeout: 25m } }'))
  expect((await loadProfile(dir)).app?.boot).toEqual({ compose: 'compose.qa.yaml', service: 'admin', build: { timeout: '25m' } })

  writeFileSync(join(dir, 'config.yml'), withBoot('boot: { compose: compose.qa.yaml, service: admin, build: { timeout: a while } }'))
  expect((await profileError(() => loadProfile(dir))).field).toBe('app.boot.build.timeout')

  writeFileSync(join(dir, 'config.yml'), withBoot('boot: { compose: compose.qa.yaml, service: admin, build: { context: . } }'))
  expect((await profileError(() => loadProfile(dir))).field).toBe('app.boot.build.context')
})

/** The fixture's config booted by a command (#379): no stubs, since a command boot runs one service. */
function commandConfig(boot: string): string {
  const config = fixtureConfig().replace('boot: { compose: compose.qa.yaml, service: admin }', boot)
  return config.replace(/^stubs:\n(?: {2}.*\n)+/m, 'stubs: []\n')
}

test('app.boot may name a command, an image and a port in place of a compose file (#379)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), commandConfig('boot: { command: "npm start", image: "node:22", port: 3000 }'))
  expect((await loadProfile(dir)).app?.boot).toEqual({ command: 'npm start', image: 'node:22', port: 3000 })

  writeFileSync(join(dir, 'config.yml'), commandConfig('boot: { command: "npm start", image: "node:22", port: 3000, build: { timeout: 25m } }'))
  expect((await loadProfile(dir)).app?.boot).toEqual({ command: 'npm start', image: 'node:22', port: 3000, build: { timeout: '25m' } })

  // A command boot needs no stubs directory: it has no stubs to keep there.
  rmSync(join(dir, 'stubs'), { recursive: true, force: true })
  expect((await loadProfile(dir)).app?.boot).toMatchObject({ command: 'npm start' })
})

test('a command boot is refused when it is incomplete, mixed with compose, or badly formed (#379)', async () => {
  const dir = copiedProfile()
  const refused = async (boot: string): Promise<ProfileValidationError> => {
    writeFileSync(join(dir, 'config.yml'), commandConfig(boot))
    return profileError(() => loadProfile(dir))
  }
  expect((await refused('boot: { command: "npm start", port: 3000 }')).field).toBe('app.boot.image')
  expect((await refused('boot: { command: "npm start", image: "node:22" }')).field).toBe('app.boot.port')
  expect((await refused('boot: { command: "", image: "node:22", port: 3000 }')).field).toBe('app.boot.command')
  expect((await refused('boot: { command: "npm start", image: "node 22", port: 3000 }')).field).toBe('app.boot.image')
  for (const port of ['0', '65536', '3000.5', '"3000"'])
    expect((await refused(`boot: { command: "npm start", image: "node:22", port: ${port} }`)).field).toBe('app.boot.port')
  const mixed = await refused('boot: { command: "npm start", image: "node:22", port: 3000, compose: compose.qa.yaml }')
  expect(mixed.field).toBe('app.boot')
  expect(mixed.message).toContain('either compose and service, or command, image and port')
  expect((await refused('boot: { command: "npm start", image: "node:22", port: 3000, service: web }')).field).toBe('app.boot')
  expect((await refused('boot: { command: "npm start", image: "node:22", port: 3000, user: root }')).field).toBe('app.boot.user')
})

test('a command boot takes no stubs: a stub is a compose service beside the app (#379)', () => {
  const config = parseYamlConfig(fixtureConfig().replace('boot: { compose: compose.qa.yaml, service: admin }', 'boot: { command: "npm start", image: "node:22", port: 3000 }'))
  try {
    validateProfileConfig(config)
  } catch (error) {
    expect(error).toBeInstanceOf(ProfileValidationError)
    expect((error as ProfileValidationError).field).toBe('stubs')
    expect((error as ProfileValidationError).message).toContain('compose')
    return
  }
  throw new Error('expected a command boot with stubs to be refused')
})

/** The fixture's config with its one suite replaced by the given YAML entry (#376). */
function withSuite(entry: string): string {
  const dir = copiedProfile()
  const config = fixtureConfig().replace(/suites:\n(?: {2}- .*\n)+/, `suites:\n${entry}\n`)
  writeFileSync(join(dir, 'config.yml'), config)
  return dir
}

const RSPEC_IN_WEB = 'docker compose -p qare-{{run.id}} -f compose.qa.yaml exec -T web bundle exec rspec {{test}} --format RspecJunitFormatter'

test('a suite may name the placeholder that takes a test filter, and the report that reads it (#376)', async () => {
  const dir = withSuite(`  - { name: rspec, command: "${RSPEC_IN_WEB}", kind: command, filter: test, report: junit-xml }`)
  const profile = await loadProfile(dir)
  expect(profile.suites).toEqual([{ name: 'rspec', command: RSPEC_IN_WEB, kind: 'command', filter: 'test', report: 'junit-xml' }])
})

test('a suite that names a filter must name the report that reads it, and the other way round (#376)', async () => {
  const noReport = await profileError(() => loadProfile(withSuite(`  - { name: rspec, command: "${RSPEC_IN_WEB}", kind: command, filter: test }`)))
  expect(noReport.field).toBe('suites[0]')
  expect(noReport.message).toContain('needs a report')
  const noFilter = await profileError(() => loadProfile(withSuite(`  - { name: rspec, command: "${RSPEC_IN_WEB}", kind: command, report: junit-xml }`)))
  expect(noFilter.field).toBe('suites[0]')
  expect(noFilter.message).toContain('needs a filter')
})

test("a suite's filter must be a placeholder of its own command, and its report one the runner reads (#376)", async () => {
  const missing = await profileError(() =>
    loadProfile(withSuite('  - { name: rspec, command: "bundle exec rspec", kind: command, filter: test, report: junit-xml }')),
  )
  expect(missing.field).toBe('suites[0]')
  expect(missing.message).toContain('{{test}}')
  const runValue = await profileError(() =>
    loadProfile(withSuite(`  - { name: rspec, command: "${RSPEC_IN_WEB}", kind: command, filter: run.id, report: junit-xml }`)),
  )
  expect(runValue.field).toBe('suites[0]')
  const unknown = await profileError(() =>
    loadProfile(withSuite(`  - { name: rspec, command: "${RSPEC_IN_WEB}", kind: command, filter: test, report: rspec-json }`)),
  )
  expect(unknown.field).toBe('suites[0]')
  expect(unknown.message).toContain('junit-xml')
})

test('a base section may name a prebuilt image for the base side, with the base commit as {base} (#381)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\nbase:\n  image: ghcr.io/acme/app:{base}\n`)
  expect((await loadProfile(dir)).base).toEqual({ image: 'ghcr.io/acme/app:{base}' })
  for (const image of ['', 'ghcr.io/acme/app with space', 'ghcr.io/acme/app:{head}', 7]) {
    writeFileSync(join(dir, 'config.yml'), `${fixtureConfig()}\nbase:\n  image: ${JSON.stringify(image)}\n`)
    const error = await profileError(() => loadProfile(dir))
    expect(error.field, String(image)).toBe('base.image')
  }
  rmSync(dir, { recursive: true })
})

test('a booted profile opts in to exploring the base app with explore: base, and nothing else turns it on (#377)', async () => {
  const dir = copiedProfile()
  const config = fixtureConfig()
  writeFileSync(join(dir, 'config.yml'), `${config}\nflavour: web\nexplore: base\n`)
  expect((await loadProfile(dir)).explore).toBe('base')
  // Absent or off, the profile does not explore: the plan is what it was.
  writeFileSync(join(dir, 'config.yml'), `${config}\nflavour: web\n`)
  expect((await loadProfile(dir)).explore).toBeUndefined()
  writeFileSync(join(dir, 'config.yml'), `${config}\nflavour: web\nexplore: off\n`)
  expect((await loadProfile(dir)).explore).toBeUndefined()
})

test('explore is refused where there is no base app to boot, no browser to drive, or a value it does not know (#377)', async () => {
  const dir = copiedProfile()
  const config = fixtureConfig()
  const refused = async (extra: string): Promise<ProfileValidationError> => {
    writeFileSync(join(dir, 'config.yml'), `${config}\n${extra}\n`)
    return profileError(() => loadProfile(dir))
  }
  const noBrowser = await refused('explore: base')
  expect(noBrowser.field).toBe('explore')
  expect(noBrowser.message).toContain('flavour: web')
  expect((await refused('flavour: web\nexplore: head')).field).toBe('explore')
  expect((await refused('flavour: web\nexplore: true')).field).toBe('explore')
  // A target runs elsewhere and a client build has no page: neither boots a base app here.
  expect(() => validateProfileConfig({ target: MCP_HEALTH, flavour: 'web', explore: 'base' })).toThrow(/explore/)
  expect(() =>
    validateProfileConfig({ client: { driver: 'electron', executable: 'dist/app' }, explore: 'base' }),
  ).toThrow(/explore/)
})

test('a target profile opts in to exploring the running target with explore: target, and off plans as before (#464)', () => {
  expect(validateProfileConfig({ target: MCP_HEALTH, flavour: 'web', explore: 'target' }).explore).toBe('target')
  expect(validateProfileConfig({ target: MCP_HEALTH, flavour: 'web', explore: 'off' }).explore).toBeUndefined()
  expect(validateProfileConfig({ target: MCP_HEALTH, flavour: 'web' }).explore).toBeUndefined()
  const refusal = (config: Record<string, unknown>): ProfileValidationError => {
    try {
      validateProfileConfig(config)
    } catch (error) {
      return error as ProfileValidationError
    }
    throw new Error('the profile was not refused')
  }
  // Each kind names the value it does take.
  const base = refusal({ target: MCP_HEALTH, flavour: 'web', explore: 'base' })
  expect(base.field).toBe('explore')
  expect(base.message).toContain('explore: target')
  const noBrowser = refusal({ target: MCP_HEALTH, explore: 'target' })
  expect(noBrowser.field).toBe('explore')
  expect(noBrowser.message).toContain('flavour: web')
  const booted = refusal({ ...(parseYamlConfig(fixtureConfig()) as Record<string, unknown>), flavour: 'web', explore: 'target' })
  expect(booted.field).toBe('explore')
  expect(booted.message).toContain('explore: base')
  expect(refusal({ client: { driver: 'electron', executable: 'dist/app' }, explore: 'target' }).field).toBe('explore')
})

// #416: onboarding the website added a placeholder .qa/stubs/README only
// because the loader required the directory, though every stub it declares
// is a compose service and nothing reads the directory.
test('a compose boot whose stubs are all compose services loads without a stubs directory (#416)', async () => {
  const dir = copiedProfile()
  rmSync(join(dir, 'stubs'), { recursive: true, force: true })

  const profile = await loadProfile(dir)

  expect(profile.stubs.map((stub) => stub.provided_by.compose_service)).toEqual(['billing-stub', 'mailpit'])
})

test('a compose boot with no stubs at all loads without a stubs directory (#416)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), fixtureConfig().replace(/^stubs:\n(?: {2}.*\n)+/m, 'stubs: []\n'))
  rmSync(join(dir, 'stubs'), { recursive: true, force: true })

  expect((await loadProfile(dir)).stubs).toEqual([])
})

test('a stub that no compose service provides is refused, naming the stub (#416)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), fixtureConfig().replace('provided_by: { compose_service: billing-stub }', 'provided_by: { file: billing.json }'))

  const error = await profileError(() => loadProfile(dir))

  expect(error.field).toBe('stubs[0].provided_by.compose_service')
  expect(error.message).toContain('billing')
})

// #422: steward signs in only through OIDC, so onboarding it added an
// app.login and a fixtures/owner.yml that nothing reads.
test('an app profile without app.login loads, with no fixtures directory (#422)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), fixtureConfig().replace('  login: { fixture: fixtures/users.yml, role: admin }\n', ''))
  rmSync(join(dir, 'fixtures'), { recursive: true, force: true })

  const profile = await loadProfile(dir)

  expect(profile.app).toBeDefined()
  expect(profile.app?.login).toBeUndefined()
})

test('an app profile with app.login still needs its fixtures, naming the missing path (#422)', async () => {
  const dir = copiedProfile()
  rmSync(join(dir, 'fixtures'), { recursive: true, force: true })

  const error = await profileError(() => loadProfile(dir))

  expect(error.field).toBe('fixtures')
  expect(error.message).toContain(join(dir, 'fixtures'))
  expect(error.message).toContain('app.login')
})

test('a login that is not an object is still refused by name (#422)', async () => {
  const dir = copiedProfile()
  writeFileSync(join(dir, 'config.yml'), fixtureConfig().replace('  login: { fixture: fixtures/users.yml, role: admin }\n', '  login: admin\n'))

  expect((await profileError(() => loadProfile(dir))).field).toBe('app.login')
})
