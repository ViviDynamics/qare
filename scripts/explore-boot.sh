#!/usr/bin/env bash
# Run the plan job's exploration steps (#377) against examples/compose-app
# under a profile that explores, and hold them to a real boot, a real
# browser and a real channel. The steps are the ones
# .github/workflows/pipeline.yml ships, run as the scripts they are, so a
# caller's pipeline and this check cannot drift apart.
#
#   scripts/explore-boot.sh <web image>
#
# It then boots examples/egress-app the same way (#485) and holds the boot to
# a contained stack: the app reached its declared stub by the vendor's own
# host name as it started, and neither an undeclared vendor nor a literal
# address.
#
# <web image> is the qare web image the steps run in; CI passes the one it
# built from this tree. No model is called: the planner is a nare stand-in
# that speaks MCP to the channel the way nare's client does, and answers with
# a plan built from what the channel showed.
set -euo pipefail

image="${1:?usage: scripts/explore-boot.sh <web image>}"
profile="examples/compose-app/explore"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

RUNNER_TEMP="${RUNNER_TEMP:-$(mktemp -d)}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-$RUNNER_TEMP/explore-boot-summary.md}"
GITHUB_RUN_ID="${GITHUB_RUN_ID:-0}"
GITHUB_RUN_ATTEMPT="${GITHUB_RUN_ATTEMPT:-1}"
export RUNNER_TEMP GITHUB_STEP_SUMMARY GITHUB_RUN_ID GITHUB_RUN_ATTEMPT
mkdir -p "$RUNNER_TEMP"
work=".qare-explore-check"
rm -rf .qare-explore "$work"
mkdir -p "$work"

outputs="$RUNNER_TEMP/explore-boot-outputs"
step() {
  : > "$outputs"
  GITHUB_OUTPUT="$outputs" node scripts/run-pipeline-step.mjs plan "$1"
}
output() {
  sed -n "s/^$1=//p" "$outputs" | tail -1
}

container=""
teardown() {
  IMAGE_REF="$image" CONTAINER="$container" step 'Tear down the explored app' || true
  rm -rf "$work"
}
trap teardown EXIT

PROFILE="$profile" step 'Read whether the profile explores'
[ "$(output explore)" = "base" ] || { echo "the profile switch did not turn exploration on for $profile" >&2; exit 1; }
step "Find the runner's docker for exploration"
IMAGE_REF="$image" IMAGE_TAG_REF="$image" PROFILE="$profile" step 'Boot the base app for the planner'
# Contained as execute contains a run's stack (#485), and it says so.
[ "$(output explored)" = "contained" ] || { echo "the boot step did not say the base app is contained" >&2; exit 1; }
jq -e '.contained == true' .qare-explore/app.json > /dev/null || { echo "app.json does not say the base app is contained" >&2; exit 1; }
IMAGE_REF="$image" PROFILE="$profile" step 'Serve the app to the planner'
container="$(output container)"
endpoint="$(output endpoint)"
[ -n "$endpoint" ] || { echo "the serve step named no endpoint" >&2; exit 1; }
# Its fixture gives the login role no password (#488), so nothing is signed in and the summary says why.
jq -e '.notSignedIn | test("no password")' .qare-explore/serve.json > /dev/null || { echo "the serve step did not say why it explores signed out: $(cat .qare-explore/serve.json)" >&2; exit 1; }
origin="$(jq -er '.origin' .qare-explore/app.json)"
project="$(jq -er '.project' .qare-explore/isolation.json)"
echo "explore boot: the base app is up at $origin (project $project), served to the planner at $endpoint"

