import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { RESULT_SCHEMA_VERSION } from '@qare/core'
import { afterEach, expect, test } from 'vitest'
import { parse } from 'yaml'
import { FAKE_TOKEN, startFakeGithub } from '../../action/test/fake-github.js'
import { evaluate } from '../../core/test/actions-expression.js'

// #472: what a reader finds on the run page. Each job's summary says what it
// read, planned, ran or decided in words: the issue by number, each criterion
// by its text, and no runner path, byte count or verdict rule. These run the
// pipeline's own steps with stand-ins for docker, curl and the image's qare.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
interface Step { name?: string; id?: string; if?: string; run?: string; env?: Record<string, string> }
interface Job { steps: Step[]; if?: string; outputs?: Record<string, string> }
const pipeline = parse(readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8')) as { jobs: Record<string, Job> }
const stepOf = (job: string, name: string): Step => {
  const found = pipeline.jobs[job]!.steps.find((candidate) => candidate.name === name)
  expect(found, `${job}: ${name}`).toBeDefined()
  return found!
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function temporary(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qare-pipeline-summaries-'))
  dirs.push(dir)
  return dir
}
function git(dir: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
  expect(result.status, `git ${args.join(' ')}: ${result.stderr}`).toBe(0)
  return result.stdout.trim()
}
function run(dir: string, source: string, env: Record<string, string>): { status: number | null; summary: string; stdout: string; stderr: string } {
  const summary = join(dir, '.github-summary')
  const output = join(dir, '.github-output')
  writeFileSync(summary, '')
  writeFileSync(output, '')
  const result = spawnSync('bash', ['-c', source], {
    cwd: dir,
    env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: dir, ...env },
    encoding: 'utf8',
  })
  return { status: result.status, summary: readFileSync(summary, 'utf8'), stdout: result.stdout, stderr: result.stderr }
}
function fakeBin(dir: string, scripts: Record<string, string>): string {
  const bin = join(dir, '.bin')
  mkdirSync(bin, { recursive: true })
  for (const [name, body] of Object.entries(scripts)) writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 })
  return `${bin}:${process.env.PATH ?? ''}`
}

/** A pull request repository: a base, a head that changes a source file and a lockfile, and the head under refs/pull/7/head of its origin. */
function pullRequest(): { dir: string; base: string; head: string } {
  const origin = temporary()
  git(origin, 'init', '-q', '--bare')
  const dir = temporary()
  git(dir, 'init', '-q')
  writeFileSync(join(dir, 'app.js'), 'one\n')
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lock: 1\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  const base = git(dir, 'rev-parse', 'HEAD')
  writeFileSync(join(dir, 'app.js'), 'two\n')
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lock: 2\n')
  git(dir, 'commit', '-q', '-am', 'head')
  const head = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'remote', 'add', 'origin', origin)
  git(dir, 'push', '-q', 'origin', `${head}:refs/pull/7/head`)
  git(dir, 'checkout', '-q', base)
  return { dir, base, head }
}

const COLLECT_DOCKER = `
case " $* " in
  *" qare linked-issues "*) printf '%s\\n' $LINKED ;;
  *" qare issue-criteria "*)
    printf '[{"id":"c-1","text":"one"},{"id":"c-2","text":"two"}]' > criteria.json
    echo "2 criteria; $PWD/criteria.json" ;;
  *) exit 9 ;;
esac`
const COLLECT_CURL = `printf '{"body":"## Acceptance criteria\\\\n\\\\n1. one\\\\n2. two\\\\n"}'`

function collect(linked: string): { status: number | null; summary: string; stdout: string; stderr: string } {
  const { dir, base, head } = pullRequest()
  return run(dir, stepOf('collect', 'Read the linked issue and the diff').run!, {
    PATH: fakeBin(dir, { docker: COLLECT_DOCKER, curl: COLLECT_CURL }),
    LINKED: linked,
    IMAGE_REF: 'qare-core',
    GH_TOKEN: 't',
    GITHUB_API_URL: ['http:', '//api.invalid'].join(''),
    GITHUB_REPOSITORY: 'octocat/app',
    PR_BODY: 'Closes #469',
    BASE_SHA: base,
    HEAD_SHA: head,
    PR_NUMBER: '7',
    PLANNER_DIFF_EXCLUDE: '',
    PLANNER_DIFF_DEFAULT_EXCLUDE: '',
  })
}

