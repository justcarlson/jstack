# Boundary discipline

Apply when: input comes from a user, a file, the network or another process.

- Parse and check it once, where it enters. Turn it into a strict type.
- Inside the boundary, trust the type. Delete repeated null and shape checks.
- Fail loudly at the edge with a message that names the bad field.
- Keep secrets, auth and trust checks at the boundary, never only deeper in.

Check: judgment, helped by the `distill` audit step that lists duplicated
internal guards.

Counter-signal: a trust boundary inside the program, such as a plugin call.
Treat that as a new edge and parse there too.