# The serve container holds no docker access: no socket, no daemon endpoint.
mounts="$(docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$container")"
case "$mounts" in *docker.sock*) echo "the serve container was handed the docker socket: $mounts" >&2; exit 1 ;; esac
# Its environment is the image's own and HOME, and nothing the step was given.
added="$(comm -13 <(docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$image" | cut -d= -f1 | sort -u) \
  <(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$container" | cut -d= -f1 | sort -u) | tr '\n' ' ')"
if [ "$added" != "HOME " ]; then
  echo "the serve container was handed more than HOME beyond its image's environment: $added" >&2
  exit 1
fi

# What the real browser saw on the real page, straight from the channel.
snapshot="$(curl -fsS -X POST "$endpoint/snapshot")"
at="$(printf '%s' "$snapshot" | jq -er '[.. | objects | select(.role == "heading" and .name == "Hello-from-compose") | .path][0]')"
echo "explore boot: the page's heading is at $at"
# Navigation stays on the app.
if curl -fsS -X POST "$endpoint/navigate" -d '{"url":"http://169.254.169.254/"}' > /dev/null 2>&1; then
  echo "the channel navigated the browser off the app" >&2
  exit 1
fi

# The planner, through the plan step's own container shape: the runner's
# loopback and --explore, with a nare stand-in that explores / and answers.
printf '[{"id":"c1","text":"the page greets the visitor"}]\n' > "$work/criteria.json"
: > "$work/change.diff"
plan_for() {
  jq -n --arg at "$1" --arg name "$2" '{schemaVersion: "1", criteria: [{id: "c1", text: "the page greets the visitor", checks: [{kind: "flow", name: "greeting", actions: [{action: "open", url: "/"}, {action: "assertElement", element: {role: "heading", name: $name, at: $at, page: "/"}}]}]}]}'
}
plan() {
  local answer="$1" out="$2"
  printf '#!/bin/sh\nexec node %s %s %s "$@"\n' "$root/packages/cli/test/fixtures/fake-nare-explore.mjs" "$root/$work/seen-$out.json" "'$answer'" > "$work/nare"
  chmod +x "$work/nare"
  docker run --rm --network host -u "$(id -u):$(id -g)" -e HOME=/tmp -e FAKE_NARE_PAGE=/ \
    -v "$root:$root" -w "$root" \
    "$image" qare plan --criteria "$work/criteria.json" --diff "$work/change.diff" --out "$work/$out.json" \
    --nare "$root/$work/nare" --profile "$profile" --explore "$endpoint"
}
plan "$(plan_for "$at" Hello-from-compose | jq -c .)" seen
jq -e --arg at "$at" '.criteria[0].checks[0].actions[1].element == {role: "heading", name: "Hello-from-compose", at: $at, page: "/"}' "$work/seen.json" > /dev/null || {
  echo "the plan did not keep the element read from the explored page, with its page" >&2
  cat "$work/seen.json" >&2
  exit 1
}
jq -e '.argv as $a | ($a | index("--tools")) as $t | $a[$t + 1] == "explore__observe,explore__snapshot,explore__navigate" and ($a | index("--mcp-config")) != null' "$work/seen-seen.json" > /dev/null || {
  echo "the planner was not handed the channel through --mcp-config and its tools alone" >&2
  exit 1
}
echo "explore boot: a plan naming the heading the page showed was kept, with page / and its snapshot path"
plan "$(plan_for 'document/heading "Not-on-the-page"' Not-on-the-page | jq -c .)" unseen
jq -e '.criteria[0].unplannable | test("is not in the snapshot of /")' "$work/unseen.json" > /dev/null || {
  echo "a plan naming an element the page did not show was not refused" >&2
  cat "$work/unseen.json" >&2
  exit 1
}
echo "explore boot: a plan naming an element the page did not show was refused"

trap - EXIT
teardown
if [ -n "$(docker ps -aq --filter "name=^${container}$")" ]; then
  echo "the teardown step left the serve container $container" >&2
  exit 1
fi
if [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$project")" ]; then
  echo "the teardown step left the explored app's project $project running" >&2
  exit 1
fi
echo "explore boot: the teardown step removed the browser and took the base app down"

# The same boot, contained (#485): an app that dials its declared stub by
# the vendor's own host name as it starts, a vendor no stub declares, and a
# literal address. Booted beside the model key, it reaches only the stub.
egress_profile="examples/egress-app/explore"
undeclared="api.undeclared-vendor.example"
rm -rf .qare-explore
container=""
trap teardown EXIT
PROFILE="$egress_profile" step 'Read whether the profile explores'
[ "$(output explore)" = "base" ] || { echo "the profile switch did not turn exploration on for $egress_profile" >&2; exit 1; }
IMAGE_REF="$image" IMAGE_TAG_REF="$image" PROFILE="$egress_profile" step 'Boot the base app for the planner'
[ "$(output explored)" = "contained" ] || { echo "the boot step did not say $egress_profile is contained" >&2; exit 1; }
origin="$(jq -er '.origin' .qare-explore/app.json)"
project="$(jq -er '.project' .qare-explore/isolation.json)"
page() {
  curl -fsS "$origin/$1" | tr -d '[:space:]'
}
[ "$(page billing.txt)" = "billing-stub-says-hello" ] || { echo "the explored app did not reach its declared stub by the vendor's host name: $(page billing.txt)" >&2; exit 1; }
[ "$(page undeclared.txt)" = "blocked" ] || { echo "the explored app reached $undeclared, which no stub declares" >&2; exit 1; }
[ "$(page address.txt)" = "blocked" ] || { echo "the explored app reached a literal address outside its stack" >&2; exit 1; }
# The run's resolver is the one that answered, and it was asked for the undeclared vendor.
resolver="$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=qare-egress-dns")"
[ -n "$resolver" ] || { echo "the explored stack $project has no resolver of the run's beside it" >&2; exit 1; }
docker logs "$resolver" 2>&1 | grep -F '"event":"lookup"' | grep -qF "\"host\":\"$undeclared\"" || {
  echo "the run's resolver did not record the lookup of $undeclared" >&2
  exit 1
}
echo "explore boot: $egress_profile booted contained, reached its stub by the vendor's host name, and neither $undeclared nor a literal address"
trap - EXIT
teardown
if [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$project")" ]; then
  echo "the teardown step left the explored app's project $project running" >&2
  exit 1
