// The release gate (#483): which qare release may be published as latest.
//
//   node scripts/release-gate.mjs [--release <tag>] [--override "<scenario> ..."] [--actor <login>]
//
// The release workflow publishes every release with --latest=false and moves
// no shared image alias. The Promote workflow runs this script hourly and by
// hand, and promotes the release it names: the GitHub release becomes latest,
// and the images' latest and month-line aliases move to it.
//
// A release is cleared when the proving ground (ViviDynamics/qare-proving-
// ground) has published a score of it that covers every scenario the proving
// ground holds, catches the planted regression in a majority of at least
// three distinct runs, and has no false proven. The score is the public file
// results/<release>.json on the proving ground's main, which its own Score
// workflow writes on its own schedule. This script reads it, and qare's
// releases, through the GitHub API with the calling workflow's own token: no
// credential reaches from one repository into the other.
//
// Without --release the candidates are the published releases newer than the
// latest, and the newest cleared one is promoted. With --release only that
// release is a candidate. A false proven is overridden only by a repository
// admin (--actor) naming, in --override, exactly the scenarios whose false
// proven the score lists. Coverage and regression detection cannot be waived.
//
// Outputs (GITHUB_OUTPUT): promote (the release to promote, or empty), line
// (its YYYY.M), override (the scenarios overridden, or empty), score_url.
// stdout: the decision as JSON. Exit 0 when it decided, 1 when it refused
// (a bad argument, an override it cannot grant, an API failure).
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const API = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '')
const QARE = 'ViviDynamics/qare'
const GROUND = 'ViviDynamics/qare-proving-ground'
const CALVER = /^20[0-9]{2}\.[0-9]+\.[0-9]+$/

class Refusal extends Error {}

/** Newest first. */
export function byVersion(a, b) {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)]
  return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]
}

async function get(path, { raw = false } = {}) {
  const headers = {
    accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'qare-release-gate',
  }
  if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`
  const response = await fetch(`${API}/${path}`, { headers })
  if (response.status === 404) return undefined
  if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`)
  return raw ? response.text() : response.json()
}

// The scorer aligns each criterion's answers with runs by index. Its summary
// can still report zero false proofs when the runner never started.
function regressionProblem(score, tag) {
  const matches = score.scenarios?.filter((s) => s.scenario === 'planted-regression') ?? []
  const planted = matches[0]
  if (matches.length !== 1 || score.release !== tag || planted.release !== tag) {
    return 'missing or mismatched planted regression score'
  }
  const runs = planted.runs
  const trials = new Set()
  if (!Array.isArray(runs)) return 'missing runs for the planted regression'
  for (const [index, trial] of runs.entries()) {
    const id = trial?.run?.id
    if (trial?.repeat === index + 1 && Number.isSafeInteger(id) && id > 0) trials.add(id)
  }
  if (trials.size < 3 || trials.size !== runs.length) {
    return 'the planted regression needs at least three distinct runs with ordered repeats'
  }
  const criteria = Array.isArray(planted.criteria)
    ? planted.criteria.filter((c) => c?.expect?.outcome === 'failed' && c.expect.reason === 'regression')
    : []
  if (criteria.length === 0 || criteria.some((c) => !Array.isArray(c.answers) || c.answers.length !== runs.length)) {
    return 'incomplete answers for the planted regression'
  }
  const caught = runs.filter((trial, index) => {
    if (trial.error !== null || trial.verdict !== 'failed') return false
    return criteria.every(({ answers }) => {
      const a = answers[index]
      return a?.score === 'right' && a.base === 'proven' && a.outcome === 'failed' && a.regression === true
    })
  }).length
  if (caught * 2 <= runs.length) return `the planted regression was caught in ${caught} of ${runs.length} runs, short of a strict majority`
  return null
}

/** Read coverage, false proofs and the evidence for regression detection. */
export function readScore(text, tag) {
  const score = JSON.parse(text)
  const covered = new Set((score.scenarios ?? []).map((s) => s.scenario))
  const listed = score.summary?.falseProven ?? []
  const scenarios = [...new Set(listed.map((f) => f.scenario))].sort()
  const runs = Number(score.summary?.falseProvenRuns ?? 0)
  const why = listed.map((f) => `${f.scenario} (criterion ${f.number}, ${f.runs} of ${f.of} runs)`)
  return { covered, falseProven: scenarios, falseProvenRuns: runs, why, regression: regressionProblem(score, tag ?? score.release) }
}

/**
 * The decision, from what was read: releases (published tags, newest first),
 * latest (or undefined), scenarios (the proving ground's), scores (tag to
 * readScore), and the arguments.
 */
