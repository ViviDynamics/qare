# QA for egress-app, planned against the running app

The same app as `../.qa`, under a profile that says `explore: base`. It
exists so qare's own CI proves the plan job boots the base app contained
(#485), on the machine that holds the model key: the declared stub answers
by the vendor's own host name, a vendor no stub declares is answered that
there is no such host, and a literal address has no route.

- Health: `/up` answers 200 once the app has tried all three.
- `/billing.txt`: what the billing stub answered, or `unreached`.
- `/undeclared.txt`: `blocked` or `reached`, for the undeclared vendor.
- `/address.txt`: `blocked` or `reached`, for a literal address.
