import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import './source.mjs'

// Executable checks of how qare reads an issue's acceptance criteria (#456),
// run against the checkout's core source without a build, and, for the
// collect step, against the workflow's own step script with `qare` stubbed by
// this script's `cli` mode. Each prints what it observed. Scratch is
// restricted to .qa/checks/scratch.

const { criteriaFromIssue, criteriaFromIssues, criteriaFromPullRequest, IssueCriteriaError } = await import('../../packages/core/src/issue-criteria.ts')

const root = fileURLToPath(new URL('../../', import.meta.url))
const scratch = fileURLToPath(new URL('./scratch/', import.meta.url))
mkdirSync(scratch, { recursive: true })
const self = fileURLToPath(import.meta.url)

const BOLD = '**Problem.** The run said nothing.\n\n**Acceptance criteria**\n1. The run says what it did.\n2) The summary names it.\n\n**Notes.** Not a criterion.\n- nor this\n'
const INLINE = 'Acceptance criteria: the page loads and the form saves.\n'
const PROSE = 'The run checks the acceptance criteria of the issue a pull request closes.\n\nFixes a typo in the summary.\n'

/** The collect step's block that reads the criteria, as the workflow writes it. */
function collectBlock() {
  const { parse } = globalThis.__qareYaml
  const workflow = parse(readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8'))
  const step = workflow.jobs.collect.steps.find((candidate) => candidate.name === 'Read the linked issue and the diff')
  assert.ok(step, 'collect has no step "Read the linked issue and the diff"')
  const lines = step.run.split('\n')
  const start = lines.findIndex((line) => line.includes('for source in issues description; do'))
  assert.ok(start !== -1, 'the step does not run qare issue-criteria')
  const end = lines.findIndex((line, index) => index > start && line === 'fi' && lines[index - 1]?.includes('exit 0'))
  assert.ok(end !== -1, 'the step has no criteria=none branch after it')
  return lines.slice(start, end + 1).join('\n')
}

/** Run the collect block on one issue body, with `qare issue-criteria` stubbed by this script's cli mode. */
function collect(body) {
  const dir = mkdtempSync(join(scratch, 'collect-'))
  try {
    writeFileSync(join(dir, 'issue-1.md'), body)
    writeFileSync(join(dir, 'pr-body.md'), 'Closes #1\n')
    const script = `set -eo pipefail\nissues=(issue-1.md)\n${collectBlock()}\necho "reached the plan inputs"\n`
    const run = spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        GITHUB_OUTPUT: join(dir, 'output'),
        'BASH_FUNC_qare%%': `() { node -- ${JSON.stringify(self)} cli "$@"\n}`,
      },
    })
    const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '')
    return { status: run.status, stdout: run.stdout, summary: read('summary'), output: read('output'), criteria: existsSync(join(dir, 'criteria.json')) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

globalThis.__qareYaml = await import('yaml')
const check = process.argv[2]

if (check === 'cli') {
  // `qare issue-criteria --out <file> <issue>...` over the checkout's parser:
  // criteria written, none stated (exit 0, nothing written), or refused (exit 4).
  const args = process.argv.slice(3)
  assert.equal(args[0], 'issue-criteria')
  const out = args[args.indexOf('--out') + 1]
  const paths = args.slice(1).filter((arg, index, all) => arg !== '--out' && arg !== '--pr-body' && all[index - 1] !== '--out')
  try {
    const criteria = args.includes('--pr-body')
      ? criteriaFromPullRequest(readFileSync(paths[0], 'utf8'))
      : criteriaFromIssues(paths.map((path) => ({ name: path, body: readFileSync(path, 'utf8') })))
    if (criteria.length === 0) {
      process.stdout.write(args.includes('--pr-body')
        ? 'QARE skipped verification. No acceptance criteria were found in the linked issues or pull request description.\n'
        : 'no linked issue states acceptance criteria, so there is nothing to check\n')
      process.exit(0)
    }
    writeFileSync(out, `${JSON.stringify(criteria, null, 2)}\n`)
    process.stdout.write(`${criteria.length} criteria; ${out}\n`)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exit(4)
  }
} else if (check === 'bold') {
  const texts = criteriaFromIssue(BOLD).map((criterion) => criterion.text)
  console.log(`issue body:\n${BOLD}`)
  console.log(`criteria read: ${JSON.stringify(texts)}`)
  assert.deepEqual(texts, ['The run says what it did.', 'The summary names it.'])
  for (const label of ['**Done when**', '**Acceptance criteria:**', 'Acceptance criteria:', '*Acceptance criteria*']) {
    const read = criteriaFromIssue(`${label}\n- the page loads\n`).map((criterion) => criterion.text)
    console.log(`${JSON.stringify(label)} -> ${JSON.stringify(read)}`)
    assert.deepEqual(read, ['the page loads'])
  }
} else if (check === 'numbered') {
  const body = '## Acceptance criteria\n\n1. the page loads\n2) the form saves\n- the list is sorted\n* the total adds up\n'
  const texts = criteriaFromIssue(body).map((criterion) => criterion.text)
  console.log(`issue body:\n${body}`)
  console.log(`criteria read: ${JSON.stringify(texts)}`)
  assert.deepEqual(texts, ['the page loads', 'the form saves', 'the list is sorted', 'the total adds up'])
} else if (check === 'unreadable') {
  let refused
  try {
    criteriaFromIssue(INLINE)
  } catch (error) {
    refused = error
  }
  assert.ok(refused instanceof IssueCriteriaError)
  console.log(`parser on ${JSON.stringify(INLINE.trim())}: ${refused.problem}: ${refused.message}`)
  const run = collect(INLINE)
  console.log(`collect step exit status: ${run.status}`)
  console.log(`collect step stdout:\n${run.stdout}`)
  console.log(`step summary:\n${run.summary}`)
  console.log(`criteria.json written: ${run.criteria}`)
  assert.notEqual(run.status, 0)
  assert.match(run.stdout, /::error::.*cannot read/)
  assert.match(run.summary, /form qare cannot read: write a heading "## Acceptance criteria"/)
  assert.doesNotMatch(run.stdout, /reached the plan inputs/)
} else if (check === 'none') {
  const run = collect(PROSE)
  console.log(`issue body:\n${PROSE}`)
  console.log(`collect step exit status: ${run.status}`)
  console.log(`step summary:\n${run.summary}`)
  console.log(`step outputs:\n${run.output}`)
  assert.equal(run.status, 0)
  assert.equal(run.criteria, false)
  assert.match(run.output, /^criteria=none$/m)
  assert.match(run.summary, /No acceptance criteria were found in the linked issues or pull request description/)
  assert.match(run.stdout, /::notice::QARE skipped verification/)
} else {
  throw new Error(`unknown check ${JSON.stringify(check)}: bold, numbered, unreadable or none`)
}
