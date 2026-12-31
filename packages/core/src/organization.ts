import { createHash } from 'node:crypto'
import { isMap, isScalar, parseDocument } from 'yaml'
import { DEFAULT_PLAN_BATCH_SIZE, DEFAULT_PLAN_CONCURRENCY, PLAN_BATCH_SIZE_ENV, PLAN_CONCURRENCY_ENV } from './plan-step.js'
import { DEFAULT_VERIFY_BATCH_SIZE, VERIFY_BATCH_SIZE_ENV } from './judge.js'
import { DEFAULT_MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS_ENV } from './runner.js'

// These controls allocate model capacity. No application profile fields, tool
// permissions, model routes or criteria enter this schema.
const builtin = {
  'plan-batch-size': DEFAULT_PLAN_BATCH_SIZE,
  'plan-concurrency': DEFAULT_PLAN_CONCURRENCY,
  'verify-batch-size': DEFAULT_VERIFY_BATCH_SIZE,
  'max-output-tokens': DEFAULT_MAX_OUTPUT_TOKENS,
}
export type SettingName = keyof typeof builtin
export const SETTING_NAMES = Object.freeze(Object.keys(builtin) as SettingName[])
const variables: Record<SettingName, string> = {
  'plan-batch-size': PLAN_BATCH_SIZE_ENV,
  'plan-concurrency': PLAN_CONCURRENCY_ENV,
  'verify-batch-size': VERIFY_BATCH_SIZE_ENV,
  'max-output-tokens': MAX_OUTPUT_TOKENS_ENV,
}
type Layer = Partial<Record<SettingName, number>>
type Source = 'builtin' | 'shared' | 'organization' | 'repository' | 'project' | 'environment' | 'override'

export interface OrganizationSettings {
  readonly product: 'qare'
  readonly version: 1
  readonly repository: string
  readonly settings: Readonly<Record<SettingName, number>>
  readonly sources: Readonly<Record<SettingName, Source>>
  readonly ceilings: Readonly<Layer>
  readonly digest: string
}

export interface OrganizationInputs {
  /** Contents supplied by a trusted launcher, never discovered in the checkout. */
  catalog: string
  repository: string
  project?: string
  environment?: Readonly<Record<string, string | undefined>>
  overrides?: Readonly<Layer>
  expectedDigest?: string
}

// Keep mapping keys as strings (including all-digit repository names). Inspect
// YAML nodes directly so aliases, tags, coercion and duplicate keys cannot add
// a layer. Do not echo source snippets into the log.
function document(source: string, name: string): unknown {
  const doc = parseDocument(source, { prettyErrors: false, stringKeys: true, intAsBigInt: true })
  const error = doc.errors[0] ?? doc.warnings[0]
  if (error) throw new Error(`invalid ${name} YAML (${error.code})`)
  return doc.contents
}

function mapping(node: unknown, path: string, fields?: readonly string[]): Map<string, unknown> {
  if (!isMap(node) || node.tag || node.anchor) throw new Error(`${path} must be a mapping`)
  const result = new Map<string, unknown>()
  for (const { key, value } of node.items) {
    if (!isScalar(key) || typeof key.value !== 'string' || key.tag || key.anchor)
      throw new Error(`${path} needs string keys`)
    if (fields && !fields.includes(key.value)) throw new Error(`unknown field ${path}.${key.value}`)
    result.set(key.value, value)
  }
  return result
}

