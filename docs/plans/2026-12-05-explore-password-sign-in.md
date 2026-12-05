# explore: base cannot reach any page behind a password sign-in

Issue #488

## Scope

In: with `explore: base` and an `app.login` whose fixture gives the role an
email and a password, the serve step signs a browser in itself, through the
app's own password form, and the planner explores that browser. A second
browser stays signed out, and `navigate` takes `"signedOut": true` to open a
page in it, so the sign-in form a flow types into can still be snapshotted.
A new flow action, `password`, types the login role's password at execute,
so a flow that signs in through the form carries no password in the plan.
The fixture's password is swept, as the second factor's secret is, from
QA.md and the diff before the planner reads them, from every exploration
tool result, from the boot and serve logs, and from evidence. docs/pipeline.md
and docs/SPEC.md say how exploration reaches pages behind a password sign-in.

Out: typing a second factor during exploration (a profile with
`app.login.totp` is signed in through the password form only; the planner
sees whatever page the app shows next). Sign-in forms the serve step cannot
find on the app's root or on the page its "Sign in" or "Log in" link opens:
exploration then runs signed out and the job summary says why. A sign-in
page named in the profile (follow-up if a real profile needs it).

## Assumptions

- The fixture (`app.login.fixture`) is a YAML mapping keyed by role, as
  `qare init` writes it and the proving ground keeps it; an entry whose
  `role` field names the role is accepted too. The identifier is the entry's
  `email`, else `username`, else `login`; the password is `password`.
  A fixture that does not parse or names no password leaves the profile
  loading as it did, with no password to type or sweep.
- The password is a QA-only value already committed with the profile, not a
  pipeline secret. Reading it in the serve step (which holds no secret and no
  docker access) does not change the plan job's credential boundary. It
  still never reaches the model: it is never in a tool result, the prompt or
  the plan.
- The serve step reads the profile from a read-only mount of the base
  checkout's profile directory, so no copy of the password is written.
- A failed sign-in does not stop the plan job: exploration runs signed out,
  as it did before, and the summary says why (like an uncontainable boot,
  #485). It never falls through to a pass.

## Tasks

- [ ] 1. Profile: `loadProfile` reads the login role's identifier and password from the fixture; `loginSecrets` lists every seeded login value: profile tests.
- [ ] 2. Sweep the password wherever the seeded second factor is swept (QA.md and the diff before planning, evidence, logs): plan command test that the password is in neither prompt nor plan.
- [ ] 3. Flow action `password`: plan loader, flow runner (concealed, unverified without a password), drivers, run wiring: plan and flow tests.
- [ ] 4. Exploration: a signed-in and a signed-out browser, `navigate` with `signedOut`, `observe` says which, results swept of the password: explore and bridge tests.
- [ ] 5. `qare explore serve --profile` signs in with the fixture role, reports it in the ready file and its log without the password: explore command tests.
- [ ] 6. Plan prompt: the password action, and that exploration is signed in and flows start signed out: plan-step tests.
- [ ] 7. Pipeline: the serve step mounts the profile read-only and passes `--profile`, and the summary says whether exploration is signed in: pipeline tests and the explore-boot script against a password example app.
- [ ] 8. docs/pipeline.md and docs/SPEC.md: doc test.