test('collect says where the criteria came from in words, and prints no runner path or byte count (#472)', () => {
  const result = collect('469')
  expect(result.status, result.stderr).toBe(0)
  expect(result.summary).toContain('2 acceptance criteria read from issue #469, which this pull request closes.')
  expect(result.summary).toContain("The change touches 2 files. The planner's copy of the diff leaves out 1 of them")
  expect(result.summary).not.toMatch(/criteria read from: |bytes|\/criteria\.json/)
  expect(result.summary).not.toContain(dirname(join(tmpdir(), 'x')))
  // The log keeps what the command printed, path and all.
  expect(result.stdout).toContain('2 criteria; ')
})

test('collect names several linked issues in words (#472)', () => {
  expect(collect('469 470').summary).toContain('read from issues #469 and #470, which this pull request closes.')
  expect(collect('3 4 5').summary).toContain('read from issues #3, #4 and #5, which this pull request closes.')
})

// Run the workflow's shell and the real CLI on a local PR. Only Docker
// and the GitHub issue API are stand-ins (#560).
function collectBody(body: string, issues: Record<number, string> = {}, legacy = false, request = pullRequest()) {
  const { dir, base, head } = request
  const docker = `while [[ "$#" -gt 0 && "$1" != qare ]]; do shift; done
    shift || exit 90
    if [[ "$LEGACY" == yes && "$*" == *--pr-body* ]]; then
      echo 'Error: qare issue-criteria does not take --pr-body' >&2
      exit 4
    fi
    exec node "$CLI" "$@"`
  const curl = `url="\${!#}"
    jq -ec --arg id "\${url##*/}" '.[$id] | select(. != null) | {body: .}' <<< "$ISSUES"`
  const result = run(dir, stepOf('collect', 'Read the linked issue and the diff').run!, {
    PATH: fakeBin(dir, { docker, curl }),
    CLI: join(root, 'packages/cli/dist/index.js'),
    LEGACY: legacy ? 'yes' : 'no',
    IMAGE_REF: 'qare-core',
    GH_TOKEN: 't',
    GITHUB_API_URL: ['http:', '//api.invalid'].join(''),
    GITHUB_REPOSITORY: 'octocat/app',
    PR_BODY: body,
    ISSUES: JSON.stringify(issues),
    BASE_SHA: base, HEAD_SHA: head, PR_NUMBER: '7',
  })
  const path = join(dir, 'criteria.json')
  return {
    ...result,
    criteria: existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined,
    output: readFileSync(join(dir, '.github-output'), 'utf8'),
    diff: existsSync(join(dir, 'change.diff')),
  }
}

const PR_CRITERIA = '## Acceptance criteria\n- [ ] The export includes taxes'