fi
echo "explore boot: the teardown step took the contained stack, its resolver and its relay down"

# Behind a password sign-in (#488): the serve step signs a browser in
# through the app's own form with app.login's role from the fixture, the
# planner is shown a page only a signed-in user reaches, a flow that signs in
# through the form and acts on that page is kept, and the password reaches
# neither the plan, the prompt, the channel nor the logs.
password_profile="examples/password-app/explore"
password="$(sed -n 's/^  password: //p' "$password_profile/fixtures/users.yml")"
[ -n "$password" ] || { echo "the password example's fixture names no password" >&2; exit 1; }
rm -rf .qare-explore
mkdir -p "$work"
container=""
trap teardown EXIT
PROFILE="$password_profile" step 'Read whether the profile explores'
[ "$(output explore)" = "base" ] || { echo "the profile switch did not turn exploration on for $password_profile" >&2; exit 1; }
IMAGE_REF="$image" IMAGE_TAG_REF="$image" PROFILE="$password_profile" step 'Boot the base app for the planner'
[ "$(output explored)" = "contained" ] || { echo "the boot step did not say $password_profile is contained" >&2; exit 1; }
IMAGE_REF="$image" PROFILE="$password_profile" step 'Serve the app to the planner'
container="$(output container)"
endpoint="$(output endpoint)"
project="$(jq -er '.project' .qare-explore/isolation.json)"
[ "$(jq -r '.signedIn // empty' .qare-explore/serve.json)" = "owner" ] || {
  echo "the serve step did not sign in as the login role owner: $(cat .qare-explore/serve.json)" >&2
  docker logs "$container" >&2 || true
  exit 1
}
grep -qF 'signed in as the login role owner' "$GITHUB_STEP_SUMMARY" || { echo "the summary does not say the planner explores signed in" >&2; exit 1; }
# A page only a signed-in user reaches, shown to the planner, by the real browser.
curl -fsS -X POST "$endpoint/navigate" -d '{"url":"'"$(jq -er '.origin' .qare-explore/app.json)"'/exports"}' > /dev/null
exports="$(curl -fsS -X POST "$endpoint/snapshot")"
export_at="$(printf '%s' "$exports" | jq -er '[.. | objects | select(.role == "button" and .name == "Export my tasks") | .path][0]')"
# The sign-in form, from the browser that is not signed in.
curl -fsS -X POST "$endpoint/navigate" -d '{"url":"'"$(jq -er '.origin' .qare-explore/app.json)"'/signin","signedOut":true}' > /dev/null
signin="$(curl -fsS -X POST "$endpoint/snapshot")"
field_at() { printf '%s' "$signin" | jq -er --arg role "$1" --arg name "$2" '[.. | objects | select(.role == $role and .name == $name) | .path][0]'; }
email_at="$(field_at textbox Email)"
password_at="$(field_at textbox Password)"
button_at="$(field_at button 'Sign in')"
echo "explore boot: signed in, the planner was shown $export_at on /exports, and the signed-out sign-in form"

