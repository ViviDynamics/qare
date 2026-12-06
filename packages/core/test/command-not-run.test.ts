import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { CellProcess } from '../src/client-cell.js'
import type { CommandCell, CommandCellOptions } from '../src/command-cell.js'
import { ProfileValidationError, runJob, validateProfileConfig, type Job, type QaProfile } from '../src/index.js'

// #529: a declared command may name the exit code by which it says it ran
// nothing. A check that fills that command and exits with it is unverified,
// with a reason that says so and quotes the command's own first line; every
// other non-zero exit still fails. Nothing here needs git, so the file runs
// in the image the check runs in; that the outcome is never cached is held
// in command-run.test.ts, beside the other cache tests.
// (Touched by the #529 verification draft so a unit-test check may name it.)

const HEALTH_URL = ['http:', '//localhost:3000/up'].join('')
const TARGET = { url: ['http:', '//staging.example.test'].join(''), health: { http: '/health', timeout: '1s' } }

const PROFILE: QaProfile = {
  app: {
    boot: { compose: 'compose.qa.yaml', service: 'admin' },
    health: { http: HEALTH_URL, timeout: '120s' },
    seed: { command: 'true' },
    login: { fixture: 'fixtures/users.yml', role: 'admin' },
  },
  stubs: [],
  suites: [],
  visual: { widths: [], themes: [] },
}

const BOOT = {
  runCompose: async () => ({ code: 0, stdout: '', stderr: '' }),
  probe: async () => ({ ok: true }),
  pollIntervalMs: 1,
  clientCell: { problem: async () => undefined },
}

// The script a check runs: `nothing` says why on stdout and exits 77, any
// other mode exits with the number it is given.
const SCRIPT = `const mode = process.argv[2]
if (mode === 'nothing') {
  process.stdout.write('\\nunit: no test ran, so this proves nothing: no build was handed over\\nsecond line\\n')
  process.exit(77)
}
if (mode === 'quiet') process.exit(77)
process.stdout.write('ran ' + mode + '\\n')
process.exit(Number(mode))
`

function cell(): (opts: Omit<CommandCellOptions, 'image'>) => Promise<CommandCell> {
  return async (opts) => ({
    run: (argv, env) => spawn(argv[0] ?? '', argv.slice(1), { cwd: opts.checkout, env, stdio: ['ignore', 'pipe', 'pipe'] }) as unknown as CellProcess,
    record: () => ({ reached: [] }),
    dispose: async () => undefined,
    reap: () => undefined,
  })
}

async function runChecks(commands: QaProfile['commands'], runs: string[]) {
  const repoPath = await mkdtemp(join(tmpdir(), 'qare-not-run-'))
  await writeFile(join(repoPath, 'unit.mjs'), SCRIPT)
  const job: Job = {
    id: 'job-not-run',
    repoPath,
    baseRef: 'HEAD',
    headRef: 'HEAD',
    profile: { inline: { ...PROFILE, ...(commands === undefined ? {} : { commands }) } },
    criteria: runs.map((run, index) => ({ id: `criterion-${index + 1}`, text: `criterion ${index + 1}`, checks: [{ kind: 'command', run }] })),
    evidenceDir: join(repoPath, `evidence-${Date.now()}-${Math.random().toString(36).slice(2)}`),
    post: 'none',
  }
  const { result } = await runJob(job, { ...BOOT, commandCell: { start: cell() } })
  return { job, result }
}

const DECLARED: QaProfile['commands'] = { unit: { run: 'node unit.mjs {{mode}}', about: 'runs the unit tests', notRunExit: 77 } }