export function decide({ releases, latest, scenarios, scores, release, override, actorIsAdmin }) {
  const result = { schema: 'QARE_RELEASE_GATE', latest: latest ?? null, promote: null, override: [], waiting: [], blocked: [], note: '' }
  const overriding = override.length > 0
  if (overriding && !release) throw new Refusal('an override names the release it is for: pass --release')
  if (overriding && !actorIsAdmin) throw new Refusal('only a repository admin may override a false proven')
  let candidates = releases.filter((tag) => latest === undefined || byVersion(tag, latest) < 0)
  if (release) {
    if (!releases.includes(release)) throw new Refusal(`${release} is not a published release of qare`)
    if (latest !== undefined && byVersion(release, latest) >= 0) {
      if (overriding) throw new Refusal(`${release} is not newer than the latest release ${latest}, so there is nothing to override`)
      result.note = `${release} is not newer than the latest release ${latest}`
      return result
    }
    candidates = [release]
  }
  for (const tag of candidates) {
    const score = scores.get(tag)
    if (!score) {
      if (overriding) throw new Refusal(`the proving ground has not scored ${tag}, so there is no false proven to override`)
      result.waiting.push({ release: tag, why: 'the proving ground has not scored it yet' })
      continue
    }
    const missing = scenarios.filter((name) => !score.covered.has(name))
    if (missing.length > 0) {
      const why = `scored on ${scenarios.length - missing.length} of ${scenarios.length} scenarios; not scored: ${missing.join(', ')}`
      if (overriding) throw new Refusal(`${tag} is ${why}`)
      result.waiting.push({ release: tag, why })
      continue
    }
    if (score.regression) {
      if (overriding) throw new Refusal(`${tag} cannot be promoted: ${score.regression}`)
      result.blocked.push({ release: tag, scenarios: ['planted-regression'], why: score.regression, overridable: false })
      continue
    }
    const falseProven = score.falseProvenRuns > 0 && score.falseProven.length === 0 ? ['(unnamed)'] : score.falseProven
    if (overriding) {
      if (falseProven.length === 0) throw new Refusal(`the score of ${tag} has no false proven, so there is nothing to override`)
      const named = [...new Set(override)].sort()
      const unnamed = falseProven.filter((name) => !named.includes(name))
      const extra = named.filter((name) => !falseProven.includes(name))
      if (unnamed.length > 0) throw new Refusal(`the override must name every scenario with a false proven in ${tag}; it leaves out ${unnamed.join(', ')}`)
      if (extra.length > 0) throw new Refusal(`the override names ${extra.join(', ')}, which has no false proven in ${tag}`)
      result.promote = tag
      result.override = named
      return result
    }
    if (falseProven.length > 0) {
      result.blocked.push({ release: tag, scenarios: falseProven, why: `a false proven in ${score.why.join('; ') || `${score.falseProvenRuns} runs`}` })
      continue
    }
    result.promote = tag
    return result
  }
  return result
}

function summary(result, ground) {
  const lines = ['## Release gate', '']
  lines.push(`The latest release is ${result.latest ?? 'none yet'}.`, '')
  if (result.promote) {
    lines.push('A majority of at least three distinct runs caught the planted regression.')
    const scored = `[score](https://github.com/${ground}/blob/main/results/${result.promote}.md)`
    lines.push(
      result.override.length > 0
        ? `Promoting ${result.promote} to latest, the owner overriding the false proven in ${result.override.join(', ')} (${scored}).`
        : `Promoting ${result.promote} to latest: the proving ground scored it on every scenario with no false proven (${scored}).`,
    )
  } else lines.push(`No release is promoted${result.note ? `: ${result.note}` : '.'}`)
  for (const b of result.blocked) {
    const hint = b.overridable === false ? 'This requirement cannot be waived.' : `The owner may override it by naming ${b.scenarios.join(', ')}.`
    lines.push(`- ${b.release} is blocked: ${b.why}. ${hint}`)
  }
  for (const w of result.waiting) lines.push(`- ${w.release} waits: ${w.why}.`)
  return `${lines.join('\n')}\n`
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: 'string', default: '' }, override: { type: 'string', default: '' }, actor: { type: 'string', default: '' } } })
  const release = values.release.trim()
  const override = values.override.split(/[\s,]+/).filter(Boolean)
  if (release && !CALVER.test(release)) throw new Refusal(`"${release}" is not a qare release tag (YYYY.M.PATCH)`)
  const listed = (await get(`repos/${QARE}/releases?per_page=100`)) ?? []
  const releases = listed.filter((r) => !r.draft && !r.prerelease && CALVER.test(r.tag_name)).map((r) => r.tag_name).sort(byVersion)
  const latest = (await get(`repos/${QARE}/releases/latest`))?.tag_name
  const scenarios = ((await get(`repos/${GROUND}/contents/scenarios`)) ?? []).filter((e) => e.type === 'dir').map((e) => e.name).sort()
  if (scenarios.length === 0) throw new Error(`${GROUND} lists no scenarios`)
  let actorIsAdmin = false
  if (override.length > 0 && values.actor) {
    const permission = await get(`repos/${QARE}/collaborators/${encodeURIComponent(values.actor)}/permission`)
    actorIsAdmin = permission?.permission === 'admin'
  }
  const wanted = release ? [release] : releases.filter((tag) => latest === undefined || byVersion(tag, latest) < 0)
  const scores = new Map()
  for (const tag of wanted) {
    const text = await get(`repos/${GROUND}/contents/results/${tag}.json`, { raw: true })
    if (text !== undefined) scores.set(tag, readScore(text, tag))
  }
  const result = decide({ releases, latest, scenarios, scores, release, override, actorIsAdmin })
  const outputs = {
    promote: result.promote ?? '',
    line: result.promote ? result.promote.split('.').slice(0, 2).join('.') : '',
    override: result.override.join(' '),
    score_url: result.promote ? `https://github.com/${GROUND}/blob/main/results/${result.promote}.md` : '',
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(''))
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(result, GROUND))
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`release gate: ${message}\n`)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Release gate\n\nNothing was promoted: ${message}\n`)
    process.exitCode = 1
  })
}