test('empty collect reaches report and posts a skip notice, then a description edit replaces it with a verdict on the same commit', async () => {
  const request = pullRequest()
  const body = 'Fix the tax export'
  const empty = collectBody(body, {}, false, request)
  expect(empty.status, empty.stderr).toBe(0)
  const repository = 'octocat/app'
  const head = { sha: request.head, repo: { full_name: repository } }
  const github = { event_name: 'pull_request', repository, actor: 'octocat', event: { pull_request: { number: 7, body, head } } }
  const skipped = { result: 'skipped', outputs: {} }
  const collection = (output: string) => {
    const step = stepOf('collect', 'Read the linked issue and the diff')
    const outputs = Object.fromEntries(output.trim().split('\n').map((line) => line.split('=')))
    const criteria = evaluate(pipeline.jobs.collect!.outputs!.criteria!, { steps: { [step.id!]: { outputs } } })
    return { result: 'success', outputs: { criteria } }
  }
  const needs = { collect: collection(empty.output), plan: skipped, execute: skipped, judge: skipped, publish: skipped }
  const context = { github, needs, secrets: { GITHUB_TOKEN: FAKE_TOKEN } }
  const gate = pipeline.jobs.report!.if!
  expect(evaluate(gate, context)).toBe('true')
  expect(evaluate(gate, context, true)).toBe('false')
  expect(evaluate(gate, { ...context, github: { ...github, actor: 'dependabot[bot]' } })).toBe('false')
  expect(evaluate(gate, { ...context, github: { ...github, repository: 'elsewhere/app' } })).toBe('false')

  const report = stepOf('report', 'Report the failure or skip on the pull request')
  const input = (key: string) => evaluate(report.env![key]!, context)
  const fake = await startFakeGithub()
  try {
    const pull = { title: 'Export', body, headSha: request.head, merged: false, files: [], reviews: [] }
    fake.issues.set(7, { number: 7, title: pull.title, body, comments: [] })
    fake.pullRecords.set(7, pull)
    // Run the real report shell and CLI. Redirect only GitHub to the local server.
    const env = {
      PATH: fakeBin(temporary(), { node: 'exec "$REAL_NODE" "$@" --api-root "$API_ROOT"' }),
      REAL_NODE: process.execPath, API_ROOT: fake.url, GITHUB_REPOSITORY: repository,
      GITHUB_STEP_SUMMARY: join(request.dir, 'report.md'), GITHUB_TOKEN: input('GITHUB_TOKEN'),
      PR_NUMBER: input('PR_NUMBER'), HEAD_SHA: input('HEAD_SHA'), REPORT_SKIP: input('REPORT_SKIP'),
      QARE_PR_BODY: input('QARE_PR_BODY'),
    }
    await promisify(execFile)('bash', ['-c', report.run!], { cwd: root, env })
    expect(fake.commentRecords).toHaveLength(1)
    const notice = fake.commentRecords[0]!
    expect(notice.body).toContain('QARE skipped verification')
    expect(notice.body).toContain('## Acceptance criteria')
    expect(notice.body).not.toMatch(/passed|qare checked/)
    expect(fake.checkRuns).toHaveLength(0)

    const edited = collectBody(PR_CRITERIA, {}, false, request)
    expect(edited.status, edited.stderr).toBe(0)
    expect(edited.criteria).toHaveLength(1)
    expect(evaluate(gate, { ...context, needs: { ...needs, collect: collection(edited.output) } })).toBe('false')
    fake.pullRecords.set(7, { ...pull, body: PR_CRITERIA })
    const result = join(request.dir, 'judged-result.json')
    writeFileSync(result, JSON.stringify({
      schemaVersion: RESULT_SCHEMA_VERSION, verdict: 'passed',
      criteria: [{ id: edited.criteria[0].id, outcome: 'proven', evidence: ['checks/export/0/stdout.txt'] }],
    }))
    await promisify(execFile)(process.execPath, [
      'packages/action/dist/index.js', 'post-evidence', '--result', result, '--pr', '7',
      '--sha', request.head, '--api-root', fake.url,
    ], { cwd: root, env: { ...env, QARE_PR_BODY: PR_CRITERIA, GITHUB_RUN_ID: '82', GITHUB_RUN_ATTEMPT: '1' } })
    expect(fake.commentRecords).toHaveLength(1)
    expect(fake.commentRecords[0]).toMatchObject({ id: notice.id, body: expect.stringContaining('QARE run: passed') })
    expect(fake.commentRecords[0]!.body).not.toContain('skipped verification')
  } finally {
    await fake.close()
  }
})

test('a pinned image predating PR criteria explains the skip and how to get a check (#560)', () => {
  const result = collectBody(PR_CRITERIA, undefined, true)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('::warning::')
  expect(result.summary).toContain('only reads linked issues')
  expect(result.summary).toContain('Closes #123')
  expect(result.output).toContain('criteria=unsupported')
  expect(result.output).not.toContain('criteria=none')
  expect(result.diff).toBe(false)
})

