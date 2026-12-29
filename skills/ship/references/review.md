# Review rounds

Check status, merge base, callers and focused checks. Record intent and
exclusions and run `jstack gate proof baseline --base REF` once. One independent
reviewer for sol-loop. Resolve requested model and effort in the live catalog.
No silent substitutions. Use fresh T3 review delegates per round when allowed,
native review elsewhere. Read-only, no subagents or publication. Wait without
polling or editing their checkout. On error, timeout or missing verdict cancel,
verify stopped and resume with ledger within cap.

```sh
jstack ship review --mode sol-loop --intent GOAL --out-of-scope EXCLUSIONS \
  --base REF --scratch DIR --proof .proof/pack.json --catalog FILE \
  --author PROVIDER/MODEL --reviewer PROVIDER/MODEL
```

Use configured `--effort`. Allow `--allow-pending-proof` for slow first-round
proof only. On dirty trees or builder failure provide equivalent paths, SHAs,
checks, untracked files and proof with scratch outside the repo. Require stable
IDs, file and line, failing test, repro with output or `static-proof: file:line`,
impact, fix and APPROVE or CHANGES verdict. No speculative findings.
Missing, stale or mocked proof blocks. Apply the project test bar.

Verify severity and affected callers independently. Never upgrade a nit to
should. Decline hypothetical, unsupported and off-scope suggestions. Reproduce
accepted blockers or should-fix bugs before and after minimal batched fixes.
Use `jstack ship review --parse-review --review-file FILE --base REF --reviewer
NAME --round N --decision ID=Accepted:REASON` or Declined with the canonical
reason. Account for every row and rerun relevant checks.

First round full diff, then delta and open items only via `--previous` and
`--ledger`. At most one narrow confirmation per round for prescribed fixes or
missing evidence. Stop editing when approved or no verified material issue
remains. No re-review for declines or formatting. Approval still required
where gated. Small post-approval fixes get one delta round if needed. Cap at
three rounds, five only on request or unresolved security, auth, data loss or
concurrency blockers/shoulds. After two stuck replies or at cap, report both
sides and redesign or escalate. Never imply approval. Report rounds, diff,
fixes, declines and push state. Credit approved review above the model line
as `Reviewed with sol-loop: N rounds with MODEL. Reviewer verdict: approved at SHA`.

## Explicit council

Honor named members first, then rig, then distinct families. Run three
independent parallel reviewers at configured effort (default high) with
`--mode council`, identical briefs and no prior findings. For code request
verified blockers/shoulds and scores out of ten. Cap missing, stale or mocked
proof at 6/10 and test-bar failures at 7/10. No findings is valid. Score only
actual reports. Apply the same triage. Three rounds maximum, fresh each time.
Record `## Council review`, `Rounds: N` and a delegate-by-round score table
(`no score` if absent) before the closing credit when PR edits are authorized.
Otherwise report privately. Never add a score comment.
