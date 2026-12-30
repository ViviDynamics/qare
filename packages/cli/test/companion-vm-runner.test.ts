import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const script = readFileSync(fileURLToPath(new URL('../../../images/vm/run.sh', import.meta.url)), 'utf8')
const repo = 'ghcr.io/acme/api'
const a = 'a'.repeat(40)
const b = 'b'.repeat(40)
const dig = (sha: string) => 'sha256:' + sha.padEnd(64, '0')

// Exercise the attested runner's own transfer preparation with synthetic GitHub and docker responses.
function trial(paired: boolean, failure = '') {
  const dir = mkdtempSync(join(tmpdir(), 'qare-hand-in-'))
  try {
    const spec = { repository: 'acme/api', revision: 'release/v2', service: 'api', image: repo + ':{revision}' }
    const companions = [{ ...spec, side: 'base' }, { ...spec, side: 'head', ...(paired ? { pullRequest: 13 } : {}) }]
    writeFileSync(join(dir, 'list'), JSON.stringify({ images: [], unresolved: [], companions }))
    const pull = script.slice(script.indexOf('# The images the guest needs, pulled here'), script.indexOf('# The image disk:'))
    const handoff = script.slice(script.indexOf('guest_args=('), script.indexOf('  printf \'workspace=') - 2)
    const fixture = `
      set -uo pipefail
      now() { echo 0; }
      since() { echo 0; }
      mark() { :; }
      blocked() { echo "blocked $*" >&2; exit 42; }
      work="$PWD"; out="$PWD"; stage="$PWD"; mkdir .qare-vm
      images_file="$PWD/list"; args=(--rm flavour qare run)
      curl() {
        [[ "$failure" != lookup ]] || return 1
        echo "$*" >> lookups
        case "$*" in
          *api.github.com/repos/acme/api/commits/release%2Fv2*) echo '{"sha":"${a}"}' ;;
          *api.github.com/repos/acme/api/pulls/13*) echo '{"head":{"sha":"${b}"},"merge_commit_sha":"${a}"}' ;;
          *) return 1 ;;
        esac
      }
      docker() {
        echo "$*" >> calls
        [[ "$failure" != digest || "$1" == pull ]] || return 1
        if [[ "$failure" == ambiguous && "$1" == image ]]; then echo "${repo}@${dig(b)}"; fi
        case "$*" in
          pull*) [[ "$failure" != pull ]] ;;
          *RepoDigests*${a}) echo "${repo}@${dig(a)}" ;;
          *RepoDigests*${b}) echo "${repo}@${dig(b)}" ;;
          *) return 1 ;;
        esac
      }
      ${pull}
      printf '%s\\n' "\${hand_in[@]}" > refs
      ${handoff}
      echo "\${guest_args[*]}"
    `
    const run = spawnSync('bash', ['-c', fixture], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, failure } })
    if (failure) return { run }
    expect(run.status, run.stderr).toBe(0)
    const read = (name: string) => readFileSync(join(dir, name), 'utf8').trim()
    expect(run.stdout).toContain('/mnt/inputs/.qare-vm/companions.json:/opt/qare-companions.json:ro')
    expect(read('lookups').split('\n')).toHaveLength(paired ? 2 : 1)
    const revisions = paired ? [a, b] : [a]
    expect(read('calls').split('\n').filter((line) => line.startsWith('pull '))).toEqual(revisions.map((ref) => 'pull -q --platform linux/amd64 ' + repo + ':' + ref))
    expect(read('refs').split('\n')).toEqual(revisions.map((ref) => repo + '@' + dig(ref)))
    expect(JSON.parse(read('.qare-vm/companions.json'))).toEqual(companions.map((request, i) => {
      const revision = paired && i === 1 ? b : a
      return { ...request, revision, image: repo + ':' + revision, digest: dig(revision) }
    }))
    return { run }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('the VM runner resolves and transfers one default build for both sides and two for paired builds', () => {
  trial(false)
  trial(true)
})

test('the VM runner refuses a lookup failure and a pull without a repository digest', () => {
  for (const failure of ['lookup', 'digest', 'ambiguous']) {
    const { run } = trial(true, failure)
    expect(run.status, run.stderr).toBe(42)
    expect(run.stderr).toContain('acme/api')
  }
})

test('the VM runner blocks a missing companion and identifies the repository, revision and rendered tag', () => {
  const { run } = trial(true, 'pull')
  expect(run.status).toBe(42)
  for (const detail of ['acme/api', a, repo + ':' + a]) expect(run.stderr).toContain(detail)
})
