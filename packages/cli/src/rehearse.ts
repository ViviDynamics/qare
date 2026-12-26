import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  criteriaSubsetPlan, FileLedgerStore, jobFromPlan, ledgerActivePlan, loadProfile, runJob,
  type BootOpts, type Plan, type RunResult,
} from '@qare/core'
import { exitCodeFor } from './exit-code.js'
import type { Writer } from './index.js'

const usage = 'qare rehearse [path] [--suite <name>] [--evidence <new-dir>]'
const safety = 'Use a trusted checkout without credentials. Suite commands run uncontained and can access the host network.'

function options(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { suite: { type: 'string', multiple: true }, evidence: { type: 'string', multiple: true } },
  })
  if (positionals.length > 1 || Object.values(values).some(v => v.length !== 1 || !v[0]?.trim()))
    throw new Error(usage)
  return { repoPath: resolve(positionals[0] ?? '.'), suite: values.suite?.[0], evidence: values.evidence?.[0] }
}

// This guard catches common mistakes. It cannot make an untrusted checkout
// safe or identify credentials in arbitrary variables or configuration files.
const credential = /^(?:GH(?:_ENTERPRISE)?_TOKEN|GITHUB(?:_ENTERPRISE)?_TOKEN|QARE_(?:GITHUB_TOKEN|APP_TOKEN|APP_PRIVATE_KEY|MODEL_KEY)|NARE_TOKEN|[A-Z0-9_]+_API_KEY)$/i

async function freshDirectory(path?: string): Promise<string> {
  if (path === undefined) return mkdtemp(join(tmpdir(), 'qare-rehearse-'))
  const dir = resolve(path)
  await mkdir(dir, { mode: 0o700 })
  return dir
}

function complete(plan: Plan, result: RunResult): boolean {
  return plan.criteria.length > 0 && result.criteria.length === plan.criteria.length &&
    plan.criteria.every(expected => {
      const actual = result.criteria.find(item => item.id === expected.id)
      return actual?.outcome === 'proven' && !actual.cached && 'checks' in expected &&
        expected.checks.length > 0 && actual.evidence.filter(path => path.endsWith('/suite.txt')).length === expected.checks.length
    })
}

export async function rehearseCommand(args: string[], out: Writer, err: Writer, boot: BootOpts): Promise<number> {
  if (args.length === 1 && ['-h', '--help'].includes(args[0]!)) {
    out.write(usage + '\nRun the active ledger or a single suite locally without a model or publication.\n' + safety + '\n')
    return 0
  }
  try {
    const { repoPath, suite, evidence } = options(args)
    if (Object.keys(process.env).some(key => process.env[key] && credential.test(key)))
      throw new Error('Remove GitHub and model credentials before rehearsal.')
    const dir = join(repoPath, '.qa')
    const profile = await loadProfile(dir)
    if (suite !== undefined && !profile.suites.some(item => item.name === suite))
      throw new Error('Select a suite declared in .qa/config.yml.')
    const plan = suite === undefined
      ? ledgerActivePlan(await new FileLedgerStore(dir).load())
      : criteriaSubsetPlan([{ id: 'rehearsal', text: 'Run the selected suite locally.', suites: [suite] }])
    if (!plan) throw new Error('No active criteria. Use --suite NAME to rehearse a declared suite.')
    const evidenceDir = await freshDirectory(evidence)
    const { job } = jobFromPlan(plan, {
      id: 'rehearsal-' + randomUUID(), repoPath, baseRef: 'none', headRef: 'working tree',
      profile: { inline: profile }, evidenceDir,
    })
    out.write(safety + '\nLocal rehearsal, nothing published. Evidence in ' + evidenceDir + '\n')
    await writeFile(join(evidenceDir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n')
    const { result } = await runJob(job, boot)
    return rehearsalSummary(plan, result, out, err)
  } catch (error) {
    err.write('Rehearsal could not run. ' + (error instanceof Error ? error.message : String(error)) + '\n')
    return 4
  }
}

export function rehearsalSummary(plan: Plan, result: RunResult, out: Writer, err: Writer): number {
  const network = result.egress
  if (network) {
    out.write('Stack network ' + network.containment + (network.reason ? ' (' + network.reason + ')' : '') + '\n')
    if (network.capped || network.unread) err.write('The stack network record is incomplete. Review result.json.\n')
  }
  for (const criterion of result.criteria) {
    out.write(criterion.id + ' ' + criterion.outcome + ('reason' in criterion ? ' (' + criterion.reason + ')' : '') + '\n')
  }
  if (result.egress?.undeclared?.length) {
    err.write('Undeclared outbound traffic. Disable background requests or add a test stub for ' + result.egress.undeclared.join(', ') + '\n')
    return 3
  }
  if (result.verdict === 'passed' && !complete(plan, result)) {
    err.write('Incomplete rehearsal evidence. Review the suite records in result.json.\n')
    return 2
  }
  out.write('Rehearsal ' + result.verdict + '\n')
  return exitCodeFor(result.verdict)
}
