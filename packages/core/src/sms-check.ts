/** The run chooses the recipient. A check supplies only a body match and how to use its contents. */
export interface SmsCheck {
  kind: 'sms'
  name: string
  body: string
  timeoutMs?: number
  singleUse?: boolean
  code?: { pattern?: string }
}

export function parseSmsCheck(
  value: Record<string, unknown>, base: string, fail: (field: string, reason: string) => never, planned = false,
): SmsCheck {
  for (const key of Object.keys(value)) {
    if (planned && key === 'inferred') continue
    if (!['kind', 'name', 'body', 'timeoutMs', 'singleUse', 'code'].includes(key))
      fail(base + '.' + key, 'unexpected SMS field. Only the number reserved for this run can receive a text')
  }
  const { name, body, timeoutMs, singleUse, code } = value
  if (typeof name !== 'string' || !name.trim() || /[.{}]/.test(name)) fail(base + '.name', 'give the SMS check a name without dots or braces')
  if (typeof body !== 'string' || !body.trim()) fail(base + '.body', 'give the SMS check a non-empty substring to wait for')
  const parsed: SmsCheck = { kind: 'sms', name, body }
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
      fail(base + '.timeoutMs', 'expected a positive timeout in milliseconds')
    parsed.timeoutMs = timeoutMs
  }
  if (singleUse !== undefined) {
    if (typeof singleUse !== 'boolean') fail(base + '.singleUse', 'singleUse must be a boolean')
    parsed.singleUse = singleUse
  }
  if (code !== undefined) {
    if (!code || typeof code !== 'object' || Array.isArray(code) || Object.keys(code).some(key => key !== 'pattern'))
      fail(base + '.code', 'expected an object with an optional code pattern')
    const pattern = 'pattern' in code ? code.pattern : undefined
    if (pattern !== undefined) {
      if (typeof pattern !== 'string' || !pattern.trim()) fail(base + '.code.pattern', 'expected a non-empty pattern')
      try { new RegExp(pattern) } catch { fail(base + '.code.pattern', 'invalid code pattern') }
    }
    parsed.code = pattern === undefined ? {} : { pattern }
  }
  return parsed
}
