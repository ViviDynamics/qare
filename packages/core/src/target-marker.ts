/** Deployment identifiers can reach a comment. Compare without coercion or trimming. */
export function isTargetMarker(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)
}
