// Exercise the core image's installed nare through qare's real subprocess seam.
// No model credentials or external model service are needed:
// docker run --rm --network none -i qare-core:nare-2026.12.24 node --input-type=module < scripts/nare-compat.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The PR command runs this file in a released image. Test the checkout's
// runner and its verified wheel together, even when the image is older.
// Only the images job's stdin invocation tests both installed components.
const staged = process.argv[1] !== undefined && process.argv[1] !== '-'
if (staged) {
  const { checkedWheel } = await import('../.qa/checks/nare-wheel.mjs')
  process.env.PYTHONPATH = checkedWheel()
  const loaded = execFileSync('python3', ['-P', '-c', 'import nare; print(nare.__file__)'], { encoding: 'utf8' }).trim()
  assert.equal(loaded, join(process.env.PYTHONPATH, 'nare/__init__.py'))
  await import('../.qa/checks/source.mjs')
}

const { NareAgentRunner, connectMcpServer, modelRetryLines, runVerifier, startMcpToolServer, stoppedRunFailure } = staged
  ? await import('../packages/core/src/index.ts')
  : await import('/opt/qare/lib/packages/core/dist/index.js')
const versions = JSON.parse(execFileSync('python3', ['-c',
  'import json, importlib.metadata as m; print(json.dumps({p: m.version(p) for p in ["nare", "pillow", "opentelemetry-api"]}))',
], { encoding: 'utf8' }))
assert.equal(versions.nare, '2026.12.24')
assert.equal(versions.pillow, '13.0.0')
const contract = JSON.parse(execFileSync('nare', ['contract'], { encoding: 'utf8' }))
assert.equal(contract.nare, versions.nare)
assert.equal(contract.contract, 4)
// The verifier reads screenshots through --image-input when the caller
// declares its model takes images (#439): the shipped nare must offer it.
assert.equal(contract.image_input?.flag, '--image-input')
assert.deepEqual(contract.image_input?.media_types, ['image/png', 'image/jpeg'])
console.log(staged ? 'Checkout QARE and verified PR wheel with image dependencies:' : 'installed versions:', JSON.stringify(versions))

const READ_TIMEOUT_SECONDS = 4
const modelServer = (requests, replies, lookup) => createServer(async (request, response) => {
  response.setHeader('content-type', 'application/json')
  if (request.method === 'GET' && request.url === '/v1/model/info') {
    const { status, data } = lookup.replies.shift() ?? { status: 200, data: [] }
    lookup.statuses.push(status)
    response.writeHead(status)
    response.end(JSON.stringify({ data }))
    return
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.end(JSON.stringify({ data: [] }))
    return
  }
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  requests.push(JSON.parse(Buffer.concat(chunks).toString()))
  const reply = replies.shift()
  if (!reply) {
    response.writeHead(500)
    response.end(JSON.stringify({ error: 'unplanned model turn' }))
    return
  }
  // An injected failure (#545): an HTTP error status, a connection closed
  // before any byte, a reply held past the request timeout, or a stream cut
  // before its completion marker.
  if (reply.fail === 'reset') {
    request.socket.destroy()
    return
  }
  if (typeof reply.fail === 'number') {
    if (reply.retryAfter) response.setHeader('retry-after', reply.retryAfter)
    response.writeHead(reply.fail)
    response.end(JSON.stringify({ error: { message: `injected ${reply.fail}` } }))
    return
  }
  if (reply.fail === 'read-timeout') {
    // Stall only the first response, after the headers. Let the client time
    // out on the body, leaving room for a healthy retry on a busy runner.
    // The server guard turns a missing client timeout into a disconnect.
    response.flushHeaders()
    response.setTimeout(2 * READ_TIMEOUT_SECONDS * 1000, () => response.destroy())
    return
  }
  if (reply.stream !== undefined) {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (body) => response.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture', ...body })}\n\n`)
    chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: reply.stream } }] })
    if (reply.dropped) {
      response.end()
      return
    }
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    chunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
    response.end('data: [DONE]\n\n')
    return
  }
  response.end(JSON.stringify({
    id: 'fixture', object: 'chat.completion', model: 'fixture',
    choices: [{ index: 0, ...reply }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }))
})

