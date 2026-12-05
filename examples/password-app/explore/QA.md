# QA for password-app, planned against the running app

An app behind a password sign-in. Open `/signin`, type
`owner@password-app.test` and `owner-password-1` into "Email" and
"Password", and click "Sign in". `/exports` is reached only signed in, and
its button "Export my tasks" queues an export ("Export queued.").
