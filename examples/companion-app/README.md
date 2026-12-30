# Check a shop and its catalogue together

The shop in `compose.yaml` starts on the current checkout. It reads
`/build.json` from an API built in a second repository and serves it
on the shop's own port. The [profile](.qa/config.yml) replaces the
local `api` build with the catalogue publisher's image.

## Try it with local images

From the QARE repository root with Docker Compose, Node and pnpm installed,
run the same exercise as the Compose CI job.

```sh
pnpm install --frozen-lockfile
pnpm --filter ./packages/core build
docker build --load -f images/core/Dockerfile -t qare-core:ci .
node scripts/companion-boot.mjs qare-core:ci
```

The script builds two copies of the [catalogue fixture](api/Dockerfile)
and publishes them to a temporary registry on Docker's loopback interface.
It substitutes that registry and synthetic GitHub commit responses for
`acme/api`. Docker pulls the images, QARE boots the shop and the API, and
the checks read the actual HTTP response from the shop.

Look for the two JSON results. The first expects the default catalogue
commit on both sides. The second expects the paired commit. In that run
the base fails that expectation and the head proves it. Both runs must
pass, and the API digests must differ only in the paired run.

## Use your own second repository

Replace `acme/api` and the registry path in the profile. Publish an API
image for each commit with the full commit in its tag. The API must
listen on port 8080 and return `{"revision":"<full commit>"}` at
`/build.json` for this example. Include the OCI revision label in the
image so QARE can check the publisher's claim.

Run this from a checkout that has the profile on both sides. Choose a
base commit in the shop's history and fresh evidence directories.

```sh
shop_check() {
  output=$1
  shift
  qare run --plan examples/companion-app/plan.json --id shop \
    --repo . --profile examples/companion-app/.qa \
    --base "$(git rev-parse HEAD^)" --head "$(git rev-parse HEAD)" \
    --evidence "$output" "$@"
}

shop_check evidence-default
shop_check evidence-paired --pairs api=13
```

For a job file, use `"pairs": {"api": 13}`. In the reusable workflow,
set `companion-prs: "api=13"` in `with`. A pair selects PR 13 in the
catalogue repository for the head. Leave the option out to use the same
`main` commit for both sides. The [sample plan](plan.json) checks that a
build marker is present. Use `equals` with the expected commit in place
of `matches` to require a particular API build.

Compare `companions` in each `result.json` with the HTTP evidence.
A missing image blocks the run before checks. A private API needs a full
commit as its default revision and an image the runner can pull. GitHub
branch, tag and PR lookups use no credentials. See the
[companion service rules](../../docs/SPEC.md#companion-services-610).
