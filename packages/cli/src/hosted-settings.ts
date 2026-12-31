import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import {
  exportOrganizationPolicy, repositoryIdentity, resolveOrganizationPolicy, SETTING_NAMES, settingInteger,
  type OrganizationSettings, type SettingName,
} from '@qare/core'

const sha256 = (input: string) => createHash('sha256').update(input).digest('hex')
const stages = {
  plan: ['plan-batch-size', 'plan-concurrency', 'max-output-tokens'],
  judge: ['verify-batch-size', 'max-output-tokens'],
} as const
type Stage = keyof typeof stages

function lockFor(repository: string, projection: string): string {
  // Git's blob ID addresses the download. The independent, repository-bound
  // digest authenticates it against the pin on the trusted revision.
  const blob = createHash('sha1').update(`blob ${Buffer.byteLength(projection)}\0${projection}`).digest('hex')
  return `qare-v1 ${blob} ${sha256('qare-v1\0' + repository + '\0' + projection)}`
}

async function exportPolicy(args: string[]) {
  const flags = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!
    const value = args[i + 1]
    if (!['--repository', '--org-config', '--project-config'].includes(flag) || flags.has(flag) || !value?.trim() || value.startsWith('--'))
      throw new Error('expected --repository, --org-config and optionally --project-config, each once')
    flags.set(flag, value)
  }
  const repo = flags.get('--repository')
  const path = flags.get('--org-config')
  const project = flags.get('--project-config')
  if (!repo || !path) throw new Error('config export needs --org-config and --repository')
  const repository = repositoryIdentity(repo)
  const projection = exportOrganizationPolicy({
    repository, catalog: await readFile(path, 'utf8'), project: project ? await readFile(project, 'utf8') : undefined,
  })
  return { projection, lock: lockFor(repository, projection) }
}

function required(key: string, pattern: RegExp): string {
  const value = process.env[key]
  if (!value || !pattern.test(value)) throw new Error(`missing or invalid ${key} for QARE policy`)
  return value
}

function binding(repository: string) {
  const id = /^[1-9][0-9]*$/
  const revision = /^[a-f0-9]{40}$/
  return sha256(JSON.stringify({
    product: 'qare', version: 1, repository, repositoryId: required('GITHUB_REPOSITORY_ID', id),
    run: required('GITHUB_RUN_ID', id), attempt: required('GITHUB_RUN_ATTEMPT', id),
    event: required('GITHUB_EVENT_NAME', /^(pull_request|push|schedule|workflow_dispatch)$/),
    revision: required('GITHUB_SHA', revision), workflow: required('GITHUB_WORKFLOW_SHA', revision),
    base: required('BASE_SHA', revision), head: required('HEAD_SHA', revision),
    image: required('IMAGE_REF', /^ghcr\.io\/vividynamics\/qare-core@sha256:[0-9a-f]{64}$/),
  }))
}

function seal(input: string, repository: string, context: string) {
  if (process.env.POLICY_LOCK !== lockFor(repository, input)) throw new Error('QARE policy does not match the reviewed repository pin')
  const overrides: Partial<Record<SettingName, number>> = {}
  for (const name of SETTING_NAMES) {
    const value = process.env['CALLER_' + name.toUpperCase().replaceAll('-', '_')]
    if (value !== undefined && value !== '') overrides[name] = settingInteger(value, name)
  }
  const { settings, sources, ceilings, digest } = resolveOrganizationPolicy(input, { repository, overrides })
  const forStage = (stage: Stage) => {
    const pick = (values: OrganizationSettings['ceilings']) =>
      Object.fromEntries(stages[stage].map(name => [name, values[name]]))
    const snapshot = JSON.stringify({ stage, context, digest, settings: pick(settings), ceilings: pick(ceilings) })
    return { snapshot, digest: sha256(snapshot) }
  }
  return { plan: forStage('plan'), judge: forStage('judge'), record: { settings, sources, ceilings, digest } }
}

function verify(input: string, stage: Stage, context: string) {
  if (required('POLICY_DIGEST', /^[0-9a-f]{64}$/) !== sha256(input))
    throw new Error('QARE settings snapshot does not match collection')
  const record = JSON.parse(input)
  if (record.stage !== stage || record.context !== context || !/^sha256:[0-9a-f]{64}$/.test(record.digest))
    throw new Error('QARE settings are for a different stage or run')
  const result: Partial<Record<SettingName, number>> = {}
  for (const key of stages[stage]) {
    const value = record.settings[key]
    const ceiling = record.ceilings[key]
    if (!Number.isSafeInteger(value) || value < 1 ||
        (ceiling !== undefined && (!Number.isSafeInteger(ceiling) || value > ceiling)))
      throw new Error(`invalid ${key} in QARE settings snapshot`)
    result[key] = value
  }
  return result
}

// The workflow gives the offline CLI one bounded object over stdin. A stage
// needs only its own artifact and the digest from collect, never the catalog.
export async function hostedSettings(args: string[], stdin: Readable): Promise<string> {
  if (args[0] === 'export') return JSON.stringify(await exportPolicy(args.slice(1)))
  const [command, stage] = args
  const planOrJudge = stage === 'plan' || stage === 'judge'
  if (!(command === 'seal' && (args.length === 1 || (args.length === 2 && stage === '--actions'))) &&
      !(command === 'verify' && args.length === 2 && planOrJudge))
    throw new Error('expected config show, export, seal or verify <plan|judge>')
  const repository = repositoryIdentity(process.env.GITHUB_REPOSITORY ?? '')
  const context = binding(repository)
  let input = ''
  for await (const chunk of stdin.setEncoding('utf8')) {
    input += chunk
    if (input.length > 8192) throw new Error('oversized QARE settings')
  }
  if (planOrJudge) return JSON.stringify(verify(input, stage, context))
  const data = seal(input, repository, context)
  if (stage !== '--actions') return JSON.stringify(data)
  const options = { flag: 'wx', mode: 0o600 }
  if (process.env.GITHUB_EVENT_NAME === 'pull_request') await writeFile('plan.snapshot', data.plan.snapshot, options)
  await writeFile('judge.snapshot', data.judge.snapshot, options)
  await writeFile('record.md', '### QARE model settings\n\n```json\n' + JSON.stringify(data.record, null, 2) + '\n```\n', options)
  return `plan-digest=${data.plan.digest}\njudge-digest=${data.judge.digest}`
}
