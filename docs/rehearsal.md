# Rehearse before turning on findings

Start with the [quickstart](quickstart.md). Both `qare init` and
`qare readiness` check the workflow trigger, release pin and model key
wiring. They cannot tell whether the named secret has a value. For
Compose projects they also flag likely browser and driver omissions
and background update traffic from Chromium and RustFS. These are
static hints. Verify image contents and use test stubs for service calls.

## Try a local run

Before enabling issue
reporting, try one suite from `.qa/config.yml` in a trusted, disposable
checkout with no credentials. Use a local QARE CLI with the project's
test tools and Docker available where required. Replace `smoke` below
with the name of a suite that runs without a filter.

```sh
qare rehearse --suite smoke
```

After people have approved the ledger, run `qare rehearse` with no suite
to exercise every active criterion. The command runs the checkout's own
code. Local suite commands have the host's network access, even when
the Compose stack is contained. Use synthetic accounts and test services.
The CLI rejects common token and model key variables. It cannot detect
all credentials or reproduce the hosted VM boundary.

Review the printed local evidence directory. It contains `plan.json`,
`result.json` and the suite records. Use `--evidence <new-directory>` to
choose a fresh directory. A failed, refused, unverified or empty run exits
nonzero. Rehearsal calls no model, posts no findings and records no ledger
pass. Confirm the hosted run on the default branch before going live.

## Read the evidence

A passing suite proves only what its command checks. Make sure the suite
rejects an empty selection. If a required test never runs, fix the
selection and run again with a new evidence directory.

A booted stack reports its network containment separately from the suite.
If a local run lacks the relay image, review its uncontained warning and
verify the boundary in the hosted rehearsal. For an undeclared host, look
first for a background updater or a missing stub. Set
`RUSTFS_CHECK_UPDATE: "false"` on a RustFS test service. For browser suites
install the driver and headless browser together in the QA image and point
`CHROME_BIN` at the installed browser. Keep `outbound.hosts` limited to
intentional dependencies.
