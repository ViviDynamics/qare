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
- [ ] 2. Record the owner's decision and link the common decision to #217.
- [ ] 3. Test and implement strict references and refusals at the chosen boundary.
- [ ] 4. Prove sign-in and token checks with synthetic accounts and inspect every
  evidence surface for secrets. Document the workflow and exercise it in CI.
