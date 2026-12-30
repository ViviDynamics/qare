import type { JobCheck } from './job.js'
import type { ProfileLogin, QaProfile } from './profile.js'
import { redactText, redactionRules } from './redact.js'
import { decodeBase32 } from './totp.js'

/** References are limited to intentionally public, disposable QA inputs (ADR-0015). */
export function validFixtureName(name: unknown): name is string {
  return typeof name === 'string' && /^QARE_FIXTURE_[A-Z][A-Z0-9_]{0,95}$/.test(name)
}

export function requireExecute(step: unknown, field: string, fail: (field: string, message: string) => never): void {
  if (step === undefined || step === 'execute') return
  const label = typeof step === 'string' && /^[a-z_-]{1,32}$/.test(step) ? step : 'unknown'
  fail(`${field}.step`, `the ${label} step cannot read a target login fixture. Only execute can read it`)
}

type FixtureField = 'password' | 'totp' | 'backupCode' | 'apiToken'
export type LoginValues = Omit<ProfileLogin, 'fixture'>
export type FixtureProblems = Partial<Record<FixtureField, string>>

export function withoutFixtures<T extends string | undefined>(env: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('QARE_FIXTURE_') && key !== 'QARE_TARGET_FIXTURES'))
}

/** Offer actions by role without reading the execution environment. */
export function plannerTargetLogin(profile: QaProfile | undefined) {
  const role = profile?.target?.login
  if (!role) return {}
  const { identifier, apiHeader } = role
  const show = identifier !== undefined && redactText(identifier, redactionRules(profile?.redact)) === identifier
  return {
    ...(role.password ? { login: { role: role.role, ...(show ? { identifier } : {}) } } : {}),
    ...(role.apiToken ? { credential: { role: role.role, ...(apiHeader ? { header: apiHeader } : {}) } } : {}),
  }
}

/** The workflow passes the same names as a JSON variable only to execute. */
function fixtureInputs(): Record<string, unknown> {
  const raw = process.env.QARE_TARGET_FIXTURES
  if (!raw) return process.env
  try {
    const supplied: unknown = JSON.parse(raw)
    if (supplied && typeof supplied === 'object' && !Array.isArray(supplied)) return supplied as Record<string, unknown>
  } catch {
    // A malformed input supplies nothing. Never include its contents in the diagnostic.
  }
  return {}
}

/** Resolve only the selected role. Never add the values to a serializable profile or job. */
export function executionLogin(profile: QaProfile): { login?: LoginValues; problems?: FixtureProblems; values: string[] } {
  const role = profile.target?.login
  if (!role) return { login: profile.app?.login, values: [] }
  const source = fixtureInputs()
  const problems: FixtureProblems = {}
  const values: string[] = []
  const read = (field: FixtureField): string | undefined => {
    const spec = role[field]
    if (!spec) return undefined
    const { ref } = spec
    const value = validFixtureName(ref) && Object.hasOwn(source, ref) ? source[ref] : undefined
    if (typeof value !== 'string' || !value.trim()) {
      problems[field] = `execute has no value for target login fixture ${ref}`
      return undefined
    }
    values.push(value)
    if (field === 'apiToken' && /[\r\n\x00]/.test(value)) {
      problems[field] = `target login fixture ${ref} cannot be sent in a header`
      return undefined
    }
    return value
  }
  const login: LoginValues = {
    role: role.role,
    account: { identifier: role.identifier, password: read('password'), apiToken: read('apiToken'), apiHeader: role.apiHeader },
  }
  const secret = read('totp')
  if (role.totp && secret) {
    const { ref, digits, period, algorithm } = role.totp
    try {
      if (!decodeBase32(secret).length) throw new Error('empty')
      login.totp = { secret, digits, period, algorithm }
    } catch {
      problems.totp = `target login fixture ${ref} is not a usable second factor`
    }
  }
  const backup = read('backupCode')
  if (backup) login.backupCode = { value: backup }
  return { login, problems, values }
}

/** A missing fixture prevents the whole dependent criterion, including earlier setup actions. */
export function fixtureProblem(checks: JobCheck[], problems: FixtureProblems): string | undefined {
  for (const check of checks) {
    if (check.kind === 'http' && check.credential === 'login' && problems.apiToken) return problems.apiToken
    if (check.kind !== 'flow' && check.kind !== 'a11y') continue
    for (const { action } of check.actions ?? []) {
      if (action === 'backupCode' && problems.backupCode) return problems.backupCode
      if ((action === 'totp' || action === 'backupCode') && problems.totp) return problems.totp
      if (action === 'password' && problems.password) return problems.password
    }
  }
  return undefined
}