test.each(['', 'Fixes #47\n\n', 'Closes #7 and fixes #47\n\n'])('collect uses criteria in the PR when no linked issue supplies any (#560) %s', (link) => {
  const result = collectBody(link + PR_CRITERIA, { 7: 'A chore', 47: '## Bug\nTaxes missing.' })
  expect(result.status, result.stderr).toBe(0)
  expect(result.criteria).toEqual([{ id: expect.stringMatching(/^c-/), text: 'The export includes taxes' }])
  expect(result.summary).toContain('from the pull request description')
  expect(result.summary).not.toContain('issue #47')
  expect(result.output).toContain('criteria=present')
  expect(result.diff).toBe(true)
})

test('an issue with criteria takes precedence over the PR text (#560)', () => {
  const result = collectBody('Closes #7\n\n' + PR_CRITERIA, { 7: '## Done when\n- The export balances' })
  expect(result.status, result.stderr).toBe(0)
  expect(result.criteria).toEqual([{ id: expect.any(String), text: 'The export balances' }])
  expect(result.summary).toContain('from issue #7')
})

test('mixed linked issues retain every stated requirement and take precedence over PR criteria (#560)', () => {
  const result = collectBody('Closes #7, fixes #8 and resolves #9\n\n' + PR_CRITERIA, {
    7: 'No list here.',
    8: '## Done when\n- The export balances',
    9: '## Acceptance criteria\n- Fees are itemized',
  })
  expect(result.status, result.stderr).toBe(0)
  expect(result.criteria).toEqual([
    { id: expect.any(String), text: 'The export balances' },
    { id: expect.any(String), text: 'Fees are itemized' },
  ])
  expect(result.summary).toContain('2 acceptance criteria read from issues #7, #8 and #9')
  expect(result.summary).not.toContain('from the pull request description')
})

test('the copyable quickstart example collects a PR criterion, names the source and explains a fresh run (#560)', () => {
  const doc = readFileSync(join(root, 'docs/quickstart.md'), 'utf8')
  const example = /```markdown\n([\s\S]*?)\n```/.exec(doc)?.[1]
  expect(example).toContain('## Acceptance criteria')
  const result = collectBody(example!)
  expect(result.status, result.stderr).toBe(0)
  expect(result.criteria).toEqual([{ id: expect.any(String), text: 'The sign-in page shows "Wrong password" after a wrong password is submitted' }])
  expect(result.summary).toContain('1 acceptance criterion read from the pull request description.')
  expect(doc).toContain('Saving an edit to the PR description starts a fresh run')
  expect(doc).toContain('push a commit to start a fresh run')
})

test.each([undefined, '## Acceptance criteria\n'])('a missing or malformed issue cannot be replaced by a PR (#560) %s', (issue) => {
  const result = collectBody('Closes #7\n\n' + PR_CRITERIA, issue === undefined ? {} : { 7: issue })
  expect(result.status).toBe(1)
  expect(result.stdout).toContain('::error::')
  expect(result.output).not.toContain('criteria=')
  expect(result.diff).toBe(false)
})

test('a malformed PR section stops collect with a useful error (#560)', () => {
  const result = collectBody('Acceptance criteria: The export balances')
  expect(result.status).toBe(1)
  expect(result.summary).toContain('pull request description')
  expect(result.stdout).toContain('::error::')
  expect(result.diff).toBe(false)
})

test('a neutral skip shows how to request verification and collects no diff (#560)', () => {
  const result = collectBody('<!-- Closes #22 -->\n```md\n' + PR_CRITERIA + '\n```')
  expect(result.status, result.stderr).toBe(0)
  expect(result.output).toContain('criteria=none')
  expect(result.summary).toContain('QARE skipped verification')
  expect(result.summary).toContain('## Acceptance criteria')
  expect(result.stdout).toContain('::notice::')
  expect(result.criteria).toBeUndefined()
  expect(result.diff).toBe(false)
})

const ARTIFACT = ['https:', '//github.com/octocat/app/actions/runs/1/artifacts/3'].join('')

