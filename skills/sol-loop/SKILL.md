---
name: sol-loop
description: Use when the user says "sol loop".
---

# sol-loop

Review code in a loop with OpenAI's GPT Sol, before or after a PR.
Decline feedback by default: fix only verified bugs on the intended path.

## Budget

- Default: 3 rounds. Round 1 is full; later rounds check only changes and
  open findings.
- Extend to 5 only for security, auth, data loss, or state/concurrency while a
  verified blocker or should is open, or if asked.
- A narrow confirm is not a round: at most one per round, sent like a next round
  with only a prescribed fix or requested evidence. Anything but APPROVE from
  it is an open finding.
- Stop early if a round returns only declined findings or nits. Declined items
  and comment/doc/format-only edits need no round.
- One reviewer, no subagents. Ledger: id, severity, outcome, usage.

## 1. Scope

Run `git status --short`. Never stash, discard, or include unrelated changes;
review only cleanly separable paths, else stop and ask. After `git fetch origin`
find the base:

- PR: `gh pr view <n> --json baseRefName,headRefOid`. Check out the branch
  only if clean; `HEAD` must be the PR head or ahead only by this change.
  Base: `git merge-base HEAD origin/<baseRefName>`.
- Local: `git merge-base HEAD origin/<default-branch>`. No remote: a base the
  user names, or `HEAD` for uncommitted changes.

The change is base to working tree in those paths, with untracked files; use
one diff command all rounds. State intent and out-of-scope in 1-2 sentences.
Run covering checks; send no broken code. Before round 1 run
`proof-pack.py baseline --base <ref>` (e.g. `origin/main`).

## 2. Start Sol

In T3, resolve the latest Sol via `orchestrator_capabilities` (or the one the
user named; never hardcode an ID) and run each round with a fresh `delegate_task`
(`role: "review"`, `mode: "async"`, new `clientRequestId`), never
`t3_thread_send`, `create_threads`, or `t3_thread_launch`. Outside T3, use a
native Sol subagent. If no route runs Sol, report the blocker; never substitute.
With `tools.jstack`, there is no review tool: record the verdict in the PR body
`## Review ledger`, which `merge_guarded` reads.

Do not edit scoped files while review runs; wait without polling. Timeout,
error, or a missing `VERDICT:` line is not approval. On failure, cancel, verify
stop, restart with the ledger. On a missing verdict after Sol awaited a check,
run it and send the unused narrow confirm; else start the next round or stop.

Round 1 brief (T3 children get no history):

```
Review only. Do not edit, commit, push, comment on PRs, or start subagents.
Repo: <abs path> Base: <sha> Scratch: <dir outside repo> Intent: <intent> Out of scope: <scope> Checks: <results>
Proof: <packet path>
See: git diff <base> [-- <paths>]; git status --short (read untracked).
Read surrounding code for real bugs, broken callers, and intent mismatch.
Emit ONLY [blocker] or [should]; zero nit, minor, low, optional, or
post-APPROVE lines (emitting any nit or inflating style/guard bait to [should]
is a review failure). Flag code intent does not need.
Missing, stale, or mocked proof of testable behavior: blocker. Added tests that
fail prove's test bar (references/test-bar.md): should, or blocker if they stand
in for proof. Save any repro script in Scratch (the only writable dir) and give
its path. blocker = intended case wrong. should = real bug callers hit here.
Reply:
VERDICT: APPROVE or CHANGES
S1 [blocker|should] <file>:<line> <claim>. Fix: <suggestion>. Repro: <path or none> (stable ids)
```

## 3. Answer findings

Every finding starts as **decline**. Reclassify severity yourself; a
reviewer's `blocker` or `should` is a claim, not a verdict. Accept only if you
verify BOTH against the code and real target: (1) it is true here, (2) it
breaks the intended path callers hit on this target.

A true point about other hardware or platforms, an unused flag, a rare or
hypothetical case, a defensive guard, style, or a demand for a test that fails
prove's test bar is a **nit**: decline it, keep the repro in the packet. Never
fix or bundle nits or out-of-scope findings, even in the same file.

- **Accept:** smallest fix (prefer delete or narrow over new state or
  options). Run any repro before and after; add a test only if it passes
  prove's test bar, and delete one the bar rejects.
- **Decline:** one line with evidence (`file:line`, target config, or why it is
  a nit/out of scope). Never agree just to end the loop.

Update the ledger, re-run checks, check `git diff --shortstat <base>`; cut if
the diff grew.

STOP ON `APPROVE`: once `VERDICT: APPROVE` arrives (or zero verified
blocker/should remain), stop editing immediately; zero post-APPROVE edits or
nits. Never apply a declined finding anyway, and never upgrade a nit to should
to pass a ledger check.

## 4. Next round

Start one only if budget remains and a verified blocker or should is open,
behavior code changed, or approval misses the current behavior diff. Send the
round 1 brief, the ledger (`fixed:` / `disagree:` / `declined:` + evidence and
repro paths), the same base diff, and the change since last round. Sol checks
open ids and changes: `resolved` or `still open: <reason>`.

## 5. Stop and ship

Agreed: APPROVE on the current behavior diff, no verified blocker or should
open. Stuck: disputed after two replies or budget ends (not approval): show both
sides in 2-3 lines. Diverging (more bugs of a fixed class): stop patching;
offer a design that handles only exact matches.

Push only after agreement, if asked. Before `gh pr create` or a `gh pr edit`
that updates `## Review ledger`, run the `pr` skill's `scripts/check-pr-body.py`.
Add above the model blurb:

`Reviewed with sol-loop: <N> rounds with <model>. Sol verdict: approved at <short sha>`.

Add `plus <M> narrow confirmation(s)` after `rounds` if any ran; `on <effort>`
only if verified.

Report: rounds, narrow confirms, model, diff size, findings fixed and declined
with reasons, usage, pushed or not.

## Layer-2 worker

Under an `epic` Orchestrator: stay in scope, start no subagents beyond the
reviewer, do not settle the parent, set merge order or write epic workstreams;
return the verdict and ledger.
