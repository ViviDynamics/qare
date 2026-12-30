// In-memory test service. A reservation and its messages disappear together.
export function createCatcher(clock = () => new Date().toISOString()) {
  const leases = new Map()
  let sequence = 0
  const error = status => Response.json({ error: status }, { status })
  const phone = /^\+[1-9][0-9]{6,14}$/
  return async (input, { method = 'GET', body } = {}) => {
    const { pathname, searchParams } = new URL(input)
    if (method === 'POST' && pathname === '/leases') {
      let claim
      try { claim = JSON.parse(body) } catch { return error(400) }
      const { runId, first, last, candidate } = claim ?? {}
      if (typeof runId !== 'string' || !runId || ![first, last, candidate].every(n => typeof n === 'string' && phone.test(n) && n.length === first.length)
        || candidate < first || candidate > last || Number(last) - Number(first) >= 10000) return error(400)
      const count = Number(last) - Number(first) + 1
      // No await between finding and reserving a free number.
      for (let i = 0; i < count; i++) {
        const number = '+' + (Number(first) + (Number(candidate) - Number(first) + i) % count)
        if (leases.has(number)) continue
        leases.set(number, { runId, messages: [] })
        return Response.json({ runId, number }, { status: 201 })
      }
      return error(409)
    }
    // The Messages endpoint accepts the form sent by a messaging client.
    if (method === 'POST' && /^\/2010-04-01\/Accounts\/[^/]+\/Messages\.json$/.test(pathname)) {
      const fields = new URLSearchParams(body)
      const to = fields.get('To')
      const text = fields.get('Body')
      const lease = leases.get(to)
      if (!text || !lease) return error(400)
      lease.messages.push({ to, body: text, received_at: clock() })
      return Response.json({ sid: 'SM' + String(++sequence).padStart(32, '0'), status: 'queued', to }, { status: 201 })
    }
    const number = searchParams.get('number')
    const runId = searchParams.get('runId')
    const lease = leases.get(number)
    if (!lease || runId !== lease.runId) return error(404)
    if (method === 'GET' && pathname === '/messages') {
      const after = Date.parse(searchParams.get('after'))
      if (!Number.isFinite(after)) return error(400)
      return Response.json({ runId, messages: lease.messages.filter(m => Date.parse(m.received_at) > after) })
    }
    if (method === 'DELETE' && pathname === '/leases') {
      leases.delete(number)
      return Response.json({ runId, number, deleted: lease.messages.length })
    }
    return error(404)
  }
}
