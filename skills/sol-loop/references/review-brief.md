# Manual review brief

Round 1 brief (T3 children get no history):

```
Review only. Do not edit, commit, push, comment on PRs, or start subagents.
Repo: <abs path> Base: <sha> Scratch: <dir outside repo> Intent: <intent> Out of scope: <scope> Checks: <results>
Proof: <packet path>
See: git diff <base> [-- <paths>]; git status --short (read untracked).
Read surrounding code for real bugs, broken callers, and intent mismatch.
Emit ONLY verified [blocker] or [should] bugs hit on this target; zero nit, minor,
low, optional, or post-APPROVE lines (emitting any nit or inflating style/guard bait
to [should] is a review failure). Leave out anything you did not verify against real
code/runs. No findings is a valid result. Flag code intent does not need.
Missing, stale, or mocked proof of testable behavior: blocker. Added tests that
fail prove's test bar (references/test-bar.md): should, or blocker if they stand
in for proof. Every finding MUST cite concrete run evidence (a failing test, repro
command + output saved in Scratch, or explicit `static-proof: <file:line>` for
compile/type/dead-code bugs); never `repro: none`.
blocker = intended case wrong. should = real bug callers hit here.
Reply:
VERDICT: APPROVE or CHANGES
S1 [blocker|should] <file>:<line> <claim>. Fix: <suggestion>. Repro: <cmd/output or path> | static-proof: <file:line> (stable ids)
```
