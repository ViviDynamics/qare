# Draft editor

The editor signs in at /login with their name and password, confirms the
verification code, and sees their saved draft. GET /api/draft returns the
draft to a client with the editor's bearer token. Paths start at the target
URL, including its /shop prefix.
