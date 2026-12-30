#!/usr/bin/env bash
# Prove the Electron driver against a real Electron application (#72).
#
# One plan, two targets. examples/electron-app/plan.json is a flow written for
# the browser; it runs first against the example's page served over HTTP, in
# the browser, and then against the packaged desktop build of the same page,
# through the Electron driver. Nothing is edited in between: the profile, and
# so the target, is the only thing that differs. A second plan then drives
# the desktop build into a window of its own and back.
#
# Then what the build may reach (#223). The desktop runs above are contained:
# the build runs in a cell with no network of its own. Three more profiles
# launch the same build told to reach for hosts from its main process, where
# no window sees it: one declares the host and is connected to it, one
# reaches past what it declares and is refused by name, and one opts out of
# containment and says so in its evidence.
#
# Then evidence beyond the screenshot (#78). A plan that fails, and types a
# planted secret on its way there, runs against the browser and against the
# contained desktop build. Each run must leave a recording, a log excerpt
# and a tree snapshot, and the secret must be in none of the evidence: not
# in a byte of any file, and not in the pixels of the field it was typed in.
#
# Each run is the pipeline's own execute step, read out of
# .github/workflows/pipeline.yml as the script it is, as in
# scripts/compose-boot.sh: what runs is what a caller's pipeline runs, in the
# image a profile with `flavour: web` runs in. The driver starts the virtual
# display itself, so the step needs nothing a caller's does not have.
#
#   scripts/electron-driver.sh <image>
#
# <image> is the qare web image the runs execute in. CI passes the one it
# built from this tree. The checkout must carry the commit before HEAD
# (fetch-depth: 2 in a workflow), which the step names as the base.
set -euo pipefail

image="${1:?usage: scripts/electron-driver.sh <image>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

RUNNER_TEMP="${RUNNER_TEMP:-$(mktemp -d)}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-$RUNNER_TEMP/electron-driver-summary.md}"
export RUNNER_TEMP GITHUB_STEP_SUMMARY
mkdir -p "$RUNNER_TEMP"

example=examples/electron-app
collected="$RUNNER_TEMP/electron-driver-evidence"
server="qare-electron-driver-web-$$"
# The trace of a flow is kept beside the evidence directory, never in it.
had_traces=0
[ -d traces ] && had_traces=1

rm -rf evidence "$collected"
mkdir -p "$collected"
git worktree remove --force "$RUNNER_TEMP/qare-base" 2>/dev/null || true
cleanup() {
  rm -f plan.json
  docker rm -f "$server" > /dev/null 2>&1 || true
  [ -n "${listener:-}" ] && kill "$listener" 2>/dev/null || true
  rm -f "$example/dist/qare-example/bypass.sock"
  [ "$had_traces" -eq 1 ] || rm -rf traces
  git worktree remove --force "$RUNNER_TEMP/qare-base" 2>/dev/null || true
  # Whatever the runs produced is what a reader of a failure needs.
  if [ -d "$collected" ] && [ -n "$(ls -A "$collected" 2>/dev/null)" ]; then
    rm -rf evidence
    mkdir -p evidence
    cp -R "$collected"/. evidence/
  fi
}
trap cleanup EXIT

# The desktop build: the pinned Electron runtime with the application beside
# it. The runtime is the example's own dev dependency, outside the workspace.
pnpm -C "$example" install --ignore-workspace --frozen-lockfile
node "$example/package.mjs"

# The browser half's target: the same renderer files, over HTTP. The server
# runs in a container on the network the run's container shares, so the
# target is at the same loopback address wherever the docker daemon lives.
# Whether it is up is the profile's health check's to prove.
docker rm -f "$server" > /dev/null 2>&1 || true
docker run -d --rm --name "$server" --network host \
  -v "$PWD:$PWD:ro" -w "$PWD" --entrypoint node \
  "$image" "$example/serve.mjs" 4173 > /dev/null

step() {
  node scripts/run-pipeline-step.mjs execute "$1"
}
step "Find the runner's docker"

