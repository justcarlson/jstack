# Model the domain

Apply when: data moves through flags, optional fields or loose strings.

- Name each real state once. Use a tagged union, not a bag of booleans.
- Make bad states impossible to build, so code need not check for them.
- Use the words the users and the specs use, in types and in names.
- Switch on the tag and make the compiler check that each case is handled.

Check: strict type checks and exhaustive-switch lint, per `distill`'s
`references/ai-linting.md`.

Counter-signal: a one-off script or a value that has one shape only.