/** A docker stand-in for an image that does (or does not) know `qare job-summary`. */
function imageDocker(knows: boolean, rendered: string): string {
  return `
case " $* " in
  *" --entrypoint grep "*) exit ${knows ? 0 : 1} ;;
  *" job-summary run "*) printf '%s\\n' "$@" > "$CALLS"; printf '%s\\n' '${rendered}' ;;
  *) exit 9 ;;
esac`
}

function executeReport(knows: boolean, result: unknown): { status: number | null; summary: string; calls: string[] } {
  const dir = temporary()
  mkdirSync(join(dir, 'evidence'))
  if (result !== undefined) writeFileSync(join(dir, 'evidence', 'result.json'), JSON.stringify(result))
  const step = stepOf('execute', "Write the run's report to the job summary")
  expect(step.if).toBe("always() && steps.redact.outcome == 'success'")
  expect(step.env?.EVIDENCE_URL).toBe('${{ steps.evidence.outputs.artifact-url }}')
  const outcome = run(dir, step.run!, {
    PATH: fakeBin(dir, { docker: imageDocker(knows, '## QARE run, before the judge reviews it: blocked') }),
    CALLS: join(dir, 'calls'),
    IMAGE_REF: 'qare-web',
    EVIDENCE_URL: ARTIFACT,
  })
  return { status: outcome.status, summary: outcome.summary, calls: existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : [] }
}

const BLOCKED = {
  schemaVersion: '1',
  verdict: 'blocked',
  criteria: [{ id: 'c-1', text: 'one', outcome: 'unverified', reason: 'the planner could not plan it: no declared command runs this test' }],
}

test('execute writes the run report from the image, after the evidence upload, with no network (#472)', () => {
  const steps = pipeline.jobs.execute!.steps.map((step) => step.name)
  expect(steps.indexOf("Write the run's report to the job summary")).toBeGreaterThan(steps.indexOf('Upload evidence (raw results + result.json)'))
  expect(steps.indexOf("Write the run's report to the job summary")).toBeGreaterThan(steps.indexOf('Redact the evidence'))
  const report = executeReport(true, BLOCKED)
  expect(report.status).toBe(0)
  expect(report.summary).toContain('## QARE run, before the judge reviews it: blocked')
  expect(report.calls[report.calls.indexOf('--network') + 1]).toBe('none')
  expect(report.calls.slice(report.calls.indexOf('job-summary'))).toEqual(['job-summary', 'run', '--result', 'evidence/result.json', '--artifact-url', ARTIFACT])
})

test('the execute summary no longer states the rule that chose the exit (#472)', () => {
  const runStep = stepOf('execute', 'Run the plan').run!
  expect(runStep).not.toContain('every criterion left unverified is planner-unplannable')
  // The exits themselves are unchanged: blocked by planning gaps stays green, refused stays green.
  expect(runStep).toContain('startswith("the planner could not plan it")')
  expect(runStep).toMatch(/if \[ "\$code" -eq 3 \]; then[\s\S]*?exit 0\n\s*fi/)
})

test('an image from before job-summary leaves the counts, and a missing result says so; neither fails the job (#472)', () => {
  const old = executeReport(false, BLOCKED)
  expect(old.status).toBe(0)
  expect(old.summary).toContain('Run, before the judge reviews it: verdict blocked, 0 proven, 0 failed, 1 unverified.')
  expect(old.calls).toEqual([])
  const none = executeReport(true, undefined)
  expect(none.status).toBe(0)
  expect(none.summary).toContain('the run recorded no result.json')
})

test('publish asks the image for the report summary, and passes the flag only to an image that knows it (#472)', () => {
  const post = stepOf('publish', 'Post the evidence on the pull request').run!
  expect(post).toContain('-q report-summary /opt/qare/lib/packages/action/dist/index.js')
  expect(post).toContain('summary=(--report-summary report-summary.md)')
  expect(post).toContain('"${blocked[@]}" "${summary[@]}"')
  const steps = pipeline.jobs.publish!.steps.map((step) => step.name)
  expect(steps.indexOf('Write the verdict to the job summary')).toBeGreaterThan(steps.indexOf('Post the evidence on the pull request'))
})

