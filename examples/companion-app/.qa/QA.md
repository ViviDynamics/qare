# Shop and catalogue

The shop serves a copy of its catalogue service's build marker at
`/build.json`. Check the JSON field `revision` against the expected catalogue
commit. A working shop must be able to contact the catalogue over the stack
network. The catalogue never publishes a port on the host.