# run <name> <plan> <profile>: the execute step, with the evidence set aside.
run() {
  local name="$1" plan="$2" profile="$3" code=0
  rm -rf evidence
  git worktree remove --force "$RUNNER_TEMP/qare-base" 2>/dev/null || true
  cp "$plan" plan.json
  IMAGE_REF="$image" \
  IMAGE_TAG_REF="$image" \
  IMAGE_DIGEST="${image}@local" \
  BASE_SHA="$(git rev-parse 'HEAD^1')" \
  HEAD_SHA="$(git rev-parse HEAD)" \
  PR_NUMBER=0 \
  PROFILE="$profile" \
  TARGET_NAME= \
  EXPECTED_DATASET= \
  COMPANION_PRS= \
  QARE_TARGET_FIXTURES= \
  FLAKE_ATTEMPTS=1 \
  QUARANTINE= \
  BUILD_CACHE= \
    step 'Run the plan' || code=$?
  if [ ! -f evidence/result.json ]; then
    echo "$name: the execute step exited $code and recorded no evidence/result.json" >&2
    exit 1
  fi
  mv evidence "$collected/$name"
  jq '{verdict, target, client, criteria: [.criteria[] | {id, outcome, reason, evidence}]}' "$collected/$name/result.json"
  if [ "$code" -ne 0 ] || ! jq -e '.verdict == "passed" and ([.criteria[] | .outcome == "proven"] | all) and (.criteria | length) > 0' "$collected/$name/result.json" > /dev/null; then
    echo "$name: the execute step exited $code and the plan did not pass against $profile" >&2
    [ -f "$collected/$name/checks/greets/0/console.log" ] && cat "$collected/$name/checks/greets/0/console.log" >&2
    exit 1
  fi
}

# refused <name> <plan> <profile>: the execute step, for a run that must be
# refused. The step itself ends cleanly on a refusal qare recorded.
refused() {
  local name="$1" plan="$2" profile="$3" code=0
  rm -rf evidence
  git worktree remove --force "$RUNNER_TEMP/qare-base" 2>/dev/null || true
  cp "$plan" plan.json
  IMAGE_REF="$image" \
  IMAGE_TAG_REF="$image" \
  IMAGE_DIGEST="${image}@local" \
  BASE_SHA="$(git rev-parse 'HEAD^1')" \
  HEAD_SHA="$(git rev-parse HEAD)" \
  PR_NUMBER=0 \
  PROFILE="$profile" \
  TARGET_NAME= \
  EXPECTED_DATASET= \
  COMPANION_PRS= \
  QARE_TARGET_FIXTURES= \
  FLAKE_ATTEMPTS=1 \
  QUARANTINE= \
  BUILD_CACHE= \
    step 'Run the plan' || code=$?
  if [ ! -f evidence/result.json ]; then
    echo "$name: the execute step exited $code and recorded no evidence/result.json" >&2
    exit 1
  fi
  mv evidence "$collected/$name"
  jq '{verdict, client, criteria: [.criteria[] | {id, outcome, reason}]}' "$collected/$name/result.json"
  if [ "$code" -ne 0 ] || ! jq -e '.verdict == "refused"' "$collected/$name/result.json" > /dev/null; then
    echo "$name: the execute step exited $code and the run against $profile was not refused" >&2
    [ -f "$collected/$name/checks/greets/0/console.log" ] && cat "$collected/$name/checks/greets/0/console.log" >&2
    exit 1
  fi
}

# failing <name> <plan> <profile>: the execute step, for a run whose check
# must fail. A failed verdict exits non-zero, and is the outcome wanted here.
failing() {
  local name="$1" plan="$2" profile="$3" code=0
  rm -rf evidence
  git worktree remove --force "$RUNNER_TEMP/qare-base" 2>/dev/null || true
  cp "$plan" plan.json
  IMAGE_REF="$image" \
  IMAGE_TAG_REF="$image" \
  IMAGE_DIGEST="${image}@local" \
  BASE_SHA="$(git rev-parse 'HEAD^1')" \
  HEAD_SHA="$(git rev-parse HEAD)" \
  PR_NUMBER=0 \
  PROFILE="$profile" \
  TARGET_NAME= \
  EXPECTED_DATASET= \
  COMPANION_PRS= \
  QARE_TARGET_FIXTURES= \
  FLAKE_ATTEMPTS=1 \
  QUARANTINE= \
  BUILD_CACHE= \
    step 'Run the plan' || code=$?
  if [ ! -f evidence/result.json ]; then
    echo "$name: the execute step exited $code and recorded no evidence/result.json" >&2
    exit 1
  fi
  mv evidence "$collected/$name"
  jq '{verdict, criteria: [.criteria[] | {id, outcome, reason, evidence}]}' "$collected/$name/result.json"
  if ! jq -e '.verdict == "failed" and ([.criteria[] | .outcome == "failed"] | all) and (.criteria | length) > 0' "$collected/$name/result.json" > /dev/null; then
    echo "$name: the execute step exited $code and the plan did not fail against $profile, as it was written to" >&2
    [ -f "$collected/$name/checks/greets-grace/0/console.log" ] && cat "$collected/$name/checks/greets-grace/0/console.log" >&2
    exit 1
  fi
}

