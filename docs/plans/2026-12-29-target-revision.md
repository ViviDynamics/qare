# Check the deployed revision before collecting evidence

Issue #608

## Scope

Check a deployed target after health succeeds and before the first criterion runs. Record the revision and dataset the app reports, including the last observation on a mismatch. Keep booted stacks, environment provisioning and application sign-in separate.

## Assumptions

- The reviewed profile declares a relative path on the target, plus either a JSON field or a response header for each marker. Both markers may use one response. They share the same source definition across the members of a target set.
- Compare exact strings with the job's expected head and optional dataset. A one-off check of the app as running has no expected commit. Record the observations without claiming a revision match.
- Read only bounded responses from the selected origin. Do not follow redirects or retain response bodies. Missing markers and unreadable endpoints cannot prove a match.
- Never replay cached evidence for different observed data or substitute a stale match when a probe cannot run.

## Tasks

- [x] 1. Test strict profile and job declarations, CLI inputs and workflow forwarding.
- [x] 2. Test JSON and header sources, subpaths, shared requests, bounded polling through a rollout and cleanup on errors.
- [x] 3. Test the order of health, markers and criteria. A persistent mismatch blocks every criterion before a check or cache hit can establish a verdict.
- [x] 4. Prove the actual and expected markers in result loading, redacted evidence and comments. Make unchecked revisions explicit.
- [x] 5. Document the contract and exercise both source types against a local HTTP target in CI.
