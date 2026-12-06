# A mail check may wait only at the run's minted address, so an app that mails its signed-in user never proves a mail criterion

Issue #494

## Scope
In: when the profile boots its app and reads mail from a Mailpit catcher (the catcher is
in the run's own stack, so no person receives anything), a mail check may wait at the
address of a QA user: the login fixture's identifier, or an address QA.md gives. The
planner is told so, with the addresses. Everywhere else (an inbox source, `mail.inbox`,
a target's catcher, no mail section) the minted address stays the only one. The plan
step corrects, then refuses, a mail check that waits at any other fixed address.
Out: the run loader. A hand-written job may still wait at a literal address, as the
SPEC's cleanup paragraph already allows; the rule binds what a model plans. Criterion 4
(the proving ground's #3 waiting at `owner@taskboard.test` and proven) is shown by its
next scored release.

## Assumptions
- An address is minted when it holds `{{run.mail_address}}`.
- QA users' addresses: the login identifier when it holds an `@`, and every address in
  the QA.md text the planner reads (after redaction, so a swept address is not offered).
  Compared case aside.

## Tasks
- [x] 1. The catcher case is told and accepts a QA user's address: plan-mail-address.test.ts
- [x] 2. Any other fixed address is corrected then refused, in both cases: plan-mail-address.test.ts
- [x] 3. The CLI hands the plan step the catcher case: cli test
- [x] 4. SPEC says so