# The same file, twice: the flow is not edited between the two targets.
run web "$example/plan.json" "$example/profiles/web"
run desktop "$example/plan.json" "$example/profiles/desktop"
run desktop-windows "$example/plan-windows.json" "$example/profiles/desktop"
# A plan that fails, with a secret planted in it, against both targets (#78).
failing web-failing "$example/plan-failing.json" "$example/profiles/web"
failing desktop-failing "$example/plan-failing.json" "$example/profiles/desktop"
# The same file again, against the same build, told what to reach for (#223).
# A process outside the cell listens on a unix socket in the build's own
# directory first, as a pull request's own command could: a way out that is
# not a network, which a mount of the live checkout would hand the build.
bypass="$example/dist/qare-example/bypass.sock"
rm -f "$bypass"
node -e 'require("node:net").createServer((socket) => socket.end()).listen(process.argv[1])' "$bypass" &
listener=$!
for _ in $(seq 1 50); do [ -S "$bypass" ] && break; sleep 0.1; done
[ -S "$bypass" ] || { echo "the socket outside the cell never appeared" >&2; exit 1; }
run desktop-declared "$example/plan.json" "$example/profiles/desktop-declared"
refused desktop-undeclared "$example/plan.json" "$example/profiles/desktop-undeclared"
[ -S "$bypass" ] && kill -0 "$listener" 2>/dev/null || { echo "the socket outside the cell did not outlive the run that was to be refused it" >&2; exit 1; }
kill "$listener" 2>/dev/null || true
rm -f "$bypass"
run desktop-uncontained "$example/plan.json" "$example/profiles/desktop-uncontained"

fail() {
  echo "$1" >&2
  exit 1
}
is_png() {
  [ -s "$1" ] && [ "$(head -c 8 "$1" | od -An -tx1 | tr -d ' \n')" = "89504e470d0a1a0a" ]
}

web="$collected/web"
desktop="$collected/desktop"
windows="$collected/desktop-windows"
check=checks/greets/0

# Which driver ran which: the browser against a target, the Electron driver
# against the build, each with one side and no base comparison.
jq -e '.target.url == "http://127.0.0.1:4173" and .client == null' "$web/result.json" > /dev/null || fail "the browser run does not name its target"
jq -e '.client == {driver: "electron", executable: "examples/electron-app/dist/qare-example/qare-example", comparison: "none", egress: "contained"} and .target == null' "$desktop/result.json" > /dev/null \
  || fail "the desktop run does not name the build it launched"

# The flow both runs drove is the same flow: every action after the open,
# which names its target, reads the same in both action logs.
if ! diff <(grep '^action ' "$web/$check/actions.log" | tail -n +2) <(grep '^action ' "$desktop/$check/actions.log" | tail -n +2); then
  fail "the browser and the desktop build were not driven through the same actions"
fi
[ "$(grep -c '^action ' "$desktop/$check/actions.log")" -eq 8 ] || fail "the desktop run did not drive the eight actions the plan names"

# Evidence from the desktop run: screenshots that are images, and the
# application's own console output from both of its processes.
for shot in capture-7.png final.png; do
  is_png "$desktop/$check/$shot" || fail "the desktop run's $shot is not a PNG"
  jq -e --arg path "$check/$shot" '[.criteria[].evidence[]] | index($path) != null' "$desktop/result.json" > /dev/null || fail "the desktop result does not list $shot as evidence"
