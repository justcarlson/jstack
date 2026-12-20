# Encode lessons in structure

Apply when: the same mistake happens twice, or a review finds a class of bug.

- **Twice-means-a-check** ladder: `architecture -> types/lint -> test -> prose last`.
- Never patch prose a second time; turn the lesson into code that fails.
- Prove the new check on a real past commit that had the mistake.
- Delete the prose rule it replaces wherever every client runs the check; never
  leave duplicate prose beside a check.

Check: `proof-pack.py init --guard`, then `proof-pack.py replay --commit <sha>`.
`verify` fails until the check fails at that commit and passes on HEAD.

Counter-signal: a judgment call with no mechanical test. Keep one short canonical
line and mark it `judgment`.