function integer(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive safe integer`)
  return value
}

export function settingInteger(value: string, name: string): number {
  return integer(/^[1-9]\d*$/.test(value) ? Number(value) : undefined, name)
}

function layer(node: unknown, path: string): Layer {
  const values = mapping(node, path, SETTING_NAMES)
  const result: Layer = {}
  // Fixed field order is also the canonical order for the input digest.
  for (const name of SETTING_NAMES) {
    if (!values.has(name)) continue
    const value = values.get(name)
    if (!isScalar(value) || value.tag || value.anchor || typeof value.value !== 'bigint')
      throw new Error(`${path}.${name} must be a positive safe integer`)
    result[name] = settingInteger(value.source ?? '', `${path}.${name}`)
  }
  return result
}

function defaultsOf(map: Map<string, unknown>, path: string): { defaults: Layer; ceilings: Layer } {
  const defaults = map.has('defaults') ? layer(map.get('defaults'), `${path}.defaults`) : {}
  if (!map.has('policy')) return { defaults, ceilings: {} }
  const policy = mapping(map.get('policy'), `${path}.policy`, ['ceilings'])
  return { defaults, ceilings: layer(policy.get('ceilings'), `${path}.policy.ceilings`) }
}

function normalized(name: string, kind: 'owner' | 'repository'): string {
  const valid = kind === 'owner' ? /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/ : /^[A-Za-z0-9_.-]+$/
  if (!valid.test(name) || name === '.' || name === '..') throw new Error(`invalid GitHub ${kind} name`)
  return name.toLowerCase()
}

export function repositoryIdentity(value: string): string {
  const [owner, repo, extra] = value.split('/')
  if (!owner || !repo || extra !== undefined) throw new Error('repository must be OWNER/REPO')
  return normalized(owner, 'owner') + '/' + normalized(repo, 'repository')
}

function named<T>(node: unknown, kind: 'owner' | 'repository', read: (value: unknown, name: string) => T): Map<string, T> {
  const entries = new Map<string, T>()
  for (const [key, value] of mapping(node, kind === 'owner' ? 'organizations' : 'repositories')) {
    const name = normalized(key, kind)
    if (entries.has(name)) throw new Error(`duplicate ${kind} name ${name} (case insensitive)`)
    entries.set(name, read(value, name))
  }
  return entries
}

function catalogFor(source: string, repository: string) {
  const root = mapping(document(source, 'catalog'), 'catalog', ['product', 'version', 'defaults', 'policy', 'organizations'])
  const product = root.get('product')
  const version = root.get('version')
  if (!isScalar(product) || product.tag || product.anchor || product.value !== 'qare') throw new Error('catalog product must be qare')
  if (!isScalar(version) || version.tag || version.anchor || version.value !== 1n || version.source !== '1')
    throw new Error('catalog version must be 1')
  const shared = defaultsOf(root, 'shared')
  const organizations = named(root.get('organizations'), 'owner', (value, owner) => {
    const org = mapping(value, owner, ['defaults', 'policy', 'repositories'])
    const repositories = named(org.get('repositories'), 'repository', (repo, name) => layer(repo, owner + '/' + name))
    return { ...defaultsOf(org, owner), repositories }
  })
  const [owner, name] = repository.split('/')
  const org = organizations.get(owner!)
  const entry = org?.repositories.get(name!)
  if (!org || !entry) throw new Error(`unlisted repository ${repository}`)
  return { shared, organization: { defaults: org.defaults, ceilings: org.ceilings }, entry }
}

type Selection = Pick<OrganizationInputs, 'catalog' | 'repository' | 'project'>
function select(inputs: Selection) {
  const repository = repositoryIdentity(inputs.repository)
  const selected = catalogFor(inputs.catalog, repository)
  const project = inputs.project === undefined ? undefined : layer(document(inputs.project, 'project'), 'project')
  return { ...selected, project }
}

// A projection has no selector. The operator selects once, then the reviewed
// lock binds these exact bytes to the intended repository. Keep the two
// ceiling layers separate even if only one of them currently constrains a value.
function encode(selected: ReturnType<typeof select>): string {
  const scope = ({ defaults, ceilings }: typeof selected.shared) => ({ defaults, policy: { ceilings } })
  return JSON.stringify({
    product: 'qare', version: 1, shared: scope(selected.shared), organization: scope(selected.organization),
    repository: selected.entry, project: selected.project,
  }) + '\n'
}

export function exportOrganizationPolicy(inputs: Selection): string {
  const selected = select(inputs)
  resolveSelected({ repository: inputs.repository }, selected)
  return encode(selected)
}

type Runtime = Omit<OrganizationInputs, 'catalog' | 'project'>
export function resolveOrganizationPolicy(projection: string, inputs: Runtime): OrganizationSettings {
  const root = mapping(document(projection, 'policy'), 'policy', ['product', 'version', 'shared', 'organization', 'repository', 'project'])
  const readScope = (key: string) => defaultsOf(mapping(root.get(key), key, ['defaults', 'policy']), key)
  const selected = {
    shared: readScope('shared'), organization: readScope('organization'),
    entry: layer(root.get('repository'), 'repository'),
    project: root.has('project') ? layer(root.get('project'), 'project') : undefined,
  }
  if (encode(selected) !== projection) throw new Error('expected a canonical QARE v1 policy')
  return resolveSelected(inputs, selected)
}

/** Resolve once per repository. Only the four named environment inputs are read. */
export function resolveOrganizationSettings(inputs: OrganizationInputs): OrganizationSettings {
  return resolveSelected(inputs, select(inputs))
}

function resolveSelected(inputs: Runtime, { shared, organization, entry, project }: ReturnType<typeof select>): OrganizationSettings {
  const repository = repositoryIdentity(inputs.repository)
  const environment: Layer = {}
  const override: Layer = {}
  const overrides = inputs.overrides ?? {}
  for (const key of Object.keys(overrides))
    if (!Object.hasOwn(builtin, key)) throw new Error(`unknown field overrides.${key}`)
  for (const name of SETTING_NAMES) {
    const variable = variables[name]
    const raw = inputs.environment?.[variable]
    if (raw !== undefined) environment[name] = settingInteger(raw, variable)
    if (Object.hasOwn(overrides, name)) override[name] = integer(overrides[name], name)
  }

  const layers = { builtin, shared: shared.defaults, organization: organization.defaults, repository: entry, project, environment, override }
  const settings = { ...builtin }
  const sources = {} as Record<SettingName, Source>
  const ceilings: Layer = {}
  for (const name of SETTING_NAMES) {
    for (const [source, values] of Object.entries(layers)) {
      const value = values?.[name]
      if (value === undefined) continue
      settings[name] = value
      sources[name] = source as Source
    }
    for (const policy of [shared.ceilings, organization.ceilings]) {
      const cap = policy[name]
      if (cap === undefined) continue
      if (settings[name] > cap) throw new Error(`${name} from ${sources[name]} exceeds ceiling ${cap}`)
      ceilings[name] = Math.min(ceilings[name] ?? cap, cap)
    }
  }
  const identity = { product: 'qare', version: 1, repository } as const
  const selected = { ...identity, layers, shared: shared.ceilings, organization: organization.ceilings }
  const digest = 'sha256:' + createHash('sha256').update(JSON.stringify(selected)).digest('hex')
  if (inputs.expectedDigest !== undefined && inputs.expectedDigest !== digest)
    throw new Error('QARE settings digest does not match the expected digest')
  return Object.freeze({
    ...identity, settings: Object.freeze(settings), sources: Object.freeze(sources), ceilings: Object.freeze(ceilings), digest,
  })
}