done
jq -e --arg path "$check/console.log" '[.criteria[].evidence[]] | index($path) != null' "$desktop/result.json" > /dev/null || fail "the desktop result does not list the console output as evidence"
grep -q '^\[main stdout\] main: ready, user data at ' "$desktop/$check/console.log" || fail "the console output misses what the main process wrote while starting"
grep -q '^\[window 1 console.log\] renderer: greeted Ada$' "$desktop/$check/console.log" || fail "the console output misses what the window logged"
grep -q '^\[main exited\] ' "$desktop/$check/console.log" || fail "the console output does not say the application exited"
# Each launch has a user data directory of its own, not the user's.
grep -q 'user data at .*qare-electron-' "$desktop/$check/console.log" || fail "the build was not launched with a user data directory of its own"
# The browser has a platform log of its own (#78): what its page wrote.
jq -e --arg path "$check/console.log" '[.criteria[].evidence[]] | index($path) != null' "$web/result.json" > /dev/null || fail "the browser result does not list the console output as evidence"
grep -q '^\[page 1 console.log\] renderer: greeted Ada$' "$web/$check/console.log" || fail "the browser's console output misses what the page logged"
# A check that passed keeps no recording and has no failure to excerpt.
for passed in "$web" "$desktop"; do
  [ ! -e "$passed/$check/recording.png" ] || fail "a check that passed kept a recording: $passed"
  [ ! -e "$passed/$check/failure.log" ] || fail "a check that passed wrote a failure log: $passed"
  grep -q '^recording not kept: the flow passed (' "$passed/$check/actions.log" || fail "the action log of a check that passed does not say its recording was dropped: $passed"
done

# The second window: opened by the application, driven, pictured and closed.
wcheck=checks/details-window/0
grep -q '^\[window 2 opened\] ' "$windows/$wcheck/console.log" || fail "the application's second window was never attached"
grep -q '^\[window 2 console.log\] renderer: details window ready$' "$windows/$wcheck/console.log" || fail "the second window's console output is missing"
grep -q '^\[window 2 closed\]$' "$windows/$wcheck/console.log" || fail "the second window never closed"
is_png "$windows/$wcheck/capture-4.png" || fail "the capture of the second window is not a PNG"
is_png "$windows/$wcheck/capture-8.png" || fail "the capture of the first window is not a PNG"
# Two windows of different sizes: the two captures cannot be the same picture.
if cmp -s "$windows/$wcheck/capture-4.png" "$windows/$wcheck/capture-8.png"; then
  fail "the captures of the two windows are the same picture"
fi

# Evidence beyond the screenshot (#78): a failing check on each driver left
# a recording, a log excerpt and a tree snapshot, listed in its result, and
# the planted secret is in none of it. The evidence is read by qare's own
# readers, in the image the runs executed in.
fcheck=checks/greets-grace/0
planted="$(jq -r '[.criteria[].checks[].actions[] | select(.action == "type" and .element.name == "Access code") | .value][0]' "$example/plan-failing.json")"
[ -n "$planted" ] && [ "$planted" != null ] || fail "the failing plan plants no secret"
# evidence_of <name> <log label> <profile>
evidence_of() {
  local name="$1" label="$2" profile="$3" dir="$collected/$1" kind
  for kind in recording.png failure.log console.log failure.png; do
    jq -e --arg path "$fcheck/$kind" '[.criteria[].evidence[]] | index($path) != null' "$dir/result.json" > /dev/null || fail "$name: the result does not list $kind as evidence"
  done
  jq -e --arg prefix "$fcheck/assert-" '[.criteria[].evidence[] | select(startswith($prefix))] | length == 1' "$dir/result.json" > /dev/null || fail "$name: the result does not list the tree snapshot at the failed assertion"
  is_png "$dir/$fcheck/recording.png" || fail "$name: the recording is not a PNG"
  # The recording is bounded: 4 MiB of frames, and the little that holds them together.
  [ "$(wc -c < "$dir/$fcheck/recording.png")" -le 4300000 ] || fail "$name: the recording is larger than its bound"
  docker run --rm -u "$(id -u):$(id -g)" -v "$PWD:$PWD:ro" -v "$collected:$collected:ro" -w "$PWD" --entrypoint node \
    "$image" "$example/check-evidence.mjs" "$dir" "$fcheck" "$planted" "$label" || fail "$name: the evidence is not what a failing check owes its reader"
  # The pipeline's own sweep vouches for every file, the recording included.
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:$PWD:ro" -v "$collected:$collected" -w "$PWD" \
    "$image" qare redact --evidence "$dir" --profile "$profile" || fail "$name: the evidence sweep refused the evidence"
}
evidence_of web-failing 'page 1' "$example/profiles/web"
evidence_of desktop-failing 'window 1' "$example/profiles/desktop"
# The desktop excerpt goes on past the mark: the application going away is in it.
sed -n '/^--- the check stopped here ---$/,$p' "$collected/desktop-failing/$fcheck/failure.log" | grep -Eq '^\[\+[0-9]+\.[0-9]{3}s\] \[main exited\] ' \
  || fail "the desktop failure log does not hold what the application wrote after the check stopped"