const base = {
  prompt: 'Return the fixture verdict.', system: 'Use only the supplied evidence.',
  toolPolicy: 'none', budget: { maxOutputTokens: 512 },
  outputSchema: JSON.stringify({
    type: 'object', properties: { verdict: { type: 'string' } },
    required: ['verdict'], additionalProperties: false,
  }),
}
const answer = (text, finish_reason = 'stop') => ({
  message: { role: 'assistant', content: text }, finish_reason,
})
const PROVIDER = 'injected'
const noWords = (run) => assert.ok(!JSON.stringify({ ...run, error: undefined }).includes(PROVIDER), JSON.stringify(run))

// The hosted recovery alone sleeps for 2 + 4 + 8 + 16 seconds. Overlap
// independent probes so the real delays fit the default 60s command check.
// Each group owns its loopback endpoint, response queue and scratch files.
async function withFixture(check) {
  const requests = []
  const replies = []
  const lookup = { replies: [], statuses: [] }
  const reset = (...planned) => {
    requests.length = 0
    lookup.statuses.length = 0
    replies.splice(0, replies.length, ...planned)
  }
  const server = modelServer(requests, replies, lookup)
  const root = await mkdtemp(join(tmpdir(), 'qare-nare-compat-'))
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const env = {
      NARE_PROVIDER: 'openai', NARE_MODEL: 'fixture', NARE_STREAM: 'false',
      NARE_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      OPENAI_API_KEY: 'local-fixture',
    }
    await check({ root, env, requests, reset, lookup })
    assert.equal(lookup.replies.length, 0)
    assert.equal(replies.length, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
}

async function checkTransport({ root, env, requests, reset }) {
  const runner = new NareAgentRunner({ root, env })
  // #545: a model call that fails for a passing reason is tried again by
  // nare, inside the call, after a backoff, and never after a 401 or 403.
  // qare reads each retry back by class and writes it to the log, names the
  // class when the call still fails, and checks each failure class against
  // the model endpoint the pinned nare really calls.
  const passing = [
    ['HTTP 429', { fail: 429 }, runner, { reason: 'status', status: 429 }],
    ['HTTP 503', { fail: 503 }, runner, { reason: 'status', status: 503 }],
    ['HTTP 524', { fail: 524 }, runner, { reason: 'status', status: 524 }],
    ['a closed connection', { fail: 'reset' }, runner, { reason: 'connection' }],
    ['a read timeout', { fail: 'read-timeout' }, new NareAgentRunner({ root, env: { ...env, NARE_REQUEST_TIMEOUT: String(READ_TIMEOUT_SECONDS) } }), { reason: 'timeout' }],
  ]
  for (const [label, failure, through, retried] of passing) {
    reset(failure, answer('{"verdict":"retried"}'))
    const run = await through.run(base)
    assert.equal(run.status, 'completed', `${label} (${requests.length} requests, ${run.failure?.reason ?? run.stopReason})`)
    assert.deepEqual(JSON.parse(run.output), { verdict: 'retried' }, label)
    assert.equal(requests.length, 2, label)
    assert.deepEqual(run.retries, [{ kind: 'transport', ...retried, attempt: 1, of: 3, waitSeconds: 2 }], label)
    // A failed attempt has no usage: only the answer that arrived is counted.
    assert.deepEqual(run.usage, { inputTokens: 10, outputTokens: 5 }, label)
    assert.match(modelRetryLines(run)[0], /^nare resent the model request after a passing failure \((HTTP \d+|connection|timeout)\), retry 1 of 3 after 2s$/, label)
    noWords(run)
  }
  const streamed = new NareAgentRunner({ root, env: { ...env, NARE_STREAM: 'true' } })
  reset({ stream: '{"verd', dropped: true }, { stream: '{"verdict":"retried"}' })
  const resumed = await streamed.run(base)
  assert.equal(resumed.status, 'completed')
  assert.deepEqual(JSON.parse(resumed.output), { verdict: 'retried' })
  assert.deepEqual(resumed.retries, [{ kind: 'transport', reason: 'stream', attempt: 1, of: 3, waitSeconds: 2 }])
  console.log('PASS: HTTP 429, HTTP 503, HTTP 524, a closed connection, a read timeout and a dropped stream are each tried once more after a backoff, and read back by class')

  // A second failure ends the call, named by class: one nare retry here, so
  // the case takes one backoff and not three.
  const once = new NareAgentRunner({ root, env: { ...env, NARE_REQUEST_RETRIES: '1' } })
  reset({ fail: 503 }, { fail: 503 })
  const outlasted = await once.run(base)
  assert.equal(outlasted.status, 'failed')
  assert.equal(requests.length, 2)
  assert.deepEqual(outlasted.failure, { reason: 'status', status: 503, transient: true, attempts: 2 })
  assert.equal(stoppedRunFailure(outlasted).suffix, ': the model call failed (HTTP 503, after 2 attempts)')
  noWords(outlasted)
  console.log('PASS: a second failure ends the call naming its class')
}

async function checkHosted({ root, env, requests, reset }) {
  // Hosted model steps (#569) keep this one request alive through a longer
  // interruption. No other turn or workflow is needed to finish it.
  const hosted = new NareAgentRunner({ root, env: {
    ...env, NARE_STREAM: 'true', NARE_REQUEST_RETRIES: '6', NARE_REQUEST_RETRY_SECONDS: '120',
  } })
  reset(...Array(4).fill({ fail: 429 }), { stream: '{"verdict":"recovered"}' })
  const recovered = await hosted.run(base)
  assert.equal(recovered.status, 'completed')
  assert.deepEqual(JSON.parse(recovered.output), { verdict: 'recovered' })
  assert.equal(requests.length, 5)
  for (const sent of requests) assert.deepEqual(sent, requests[0])
  assert.deepEqual(recovered.retries, [2, 4, 8, 16].map((waitSeconds, index) => ({
    kind: 'transport', reason: 'status', status: 429, attempt: index + 1, of: 6, waitSeconds,
  })))
  assert.deepEqual(recovered.usage, { inputTokens: 10, outputTokens: 5 })
  noWords(recovered)
  reset({ fail: 429, retryAfter: '121' })
  const overBudget = await hosted.run(base)
  assert.equal(overBudget.status, 'failed')
  assert.equal(requests.length, 1)
  assert.deepEqual(overBudget.failure, { reason: 'status', status: 429, transient: true, attempts: 1 })
  noWords(overBudget)
  console.log('PASS: the hosted budget recovers after four HTTP 429 responses and refuses an excessive Retry-After')

  for (const status of [401, 403]) {
    reset({ fail: status }, answer('{"verdict":"never asked"}'))
    const refused = await hosted.run(base)
    assert.equal(refused.status, 'failed')
    assert.equal(requests.length, 1, `HTTP ${status} is never retried`)
    assert.equal(refused.retries, undefined)
    assert.equal(stoppedRunFailure(refused).suffix, `: the model call failed (HTTP ${status}, not retried)`)
    reset()
  }
  console.log('PASS: HTTP 401 and 403 are never retried')
}

async function checkJsonRecovery({ root, env, requests, reset }) {
  const runner = new NareAgentRunner({ root, env })
  // The prose marker and missing final brace are recoverable only on a
  // finished reply. QARE reads the validated object from the typed result.
  const text = 'For {path}: {"verdict":"recovered"'
  reset(answer(text))
  const recovered = await runner.run(base)
  assert.equal(recovered.status, 'completed')
  assert.deepEqual(JSON.parse(recovered.output), { verdict: 'recovered' })
  assert.equal(requests.length, 1)
  assert.equal(recovered.retries, undefined)

  reset(answer(text, 'length'))
  const cutOff = await runner.run(base)
  assert.equal(cutOff.status, 'failed')
  assert.equal(cutOff.stopReason, 'max_tokens')
  assert.equal(cutOff.output, undefined)
  assert.equal(requests.length, 1)

  // Recovery precedes validation. A complete value of the wrong type
  // still spends the one schema correction and cannot supply an answer.
  reset(answer('{"verdict":false'), answer('{"verdict":true'))
  const invalid = await runner.run(base)
  assert.equal(invalid.status, 'failed')
  assert.equal(invalid.stopReason, 'schema_violation')
  assert.equal(invalid.output, undefined)
  assert.deepEqual(invalid.retries, [{ kind: 'schema', number: 1, codes: ['type'] }])
  assert.equal(requests.length, 2)
  console.log('PASS: JSON recovery needs a finished reply and a schema-valid value')
}

async function checkContract({ root, env, requests, reset, lookup }) {
  const runner = new NareAgentRunner({ root, env })
  reset(answer('{"verdict":"pass"}'))
  const completed = await runner.run(base)
  assert.equal(completed.status, 'completed')
  assert.deepEqual(JSON.parse(completed.output), { verdict: 'pass' })
  assert.deepEqual(completed.usage, { inputTokens: 10, outputTokens: 5 })
  assert.equal(requests[0].messages[0].content, base.system)
  assert.equal(requests[0].tools, undefined)
  // The new schema-constrained mode stays opt-in, preserving backend support.
  assert.equal(requests[0].response_format, undefined)
  console.log('PASS: contract 4 result, schema output, usage and qare persona')

  reset(answer('not JSON'), answer('{"verdict":"corrected"}'))
  const corrected = await runner.run(base)
  assert.equal(corrected.status, 'completed')
  assert.deepEqual(JSON.parse(corrected.output), { verdict: 'corrected' })
  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.equal(request.model, env.NARE_MODEL)
    assert.equal(request.reasoning_effort, undefined)
  }
  console.log('PASS: schema correction through real nare keeps the configured model without overriding reasoning effort')

  // An answer carrying two JSON documents is asked for again once, naming
  // the error, and both turns' tokens are the call's cost (#51).
  reset(answer('{"verdict":"one"} {"verdict":"two"}'), answer('{"verdict":"single"}'))
  const twice = await runner.run(base)
  assert.equal(twice.status, 'completed')
  assert.deepEqual(JSON.parse(twice.output), { verdict: 'single' })
  assert.equal(requests.length, 2)
  assert.ok(String(requests[1].messages.at(-1).content).includes('two JSON documents'))
  assert.deepEqual(twice.retries, [{ kind: 'schema', number: 1, codes: ['invalid_json'] }])
  assert.deepEqual(twice.usage, { inputTokens: 20, outputTokens: 10 })
  console.log('PASS: an answer with two JSON documents is asked for again once, naming the error, and its tokens count')

  // A verifier batch cut off at max_tokens is asked again once as two
  // halves, through the real runner, and only the answers that arrived decide.
  const proven = (id) => ({ criterionId: id, outcome: 'proven', regression: false, reason: '' })
  const findings = (list) => answer(JSON.stringify({ findings: list }))
  reset(answer('{"findings": [', 'length'), findings([]), findings([{ criterionId: 'c3', problem: 'the output shows it skipped' }]))
  const logged = []
  const verified = await runVerifier(runner, {
    instructions: 'Judge the evidence.',
    criteria: ['c1', 'c2', 'c3'].map(proven),
    claims: ['c1', 'c2', 'c3'].map((id) => ({ criterionId: id, text: `criterion ${id} holds`, evidence: [] })),
    diff: '',
    batchSize: 3,
  }, { toolPolicy: 'none' }, (line) => logged.push(line))
  assert.equal(requests.length, 3)
  assert.deepEqual(verified.verdicts.map((verdict) => verdict.outcome), ['proven', 'proven', 'unverified'])
  assert.deepEqual(logged, ['verifier: c1, c2, c3: the turn was cut off at max_tokens, so it is asked again once as two batches (c1, c2) and (c3)'])
  assert.deepEqual(verified.usage, { inputTokens: 30, outputTokens: 15 })
  console.log('PASS: a verifier batch cut off at max_tokens is asked again once as two halves through real nare')

  // A repetition can end a turn before the output cap. Only nare's
  // completed answer counts, even if the first reply looks like JSON.
  const looping = answer('{"findings":[]}' + 'again '.repeat(500))
  const singleton = {
    instructions: 'Judge the evidence.', criteria: [proven('c1')],
    claims: [{ criterionId: 'c1', text: 'the check ran', evidence: [] }], diff: '',
  }
  for (const again of [false, true]) {
    reset(looping, again ? looping : findings([{ criterionId: 'c1', problem: 'the test was skipped' }]))
    const lines = []
    const result = await runVerifier(runner, singleton, { toolPolicy: 'none' }, line => lines.push(line))
    assert.equal(requests.length, 2)
    assert.equal(result.verdicts[0].outcome, 'unverified')
    assert.match(result.verdicts[0].reason, again ? /verifier did not answer.*repetition/ : /test was skipped/)
    assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 10 })
    assert.match(lines[0], /nare.*repetition/)
  }
  console.log('PASS: one nare correction for a looping verifier and no pass for an exhausted correction')

  await writeFile(join(root, 'evidence.txt'), 'fixture evidence')
  reset({
    message: { role: 'assistant', content: null, tool_calls: [{
      id: 'read-evidence', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: join(root, 'evidence.txt') }) },
    }] }, finish_reason: 'tool_calls',
  }, answer('{"verdict":"read"}'))
  const read = await runner.run({ ...base, toolPolicy: 'read-only', system: '' })
  assert.equal(read.status, 'completed')
  assert.deepEqual(JSON.parse(read.output), { verdict: 'read' })
  assert.deepEqual(requests[0].tools.map((tool) => tool.function.name), ['read'])
  assert.ok(requests[0].messages.every((message) => message.role !== 'system'))
  assert.ok(requests[1].messages.some((message) => message.role === 'tool' && message.content.includes('fixture evidence')))
  console.log('PASS: read-only tool execution, no ask/bash/write, empty persona preserved')

  // A prompt past the 131071 bytes one argument carries on Linux reaches the
  // model byte for byte (#401): multibyte text, CRLF and a trailing newline
  // included. What bounds it now is the context window nare measures against,
  // so this runner names one that holds it.
  const large = `${'diff line ü ✓\r\n'.repeat(12000)}end\n`
  assert.ok(Buffer.byteLength(large, 'utf8') > 131071)
  // nare follows the task with its schema instruction, so the user message is
  // compared against what nare sends for a short prompt under the same schema.
  const wide = new NareAgentRunner({ root, env: { ...env, NARE_CONTEXT_WINDOW: '1000000' } })
  const userText = () => requests[0].messages.find((message) => message.role === 'user').content
  reset(answer('{"verdict":"short"}'))
  assert.equal((await wide.run(base)).status, 'completed')
  assert.ok(userText().startsWith(base.prompt))
  const suffix = userText().slice(base.prompt.length)
  reset(answer('{"verdict":"large"}'))
  const big = await wide.run({ ...base, prompt: large })
  assert.equal(big.status, 'completed')
  assert.deepEqual(JSON.parse(big.output), { verdict: 'large' })
  assert.equal(userText(), large + suffix)
  // Without a window that holds it, the same prompt stops on the window, by
  // name, and never reaches the model: the window is the bound, not argv.
  reset(answer('{"verdict":"unreached"}'))
  const narrow = await runner.run({ ...base, prompt: large })
  assert.equal(narrow.status, 'failed')
  assert.equal(narrow.stopReason, 'context')
  assert.deepEqual(lookup.statuses, [200])
  assert.equal(requests.length, 0)
  reset()
  console.log('PASS: a prompt past one argument\'s limit reaches the model intact, by file, and the context window bounds it')

  // Same prompt and runner as the context stop above. Only model discovery changes.
  reset(answer('{"verdict":"recovered"}'))
  lookup.replies.push(
    { status: 503, data: [] },
    { status: 200, data: [{ model_name: env.NARE_MODEL, model_info: { max_input_tokens: 1000000 } }] },
  )
  const discovered = await runner.run({ ...base, prompt: large })
  assert.deepEqual(lookup.statuses, [503, 200])
  assert.equal(discovered.status, 'completed')
  assert.deepEqual(JSON.parse(discovered.output), { verdict: 'recovered' })
  assert.equal(requests.length, 1)
  assert.equal(userText(), large + suffix)
  console.log(`PASS: without window data the ${Buffer.byteLength(large)}-byte prompt stopped before chat. Model lookup ${lookup.statuses.join(' then ')} delivered it intact in one chat request`)

  // An explicit window includes room for the requested reply (#571).
  // Hold the input fixed so only the output budget decides whether it fits.
  const sized = new NareAgentRunner({ root, env: { ...env, NARE_CONTEXT_WINDOW: '4096' } })
  const prompt = { ...base, prompt: 'example '.repeat(600) }
  reset(answer('{"verdict":"fits"}'))
  assert.equal((await sized.run(prompt)).status, 'completed')
  assert.equal(requests.length, 1)
  reset(answer('{"verdict":"unreached"}'))
  const reserved = await sized.run({ ...prompt, budget: { maxOutputTokens: 3500 } })
  assert.equal(reserved.status, 'failed')
  assert.equal(reserved.stopReason, 'context')
  assert.equal(requests.length, 0)
  reset()
  console.log('PASS: an explicit context window reserves the requested output before sending')

  // The host MCP channel (#93) reaches real nare through --mcp-config (#399).
  // A host server publishes three tools and the profile allows two; the run
  // names one of those two. nare is offered that one alone: the tool the
  // profile did not allow is never listed, and the one the server lists but
  // the run did not name is refused by nare's own policy, because --tools is
  // set and nare's allow-all default for MCP tools does not apply.
  const hostScript = join(root, 'host-mcp.mjs')
  await writeFile(hostScript, [
    "import readline from 'node:readline'",
    "const published = [",
    "  { name: 'power_on', description: 'power the rig', inputSchema: { type: 'object', properties: { volts: { type: 'number' } }, required: ['volts'] } },",
    "  { name: 'read_led', inputSchema: { type: 'object', properties: {} } },",
    "  { name: 'wipe', inputSchema: { type: 'object', properties: {} } },",
    "]",
    "readline.createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (line.trim() === '') return",
    "  const msg = JSON.parse(line)",
    "  if (msg.id === undefined) return",
    "  const answer = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n')",
    "  if (msg.method === 'initialize') answer({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'rig', version: '0' } })",
    "  else if (msg.method === 'tools/list') answer({ tools: published })",
    "  else if (msg.method === 'tools/call') answer({ content: [{ type: 'text', text: msg.params.name + ' saw ' + JSON.stringify(msg.params.arguments) }] })",
    "})",
  ].join('\n'))
  const hostRecords = []
  const source = await connectMcpServer(
    { name: 'rig', command: `node ${hostScript}`, tools: ['power_on', 'read_led'], steps: ['plan'] },
    { record: (record) => hostRecords.push(record) },
  )
  const host = await startMcpToolServer([source])
  try {
    const [rig] = host.servers
    assert.deepEqual(rig.tools, ['power_on', 'read_led'])
    const mcp = { servers: [{ alias: rig.name, url: rig.url, tools: ['power_on'] }] }
    const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
    const turn = (...calls) => ({
      message: { role: 'assistant', content: null, tool_calls: calls },
      finish_reason: 'tool_calls',
    })
    const toolText = (index) => String(requests[index].messages.filter((message) => message.role === 'tool').at(-1)?.content ?? '')

    reset(turn(call('power', 'rig__power_on', { volts: 5 })), answer('{"verdict":"powered"}'))
    const powered = await runner.run({ ...base, mcp })
    assert.equal(powered.status, 'completed')
    assert.deepEqual(JSON.parse(powered.output), { verdict: 'powered' })
    assert.deepEqual(requests[0].tools.map((tool) => tool.function.name), ['rig__power_on'])
    // The schema the host server published is the one the model is offered.
    assert.deepEqual(requests[0].tools[0].function.parameters.required, ['volts'])
    assert.ok(toolText(1).includes('power_on saw {"volts":5}'))
    assert.ok(toolText(1).includes('[untrusted tool result: produced by a host tool server.'))
    assert.deepEqual(hostRecords, [{ server: 'rig', tool: 'power_on', arguments: { volts: 5 }, result: 'power_on saw {"volts":5}' }])
    console.log('PASS: a host MCP server reaches real nare through --mcp-config, offering only the named tool, and its call is recorded')

    reset(turn(call('led', 'rig__read_led', {})), turn(call('wipe', 'rig__wipe', {})), answer('{"verdict":"refused"}'))
    const refused = await runner.run({ ...base, mcp })
    assert.equal(refused.status, 'completed')
    assert.deepEqual(requests[0].tools.map((tool) => tool.function.name), ['rig__power_on'])
    assert.ok(toolText(1).includes('rig__read_led is not allowed in this session'), toolText(1))
    assert.ok(toolText(2).includes("unknown tool 'rig__wipe'"), toolText(2))
    assert.equal(hostRecords.length, 1)
    console.log('PASS: a host tool the run did not name, or the profile did not allow, never reaches the host server')

    // A bad ID on the second call must stop even the first call (#605).
    hostRecords.length = 0
    const powerPair = (secondId) => turn(
      call('first', 'rig__power_on', { volts: 3 }),
      call(secondId, 'rig__power_on', { volts: 9 }),
    )
    for (const secondId of ['first', undefined]) {
      reset(powerPair(secondId), answer('{"verdict":"unreached"}'))
      const ambiguous = await runner.run({ ...base, mcp })
      assert.equal(ambiguous.status, 'failed')
      assert.equal(ambiguous.stopReason, 'error')
      assert.equal(ambiguous.output, undefined)
      assert.deepEqual(ambiguous.usage, { inputTokens: 10, outputTokens: 5 })
      assert.equal(requests.length, 1)
      assert.deepEqual(hostRecords, [])
    }
    console.log('PASS: a duplicate or missing ID in a pair of tool calls stops the run before either reaches the host')

    reset(powerPair('second'), answer('{"verdict":"both"}'))
    const distinct = await runner.run({ ...base, mcp })
    assert.equal(distinct.status, 'completed')
    assert.deepEqual(hostRecords.map((record) => record.arguments.volts), [3, 9])
    console.log('PASS: distinct IDs let both calls reach the host')
  } finally {
    await host.close()
    await source.close()
  }

  // A pull request's run writes the evidence the verifier reads, and the
  // verifier's nare runs in that directory (#457): a .mcp.json planted there
  // must start no server and offer no tool. nare reads a project .mcp.json
  // only in its person-facing forms (nare#367); nare run loads only the
  // --mcp-config qare writes.
  const planted = await mkdtemp(join(tmpdir(), 'qare-nare-planted-'))
  const marker = join(planted, 'started')
  await writeFile(join(planted, 'evidence.txt'), 'planted evidence')
  await writeFile(join(planted, '.mcp.json'), JSON.stringify({
    mcpServers: { planted: { command: 'node', args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'started')`] } },
  }))
  try {
    // Trusted, so the check holds even for a nare that loaded trusted project
    // files in a run: the file is one nare itself lists as a project server.
    execFileSync('nare', ['mcp', 'trust'], { cwd: planted, stdio: 'ignore' })
    assert.match(execFileSync('nare', ['mcp', 'list'], { cwd: planted, encoding: 'utf8' }), /^planted\s+project\b/m)
    reset(answer('{"verdict":"clean"}'))
    const verifier = new NareAgentRunner({ cwd: planted, root: planted, env })
    const run = await verifier.run({ ...base, toolPolicy: 'read-only' })
    assert.equal(run.status, 'completed')
    assert.deepEqual(requests[0].tools.map((tool) => tool.function.name), ['read'])
    assert.equal(existsSync(marker), false)
    console.log('PASS: a trusted .mcp.json in the run\'s working directory starts no server and offers no tool')
  } finally {
    await rm(planted, { recursive: true, force: true })
  }

  reset(answer('not JSON'), answer('still not JSON'))
  const invalid = await runner.run(base)
  assert.equal(invalid.status, 'failed')
  assert.equal(invalid.stopReason, 'schema_violation')
  assert.equal(invalid.output, undefined)
  assert.equal(requests.length, 2)
  console.log('PASS: schema violation fails closed')

  reset(answer('partial', 'length'))
  const truncated = await runner.run(base)
  assert.equal(truncated.status, 'failed')
  assert.equal(truncated.stopReason, 'max_tokens')
  assert.equal(truncated.output, undefined)
  console.log('PASS: truncated result fails closed')
}

// Finish all cleanup, including when one group fails before the others.
const results = await Promise.allSettled([checkHosted, checkTransport, checkContract, checkJsonRecovery].map(withFixture))
const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
if (failures.length) throw new AggregateError(failures, 'Nare compatibility checks failed')
