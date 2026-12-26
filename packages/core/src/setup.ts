import { lstat, readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { parse } from 'yaml'

export const PIPELINE_WORKFLOW = 'ViviDynamics/qare/.github/workflows/pipeline.yml'

type Mapping = Record<string, unknown>
function mapping(value: unknown): Mapping {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Mapping : {}
}

// Compose build paths come from the checkout. Do not follow a symlink or
// leave the checkout to inspect a Dockerfile, even for a local inventory.
async function localPath(repo: string, file: string): Promise<string | undefined> {
  const segments = relative(repo, resolve(repo, file)).split(sep)
  if (segments.includes('..')) return undefined
  let path = repo
  for (const part of segments) {
    path = join(path, part)
    const info = await lstat(path).catch(() => undefined)
    if (!info || info.isSymbolicLink()) return undefined
  }
  return path
}

async function text(repo: string, file: string): Promise<string | undefined> {
  const path = await localPath(repo, file)
  if (!path) return undefined
  const stat = await lstat(path).catch(() => undefined)
  if (!stat?.isFile() || stat.size > 1024 * 1024) return undefined
  return readFile(path, 'utf8').catch(() => undefined)
}

function yaml(source: string | undefined): Mapping {
  try { return mapping(parse(source ?? '', { maxAliasCount: 50 })) } catch { return {} }
}

function listens(events: unknown): boolean {
  if (Array.isArray(events)) return events.includes('pull_request')
  return events === 'pull_request' || Object.hasOwn(mapping(events), 'pull_request')
}

async function workflowAdvice(repo: string) {
  const dir = await localPath(repo, '.github/workflows')
  const names = dir ? await readdir(dir).catch(() => []) : []
  const files = names.filter((name) => /\.ya?ml$/.test(name)).sort()
  const advice: string[] = []
  let caller: string | undefined
  for (const name of files) {
    const source = await text(repo, join('.github/workflows', name))
    if (!source?.includes('pipeline.yml')) continue
    const workflow = yaml(source)
    for (const job of Object.values(mapping(workflow.jobs)).map(mapping)) {
      const uses = job.uses
      if (typeof uses !== 'string') continue
      const local = uses === './.github/workflows/pipeline.yml'
      if (!local && !uses.startsWith(PIPELINE_WORKFLOW + '@')) continue
      caller ??= '.github/workflows/' + name
      const ref = uses.slice(PIPELINE_WORKFLOW.length + 1)
      if (!local && (!ref || mapping(job.with)['qare-ref'] !== ref))
        advice.push('match qare-ref to the release pinned in the reusable workflow')
      if (!listens(workflow.on)) advice.push('add a pull_request trigger to the QARE caller for PR verification')
      const key = mapping(job.secrets)['model-key']
      if (job.secrets !== 'inherit' && (typeof key !== 'string' || !key.trim()))
        advice.push('pass model-key from a repository secret in the QARE caller')
    }
  }
  if (!caller) advice.push('no QARE caller found in .github/workflows. Run qare init or check the job-level uses entry.')
  return { advice, caller }
}

function environment(input: unknown): Mapping {
  if (!Array.isArray(input)) return mapping(input)
  return Object.fromEntries(input.filter((s): s is string => typeof s === 'string').map((line) => line.split('=', 2)))
}

async function browserAdvice(repo: string, compose: string, service: Mapping): Promise<string[]> {
  const build = mapping(service.build)
  const context = typeof service.build === 'string' ? service.build : build.context ?? '.'
  if (typeof context !== 'string') return []
  const name = build.dockerfile ?? 'Dockerfile'
  if (typeof name !== 'string') return []
  const dockerfile = typeof build.dockerfile_inline === 'string' ? build.dockerfile_inline
    : service.build ? await text(repo, resolve(dirname(compose), context, name)) : undefined
  const source = (dockerfile ?? '').replace(/^\s*#.*$/gm, '').replace(/\\\r?\n/g, ' ')
  const env = environment(service.environment)
  if (!env.CHROME_BIN && !env.SE_CHROMEDRIVER && !/\b(CHROME_BIN|SE_CHROMEDRIVER)=/.test(source)) return []
  // A binary path or version probe does not show an install. These are
  // hints for the common package managers, not evidence of image contents.
  const installed = source.split('\n')
    .filter((line) => /^\s*RUN\s/i.test(line))
    .flatMap((line) => line.split(/[;&|#]/))
    .filter((step) => /\b(?:(?:apt(?:-get)?|dnf|yum)\s+(?:-\S+\s+)*install|apk\s+add)\s/.test(step))
    .join(' ')
  const advice: string[] = []
  if (!/\s(?:chromium(?:-headless-shell)?|google-chrome(?:-stable)?)(?:[=\s]|$)/.test(installed))
    advice.push('install the browser in the QA image and set CHROME_BIN, or verify the base image provides it')
  if (!/\s(?:chromium-driver|chromedriver|chromium-chromedriver)(?:[=\s]|$)/.test(installed))
    advice.push('install chromium-driver with the browser in the QA image or verify the base image provides it')
  if (!/\bchromium-headless-shell\b/.test(installed))
    advice.push('verify CHROME_BIN and consider chromium-headless-shell to avoid background requests from Chromium')
  return advice
}

export async function setupAdvice(repo: string, stacks: { compose: string; service?: string }[]) {
  const { advice, caller } = await workflowAdvice(repo)
  const network: string[] = []
  for (const boot of stacks) {
    const services = mapping(yaml(await text(repo, boot.compose)).services)
    for (const [name, value] of Object.entries(services)) {
      const service = mapping(value)
      if (typeof service.image === 'string' && /(?:^|\/)rustfs\/rustfs(?:[:@]|$)/.test(service.image) &&
          String(environment(service.environment).RUSTFS_CHECK_UPDATE) !== 'false')
        network.push('set RUSTFS_CHECK_UPDATE to "false" in the QA storage service to prevent update requests to version.rustfs.com')
      if (!boot.service || boot.service === name)
        network.push(...await browserAdvice(repo, resolve(repo, boot.compose), service))
    }
  }
  if (network.length)
    network.push('disable background requests and stub test dependencies. Reserve outbound.hosts for intentional traffic.')
  return { setup: [...new Set([...advice, ...network])], ...(caller ? { caller } : {}) }
}