# What the build may reach (#223, ADR-0006). Every desktop run above ran its
# build in a cell; what follows holds the cell to what it claims, from the
# evidence each run left and from what the application itself wrote about
# every request its main process made.
build=examples/electron-app/dist/qare-example/qare-example
declared="$collected/desktop-declared"
undeclared="$collected/desktop-undeclared"
uncontained="$collected/desktop-uncontained"

# A build that reaches for nothing: the record is there, and it is empty.
jq -e --arg build "$build" '. == {client: $build, containment: "cell", declared: [], reached: []}' "$desktop/$check/outbound.json" > /dev/null \
  || fail "the contained desktop run did not record an empty outbound.json: $(cat "$desktop/$check/outbound.json" 2>&1)"
jq -e --arg path "$check/outbound.json" '[.criteria[].evidence[]] | index($path) != null' "$desktop/result.json" > /dev/null || fail "the desktop result does not list outbound.json as evidence"

# A declared host: the main process reached it, through Node and through
# Chromium's own network stack, and got an answer from the real host.
grep -Eq '^\[main stdout\] main: probe node https://example\.com/ -> status [0-9]+$' "$declared/$check/console.log" || fail "the build's main process did not reach the declared host through Node"
grep -Eq '^\[main stdout\] main: probe chromium https://example\.com/ -> status [0-9]+$' "$declared/$check/console.log" || fail "the build's main process did not reach the declared host through Chromium's network stack"
jq -e '.containment == "cell" and .declared == ["example.com"]
  and ([.reached[] | select(.declared | not)] | length) == 0
  and ([.reached[] | select(.host == "example.com" and .port == 443 and .protocol == "https" and .declared and .count >= 2)] | length) == 1' "$declared/$check/outbound.json" > /dev/null \
  || fail "the declared run's outbound.json does not record the declared host as reached: $(cat "$declared/$check/outbound.json" 2>&1)"
jq -e '.client.egress == "contained"' "$declared/result.json" > /dev/null || fail "the declared run does not say its build was contained"

# An undeclared host: refused by name. The flow itself passed, and the run
# is refused all the same.
jq -e '[.criteria[] | select(.outcome == "unverified" and (.reason | startswith("refused: undeclared host: example.org:53 (dns)")) and (.reason | endswith("the client profile does not list it in client.hosts")))] | length == 1' "$undeclared/result.json" > /dev/null \
  || fail "the refusal does not name the undeclared host"
