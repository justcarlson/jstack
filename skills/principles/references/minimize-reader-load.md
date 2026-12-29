# Minimize reader load

Apply when: a reader must open many files or hold many names to follow one flow.

- Keep one flow in one or two files. Do not split it into tiny helpers.
- Inline a wrapper that has one caller and adds no rule.
- Prefer one obvious path to a set of options with one live value.
- Text an agent reads every session costs bytes on each turn. Keep it short.

Check: `jstack gate distill` reports `tiny_files` and `branches`;
`jstack validate-skills` caps skill and description bytes.

Counter-signal: a module that real callers share. A shared name is cheaper
than three copies.
