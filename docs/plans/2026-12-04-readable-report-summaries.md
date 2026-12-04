# Show the QARE report where people look: the run summary, the verdict check, and a readable comment

Issue #472

## Scope
In: one criterion table rendered in packages/core and used by the PR comment, the
"QARE verdict" check run and the publish job summary; a plan job summary and an execute
job summary rendered by a new `qare job-summary <plan|run>` command; a collect summary
in words with no runner path; one evidence link per criterion in the comment; the
planner diff section collapsed; docs/pipeline.md says where the report is.

Out: whether a blocked verdict makes the run red. Run and check conclusions stay as they
are. The main lane's summaries, which the issue does not name.

## Assumptions
- The pipeline runs qare from the newest released image, so a pull request that adds a
  command runs the image from before it. Each step that calls a new command or flag asks
  the image first (the `blocked-conclusion` pattern) and falls back to what it wrote
  before, so a run never writes the usage text into a summary.
- Untrusted text (criterion text, reasons, paths) is written as code spans with pipes
  escaped, the comment's existing rule, everywhere the table appears. Reasons pass
  through the built-in redaction before they are published.
- A criterion's evidence link is the run's evidence artifact (the only uploaded place,
  rule 4), named by its file count and directory; a screenshot pushed to qa-assets keeps
  its own link.
- The check run summary is capped below GitHub's 65535 characters by cutting table rows,
  with a note that links to the comment.
- The local comment.md that `qare judge` writes keeps its per-file relative links.

## Tasks
- [x] 1. Shared table and report in core: posted table has an evidence column, text first;
  hostile criterion text cannot break a row.
- [x] 2. Check run carries the verdict and table, capped with a note and a comment link.
- [x] 3. Comment: one evidence link per criterion, no Details list; planner diff in a
  collapsed details block.
- [x] 4. post-evidence `--report-summary <file>` writes the publish report with the
  comment link; the check run is rendered from the redacted result.
- [x] 5. `qare job-summary plan` and `qare job-summary run`.
- [x] 6. pipeline.yml: collect in words, plan and execute summaries from the command,
  publish summary, each with a fallback for an older image.
- [x] 7. docs/pipeline.md: where the report is.