test('a check that fills a command declaring notRunExit and exits with it ran nothing: unverified, quoting its first line (#529)', async () => {
  for (const commands of [DECLARED, { unit: { ...DECLARED!.unit!, egress: 'uncontained' as const } }]) {
    const { job, result } = await runChecks(commands, ['node unit.mjs nothing'])
    expect(result.criteria[0].outcome).toBe('unverified')
    expect(result.criteria[0].reason).toBe(
      'the check ran nothing: it exited 77, which its declared command names as running nothing, and said: unit: no test ran, so this proves nothing: no build was handed over',
    )
    expect(result.verdict).toBe('blocked')
    const record = JSON.parse(await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'command.json'), 'utf8')) as Record<string, unknown>
    expect(record).toEqual({ command: 'node unit.mjs nothing', outcome: 'unverified', exit_code: 77 })
    expect(await readFile(join(job.evidenceDir, 'checks', 'criterion-1', '0', 'stdout.txt'), 'utf8')).toContain('no build was handed over')
  }
})

test('a command that ran nothing and said nothing is still unverified, and says it printed nothing (#529)', async () => {
  const { result } = await runChecks(DECLARED, ['node unit.mjs quiet'])
  expect(result.criteria[0].outcome).toBe('unverified')
  expect(result.criteria[0].reason).toBe('the check ran nothing: it exited 77, which its declared command names as running nothing, and printed nothing')
})

test('a command with a filter and a report that ran nothing is unverified as ran nothing, not as an unreadable report (#529)', async () => {
  const commands = { unit: { run: 'node unit.mjs {{mode}}', about: 'runs the unit tests', filter: 'mode', report: 'vitest-json' as const, notRunExit: 77 } }
  const { result } = await runChecks(commands, ['node unit.mjs nothing'])
  expect(result.criteria[0].outcome).toBe('unverified')
  expect(result.criteria[0].reason).toMatch(/^the check ran nothing: /)
})

test('any other non-zero exit still fails, whatever the command declares (#529)', async () => {
  const { result } = await runChecks(DECLARED, ['node unit.mjs 1', 'node unit.mjs 76', 'node unit.mjs 0'])
  expect(result.criteria.map((criterion) => criterion.outcome)).toEqual(['failed', 'failed', 'proven'])
  expect(result.verdict).toBe('failed')
})

test('the code means nothing to a command that does not declare it, or to a check that does not fill the declared form (#529)', async () => {
  const undeclared = await runChecks({ unit: { run: 'node unit.mjs {{mode}}', about: 'runs the unit tests' } }, ['node unit.mjs nothing'])
  expect(undeclared.result.criteria[0].outcome).toBe('failed')
  // Another form of the same program: two arguments where the declaration has one.
  const otherForm = await runChecks(DECLARED, ['node unit.mjs nothing extra'])
  expect(otherForm.result.criteria[0].outcome).toBe('failed')
  // No declared command at all.
  const none = await runChecks(undefined, ['node unit.mjs nothing'])
  expect(none.result.criteria[0].outcome).toBe('failed')
})

test('notRunExit is an exit code from 3 to 125, and the loader names the field for any other value (#529)', () => {
  const profile = validateProfileConfig({ target: TARGET, commands: { unit: { run: 'node unit.mjs {{mode}}', about: 'runs the unit tests', notRunExit: 77 } } })
  expect(profile.commands?.unit?.notRunExit).toBe(77)
  expect(validateProfileConfig({ target: TARGET, commands: { unit: { run: 'pytest -k {{name}}', about: 'runs pytest', notRunExit: 5 } } }).commands?.unit?.notRunExit).toBe(5)
  for (const value of [0, 1, 2, 126, 127, 255, 77.5, '77', -1, true]) {
    let error: unknown
    try {
      validateProfileConfig({ target: TARGET, commands: { unit: { run: 'node unit.mjs {{mode}}', about: 'runs the unit tests', notRunExit: value } } })
    } catch (caught) {
      error = caught
    }
    expect(error, JSON.stringify(value)).toBeInstanceOf(ProfileValidationError)
    expect((error as ProfileValidationError).field).toBe('commands.unit.notRunExit')
    expect((error as ProfileValidationError).message).toContain('3 to 125')
  }
})
