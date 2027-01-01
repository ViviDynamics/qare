import { createHash } from 'node:crypto'
import { link, lstat, open, readFile, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  repositoryIdentity, resolveOrganizationSettings, SETTING_NAMES, settingInteger,
  type OrganizationSettings, type SettingName,
} from '@qare/core'

const valueFlags = {
  config: [],
  check: ['--target-name', '--expected-dataset', '--file', '--profile', '--repo', '--evidence', '--nare', '--runner', '--id'],
  plan: ['--criteria', '--issue', '--diff', '--out', '--suites', '--nare', '--flow-actions', '--pr-profile', '--profile', '--explore', '--target-name'],
  judge: ['--execute-result', '--result', '--outDir', '--runner', '--nare', '--plan', '--diff', '--flow-actions', '--profile', '--dismissed'],
}
const switches = {
  config: [],
  check: [],
  plan: ['--allow-no-criteria'],
  judge: ['--no-diff', '--no-advisory'],
}
type Command = keyof typeof valueFlags
const policyFlags = new Set(['--org-config', '--repository', '--project-config', '--expect-config-digest', ...SETTING_NAMES.map(name => '--' + name)])

export function hasPolicyFlag(args: string[]): boolean {
  return args.some(arg => policyFlags.has(arg.split('=', 1)[0]!))
}

// Never infer policy identity from a path, remote, PR, profile or model output.
// A selector on a live command can only confirm the launcher's binding.
function trustedIdentity(selector: string | undefined): string {
  const { GITHUB_REPOSITORY: github, QARE_TRUSTED_REPOSITORY: local } = process.env
  const identity = github ?? local
  if (identity === undefined) throw new Error('--org-config needs GITHUB_REPOSITORY or QARE_TRUSTED_REPOSITORY for a live command')
  const repo = repositoryIdentity(identity)
  for (const candidate of [local, selector]) {
    if (candidate !== undefined && repositoryIdentity(candidate) !== repo)
      throw new Error('repository conflicts with the trusted launcher identity')
  }
  return repo
}

/** Validate the whole argument list before any flag can be mistaken for a
 * value or a misspelled catalog option can silently select the legacy path. */
export async function modelOptions(command: Command, args: string[]): Promise<{
  sentences: string[]
  organization?: OrganizationSettings
}> {
  const sentences: string[] = []
  const flags = new Map<string, string>()
  const values = new Set(valueFlags[command])
  const toggles = new Set(switches[command])
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!
    if (command === 'check' && !key.startsWith('--')) {
      sentences.push(key)
      continue
    }
    if (flags.has(key)) throw new Error(`duplicate ${key}`)
    if (toggles.has(key)) {
      flags.set(key, '')
      continue
    }
    if (!policyFlags.has(key) && !values.has(key)) throw new Error(`unknown ${command} flag ${JSON.stringify(key)}`)
    const value = args[++i]
    if (value === undefined || value.startsWith('--') || value === '-v' || (policyFlags.has(key) && !value.trim()))
      throw new Error(`${key} needs a value`)
    flags.set(key, value)
  }
  const catalog = flags.get('--org-config')
  if (catalog === undefined) {
    if (command === 'config' || [...flags.keys()].some(key => policyFlags.has(key)))
      throw new Error('organization settings require --org-config <path>')
    return { sentences }
  }
  const selector = flags.get('--repository')
  const repository = command === 'config' ? selector : trustedIdentity(selector)
  if (!repository) throw new Error('config show needs --repository OWNER/REPO')
  const project = flags.get('--project-config')
  const overrides: Partial<Record<SettingName, number>> = {}
  for (const name of SETTING_NAMES) {
    const raw = flags.get('--' + name)
    if (raw !== undefined) overrides[name] = settingInteger(raw, name)
  }
  const organization = resolveOrganizationSettings({
    repository,
    catalog: await readFile(resolve(catalog), 'utf8'),
    project: project === undefined ? undefined : await readFile(resolve(project), 'utf8'),
    environment: process.env,
    overrides,
    expectedDigest: flags.get('--expect-config-digest'),
  })
  return { sentences, organization }
}

async function requireFreshOutput(path: string) {
  try {
    await lstat(path + '.settings.json')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  throw new Error(`${path}.settings.json already exists. Choose a fresh output path or evidence directory.`)
}

// Check even on a legacy invocation: overwriting an artifact would wrongly
// associate its previous policy with this run. Never follow or erase a record.
export async function settingsRecord(organization: OrganizationSettings | undefined, output: string, ...otherOutputs: string[]) {
  for (const path of [output, ...otherOutputs]) await requireFreshOutput(path)
  let concurrency: { requested: number; usable: number } | undefined
  return {
    onConcurrency: (capacity: { requested: number; usable: number }) => { concurrency = capacity },
    async write(writePlan?: () => Promise<void>): Promise<void> {
      if (!organization && !writePlan) return
      // The staging file doubles as an exclusive reservation. A peer can
      // finish during planning, so recheck after acquiring it, before writing.
      const path = output + '.settings.json'
      const staging = path + '.tmp'
      const file = await open(staging, 'wx', 0o600)
      try {
        try {
          if (writePlan) {
            await requireFreshOutput(output)
            await writePlan()
          }
          if (!organization) return
          const outputDigest = 'sha256:' + createHash('sha256').update(await readFile(output)).digest('hex')
          const body = JSON.stringify({ ...organization, concurrency, outputDigest }, null, 2)
          await writeFile(file, body + '\n')
        } finally {
          await file.close()
        }
        // Publish only complete records. Unlike rename, link refuses to replace a peer's record.
        await link(staging, path)
      } finally {
        await unlink(staging)
      }
    },
  }
}
