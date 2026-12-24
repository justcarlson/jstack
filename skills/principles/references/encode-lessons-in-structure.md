# Encode lessons in structure

Apply when: the same mistake happens twice, or a review finds a class of bug.

- Promote repeat mistakes up `no-prose`'s twice-means-a-check ladder instead of patching prose again.
- Prove the new check on a real past commit that had the mistake.
- Delete the prose rule it replaces wherever every client runs the check; never
  leave duplicate prose beside a check.

Check: `proof-pack.py init --guard` + `replay --commit <sha>` (must fail there and pass on HEAD).

Counter-signal: a judgment call with no mechanical test. Keep one short canonical
line and mark it `judgment`.
