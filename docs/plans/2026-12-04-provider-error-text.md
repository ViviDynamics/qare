# A model provider's error text reaches the published reason, naming the model and proxy

Issue #469

## Scope
In: every path where a model call's failure (a thrown runner error, a nare
result's `error`, a NareRunnerError quoting nare's stderr or stdout) becomes a
published field: the verifier's unverified reason, the planner's `unplannable`
reason and its step error, `qare check`'s planning reason, and the advisory UX
review's `unavailable` reason. Each names a fixed failure class; the full text
goes only to the run's log (the judge step's stderr, the plan step's stdout,
`qare check`'s notes).
Out: the ledger contradiction classifier, whose error only ever reaches stderr
and fails the command; ledger ingest, which fails rather than publishing a
planner error; redaction as the fix (see Assumptions).

## Assumptions
- A failed run's published reason keeps qare's own words about how it stopped
  (`stopDetail`: the output budget and context window, which name qare's own
  settings), and drops nare's `error` text in every case, including a context
  stop, because qare cannot tell nare's words from a provider's relayed ones.
- A verifier setting that cannot be read is named by the setting, without its
  value: it is no model error, but it is free text all the same.
- A thrown error that is no NareRunnerError is "the model call failed", named
  with its error class when that is a plain identifier other than `Error`, so a
  bug still shows as one.
- The built-in redaction rules match secrets by shape and cannot see a model
  name or a host; a URL rule would strip legitimate app URLs. They are no
  backstop here, and the fix does not rely on them.

## Tasks
- [x] 1. Fixed classes in `runner.ts` (`MODEL_FAILURES`, `modelCallFailure`,
  `stoppedRunFailure`, a class on every NareRunnerError): `model-failure.test.ts`
  names each class and keeps the text as detail.
- [x] 2. The judge: a provider error naming a model and a URL, thrown or in a
  failed result, reaches neither the judged result nor the rendered comment,
  and the log keeps both (`model-failure.test.ts`, `judge-verifier.test.ts`).
- [x] 3. The plan step: a lost batch, a lost NareRunnerError batch, a one-batch
  plan and an all-lost plan carry no provider text; the batch report and the
  error carry it as `detail` (`model-failure.test.ts`, `plan-command.test.ts`).
- [x] 4. `qare check` and the advisory review: the same, with the notes and the
  judge's stderr as the log (`model-failure.test.ts`, `check-command.test.ts`,
  `judge-advisory.test.ts`).
- [x] 5. Docs: SPEC.md, schemas.md and pipeline.md say what a published reason
  may hold and where the full text goes.
