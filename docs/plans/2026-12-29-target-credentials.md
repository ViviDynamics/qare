# Sign in to a deployed target by role

Issue #607

## Scope

Give deployed targets a way to sign in by reference. The same trust boundary
must cover future provider mail (#217) and provider SMS (#611). Those adapters
and the in-stack message catcher have separate delivery and test requirements.

## Assumptions

- Disposable login fixtures get a user to the experience under test.
- Execute can read those non-secret fixtures through dedicated references.
  Real provider credentials are outside the approved scope.

## Tasks

- [x] 1. Describe the options, affected checks and acceptance tests in ADR-0015.
- [x] 2. Record the owner's decision for disposable QA sign-in.
- [ ] Link #217 to ADR-0015 once the decision has a public URL.
- [x] 3. Validate strict target references and refuse reads outside execute.
- [x] Resolve the fixture for the selected role in execute and name missing inputs.
- [x] Give planners the role and offer the same execute inputs on main and pull requests.
- [x] 4. Prove sign-in and token checks with synthetic accounts and inspect every
  evidence surface for secrets. Document the workflow and exercise it in CI.