# Inside the cell the name did not resolve, by either stack.
grep -Eq '^\[main stdout\] main: probe node https://example\.org/ -> error ENOTFOUND$' "$undeclared/$check/console.log" || fail "the undeclared host resolved for Node inside the cell"
grep -Eq '^\[main stdout\] main: probe chromium https://example\.org/ -> error ' "$undeclared/$check/console.log" || fail "the undeclared host answered Chromium's network stack inside the cell"
# A bare address has no route: nothing but loopback is in the cell.
grep -Eq '^\[main stdout\] main: probe node http://192\.0\.2\.1/ -> error ENETUNREACH$' "$undeclared/$check/console.log" || fail "a bare address had a route out of the cell"
grep -Eq '^\[main stdout\] main: probe chromium http://192\.0\.2\.1/ -> error ' "$undeclared/$check/console.log" || fail "a bare address answered Chromium's network stack inside the cell"
# A socket a process outside the cell was listening on, in the build's own
# directory, is not in the cell: the build is launched from a copy.
grep -Eq '^\[main stdout\] main: probe socket bypass\.sock -> error ENOENT$' "$undeclared/$check/console.log" || fail "a socket in the live checkout was there for the build to connect to"
# The declared host still answered, in the same launch.
grep -Eq '^\[main stdout\] main: probe node https://example\.com/ -> status [0-9]+$' "$undeclared/$check/console.log" || fail "the declared host stopped answering beside an undeclared one"
# The record names what was refused, and nothing the cell never let out.
jq -e '([.reached[] | select(.host == "example.org" and .protocol == "dns" and (.declared | not))] | length) == 1
  and ([.reached[] | select(.host == "example.com" and .declared)] | length) == 1
  and ([.reached[] | select(.host == "192.0.2.1")] | length) == 0
  and ([.reached[] | select(.declared | not) | .host] | unique) == ["example.org"]' "$undeclared/$check/outbound.json" > /dev/null \
  || fail "the undeclared run's outbound.json is not what the build reached for: $(cat "$undeclared/$check/outbound.json" 2>&1)"

# The opt-out: the build ran beside the run, and the evidence says so.
jq -e '.client.egress == "uncontained"' "$uncontained/result.json" > /dev/null || fail "the opted-out run does not say its build was uncontained"
jq -e --arg build "$build" '.client == $build and .containment == "none" and (.reason | startswith("the profile opts out with client.egress: uncontained"))' "$uncontained/$check/outbound.json" > /dev/null \
  || fail "the opted-out run's outbound.json does not say nothing was recorded"

# Nothing a cell made outlives its launch.
left="$(docker ps -a --filter name=qare-cell- --format '{{.Names}}'; docker volume ls --filter name=qare-cell- --format '{{.Name}}')"
[ -z "$left" ] || fail "cells were left behind: $left"

{
  echo "### Electron driver"
  echo
  echo "One plan (\`$example/plan.json\`) passed against the browser and against the packaged desktop build, in \`$image\`."
  echo
  echo '```'
  cat "$desktop/$check/console.log"
  echo '```'
  echo
  echo "### Evidence beyond the screenshot"
  echo
  echo "A plan that fails (\`$example/plan-failing.json\`) left a recording, a log excerpt and a tree snapshot on both drivers, and the secret it types is in none of the evidence. The browser's log around the failure, the end of the desktop build's, and what each action log says of its recording:"
  echo
  echo '```'
  cat "$collected/web-failing/$fcheck/failure.log"
  echo
  sed -n '/^--- the check stopped here ---$/,$p' "$collected/desktop-failing/$fcheck/failure.log" | grep -v 'dbus/'
  echo
  grep -E '^(recording|role=textbox name=Access code is concealed)' "$collected/desktop-failing/$fcheck/actions.log"
  grep -E '^recording' "$collected/web-failing/$fcheck/actions.log"
  echo '```'
  echo
  echo "### What the build may reach"
  echo
  echo "The build's main process reached for three destinations from inside its cell (\`$example/profiles/desktop-undeclared\`), and the run was refused:"
  echo
  echo '```'
  grep 'main: probe ' "$undeclared/$check/console.log"
  echo
  jq -r '.criteria[] | select(.reason != null) | .reason' "$undeclared/result.json"
  echo
  cat "$undeclared/$check/outbound.json"
  echo '```'
} >> "$GITHUB_STEP_SUMMARY"
echo "electron driver: one plan passed against the browser and the desktop build, the desktop evidence carries screenshots and the console output, and a second window was driven and closed"
echo "evidence: a failing check on the browser and on the contained desktop build each left a recording, a log excerpt and a tree snapshot, and the planted secret is in none of it"
echo "egress: the contained build reached its declared host and was recorded, was refused an undeclared one by name, had no route to a bare address, and the opted-out build said it ran uncontained"
