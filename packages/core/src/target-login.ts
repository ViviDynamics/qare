/** References are limited to intentionally public, disposable QA inputs (ADR-0015). */
export function validFixtureName(name: unknown): name is string {
  return typeof name === 'string' && /^QARE_FIXTURE_[A-Z][A-Z0-9_]{0,95}$/.test(name)
}

export function requireExecute(step: unknown, field: string, fail: (field: string, message: string) => never): void {
  if (step === undefined || step === 'execute') return
  const label = typeof step === 'string' && /^[a-z_-]{1,32}$/.test(step) ? step : 'unknown'
  fail(`${field}.step`, `the ${label} step cannot read a target login fixture. Only execute can read it`)
}