function publishSummary(files: Record<string, string>): { status: number | null; summary: string } {
  const dir = temporary()
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  const step = stepOf('publish', 'Write the verdict to the job summary')
  expect(step.if).toBe("always() && github.event_name == 'pull_request'")
  return run(dir, step.run!, { PATH: process.env.PATH ?? '' })
}

test('publish writes the report post-evidence wrote, headed by the verdict, to its job summary (#472)', () => {
  const report = '## QARE verdict: blocked\n\n| criterion | outcome | reason | evidence |\n'
  const written = publishSummary({ 'report-summary.md': report, 'judged/judged-result.json': JSON.stringify(BLOCKED) })
  expect(written.status).toBe(0)
  expect(written.summary).toBe(report)
})

test('without a report from the image, publish still heads its summary with the verdict and says where each criterion is (#472)', () => {
  const fallback = publishSummary({ 'judged/judged-result.json': JSON.stringify(BLOCKED) })
  expect(fallback.status).toBe(0)
  expect(fallback.summary).toContain('## QARE verdict: blocked')
  expect(fallback.summary).toContain('0 proven, 0 failed, 1 unverified')
  expect(fallback.summary).toContain('"QARE verdict" check run')
  const nothing = publishSummary({})
  expect(nothing.status).toBe(0)
  expect(nothing.summary).toContain('no judged-result.json')
})

// #476: a blocked run stays green, and the warning post-evidence prints is the
// one annotation that says so on the run. The step passes the image's output
// through to the runner, and nothing else in publish prints one.
const WARNING = '::warning title=QARE verdict::QARE verdict: blocked, 0 proven, 0 failed, 1 unverified. The report is the pull request comment: ' + ['https:', '//github.com/o/r/pull/7#issuecomment-1'].join('')

function postStep(printed: string): { status: number | null; stdout: string } {
  const dir = temporary()
  const PATH = fakeBin(dir, {
    // The image's grep knows every flag; its post-evidence prints what it was given.
    docker: `case " $* " in *" --entrypoint grep "*) exit 0 ;; *" post-evidence "*) printf '%s' "$POSTED" ;; esac`,
  })
  const step = stepOf('publish', 'Post the evidence on the pull request')
  return run(dir, step.run!, { PATH, POSTED: printed, IMAGE_REF: 'qare-core@sha256:0', BLOCKED_CHECK: '', PR_NUMBER: '7', HEAD_SHA: 'a'.repeat(40), EVIDENCE_URL: '' })
}

test("publish passes post-evidence's warning annotation through to the runner, once, and ends as it did (#476)", () => {
  const posted = postStep(`posted verdict blocked on pull request #7 at aaaaaaaaaaaa\n${WARNING}\nblocked verdict posted as check run neutral\n`)
  expect(posted.status).toBe(0)
  expect(posted.stdout.split('\n').filter((line) => line.startsWith('::'))).toEqual([WARNING])
  const step = pipeline.jobs.publish!.steps.find((candidate) => candidate.name === 'Post the evidence on the pull request') as Step & { 'continue-on-error'?: unknown }
  expect(step['continue-on-error']).toBeUndefined()
  // A verdict with no warning prints no workflow command.
  expect(postStep('posted verdict passed on pull request #7 at aaaaaaaaaaaa\n').stdout).not.toMatch(/^::/m)
})

test('the publish summary step adds no second annotation for a blocked verdict (#476)', () => {
  for (const files of [{ 'judged/judged-result.json': JSON.stringify(BLOCKED) }, { 'report-summary.md': '## QARE verdict: blocked\n', 'judged/judged-result.json': JSON.stringify(BLOCKED) }]) {
    const dir = temporary()
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), body)
    }
    const written = run(dir, stepOf('publish', 'Write the verdict to the job summary').run!, { PATH: process.env.PATH ?? '' })
    expect(written.status).toBe(0)
    expect(written.stdout).not.toMatch(/^::/m)
  }
})
