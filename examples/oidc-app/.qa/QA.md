# QA for oidc-app

An app that signs in only through OpenID Connect, booted with compose beside
a stub identity provider. It exists so qare's own CI proves a flow can sign
in through a provider running in a contained stack (#454).

## Signing in

The app has no password sign-in. Open `/` and follow "Sign in": the browser
goes to the QA identity provider at `idp.qa.test:9400`, where "Continue as
owner@qa.test" signs the owner in and sends the browser back to
`/dashboard`, which says who is signed in. `/dashboard` sends a visitor who
is not signed in back to `/`.