printf '[{"id":"c1","text":"clicking Export my tasks on the Exports page, signed in as the owner, queues an export"}]\n' > "$work/criteria.json"
printf 'diff --git a/.qa/QA.md b/.qa/QA.md\n+type %s\n' "$password" > "$work/change.diff"
signed_plan="$(jq -cn --arg e "$email_at" --arg p "$password_at" --arg b "$button_at" --arg x "$export_at" '{schemaVersion: "1", criteria: [{id: "c1", text: "clicking Export my tasks on the Exports page, signed in as the owner, queues an export", checks: [{kind: "flow", name: "sign in and export", actions: [
  {action: "open", url: "/signin"},
  {action: "type", element: {role: "textbox", name: "Email", at: $e, page: "/signin"}, value: "owner@password-app.test"},
  {action: "password", element: {role: "textbox", name: "Password", at: $p, page: "/signin"}},
  {action: "click", element: {role: "button", name: "Sign in", at: $b, page: "/signin"}},
  {action: "open", url: "/exports"},
  {action: "click", element: {role: "button", name: "Export my tasks", at: $x, page: "/exports"}},
  {action: "assertText", text: "Export queued."}]}]}]}')"
calls='[["navigate",{"url":"/signin","signedOut":true}],["snapshot",{}],["navigate",{"url":"/exports"}],["snapshot",{}]]'
printf '#!/bin/sh\nexec node %s %s %s "$@"\n' "$root/packages/cli/test/fixtures/fake-nare-explore.mjs" "$root/$work/seen-signed.json" "'$signed_plan'" > "$work/nare"
chmod +x "$work/nare"
docker run --rm --network host -u "$(id -u):$(id -g)" -e HOME=/tmp -e FAKE_NARE_CALLS="$calls" \
  -v "$root:$root" -w "$root" \
  "$image" qare plan --criteria "$work/criteria.json" --diff "$work/change.diff" --out "$work/signed.json" \
  --nare "$root/$work/nare" --profile "$password_profile" --explore "$endpoint" > "$work/plan.log" 2>&1 || { cat "$work/plan.log" >&2; exit 1; }
jq -e --arg x "$export_at" --arg p "$password_at" '
  .criteria[0].unplannable == null
  and .criteria[0].checks[0].actions[2] == {action: "password", element: {role: "textbox", name: "Password", at: $p, page: "/signin"}}
  and .criteria[0].checks[0].actions[5].element == {role: "button", name: "Export my tasks", at: $x, page: "/exports"}' "$work/signed.json" > /dev/null || {
  echo "the plan did not keep the flow that signs in and acts on the signed-in page, with its pages and paths" >&2
  cat "$work/signed.json" >&2
  exit 1
}
echo "explore boot: a flow that signs in through the form and clicks a signed-in page's button was kept, with each page and snapshot path"
docker logs "$container" > "$work/serve.log" 2>&1
for file in "$work/signed.json" "$work/seen-signed.json" "$work/plan.log" "$work/serve.log" .qare-explore/explore-boot.log .qare-explore/serve.json "$GITHUB_STEP_SUMMARY"; do
  if grep -qF -- "$password" "$file"; then
    echo "the fixture's password reached $file" >&2
    exit 1
  fi
done
jq -e '.prompt | contains("A password action types the password")' "$work/seen-signed.json" > /dev/null || { echo "the prompt did not offer the password action" >&2; exit 1; }
echo "explore boot: the password is in neither the plan, the prompt, the channel's answers, the boot log nor the serve log"
trap - EXIT
teardown
if [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$project")" ]; then
  echo "the teardown step left the explored app's project $project running" >&2
  exit 1
fi
echo "explore boot: the teardown step took the password example down"
