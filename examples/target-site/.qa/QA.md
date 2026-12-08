# QA for target-site

A public site checked in place: qare boots nothing. Its suite fetches one
other public page, from a host the profile names in `outbound.hosts`. qare's
own CI runs it on the runner and inside the VM boundary (#314, phase 4), and
the two must give the same verdict.

- Health: `/` answers 200.
- There is no sign-in and nothing to seed.
