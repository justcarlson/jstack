# Encode lessons in structure

Apply when: the same mistake comes back, or a review finds a class of bug.

- Turn the lesson into code that fails: a type, a lint, a hook or a test.
- Prove the new check on a real past commit that had the mistake.
- Then delete the prose rule it replaces, where every client runs the check.
- A rule that only lives in prose depends on the model reading it.

Check: `proof-pack.py init --guard`, then `proof-pack.py replay --commit <sha>`.
`verify` fails until the check fails at that commit and passes on HEAD.

Counter-signal: a judgment call with no mechanical test. Keep it short, and
say it is judgment.
