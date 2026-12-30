# Boot companion services from other repositories

Issue #610

## Scope

A Compose profile can replace a service with an image built from a GitHub repository. Resolve its default branch or tag once. A caller may select a pull request for the head alone. Record the exact commit and digest for each side and block before checks on an unavailable image.

## Assumptions

- A reviewed profile owns the service, repository and image template. A run can supply only pull request numbers for those services.
- Public GitHub refs resolve without credentials. A full commit works offline for resolution. The VM receives the resolved images from the runner.
- A run can prove the image it selected. Publishers must map commit tags to the corresponding builds. Reject contradictory revision labels.
- Keep the existing single-repository workflow when no companion is declared.

## Tasks

- [x] 1. Validate declarations and pairing inputs, including duplicate or invalid services.
- [x] 2. Test resolution, deduplication, Docker inspection and missing images before either side boots.
- [x] 3. Exercise default and paired Compose overrides, failures, evidence, comments and result loading.
- [ ] 4. Verify VM discovery and the transfer of the pinned images without guest network access.
- [ ] 5. Exercise CLI and workflow inputs, a two-repository example, and the full preflight.
