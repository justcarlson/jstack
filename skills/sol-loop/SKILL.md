---
name: sol-loop
description: Use when the user says "sol loop".
---

# sol-loop

Review code in a loop with OpenAI's GPT Sol before or after filing a PR.
Decline feedback by default: fix only verified bugs that break the intended
path on the real target.

## Budget

- Default: 3 rounds. Round 1 is full; later rounds check only changed code and
  open findings.
- Extend to 5 only for security, permissions, auth, data loss, or
  state/concurrency while a verified blocker or should is open, or if asked.
- A narrow confirm is not a round: at most one per round, sent like a next round
  with only a prescribed fix applied as written or requested evidence. Anything
  but APPROVE from it is an open finding.
- Stop early if a round returns only declined findings or nits. Declined items
  and comment, doc, or format-only edits need no round.
- One reviewer only. Sol must not start subagents or reviewers.
- Keep a ledger: id, severity, outcome, usage if returned.

## 1. Scope

Run `git status --short`. Do not stash, discard, or include unrelated
changes. Limit review to the change paths if they separate cleanly,
else stop and ask.

Find the base after `git fetch origin`:

- PR: `gh pr view <n> --json baseRefName,headRefOid`. Check out the branch
  only if clean. `HEAD` must be the PR head, or ahead only by this change.
  Base: `git merge-base HEAD origin/<baseRefName>`.
- Local: `git merge-base HEAD origin/<default-branch>`. No remote: a base
  the user names, or `HEAD` for uncommitted changes only.

The change is base to working tree in those paths, with untracked files.
Use one diff command all rounds. State intent and out-of-scope in 1-2
sentences. Run covering checks; do not send code this change breaks. Note
missing or pre-failing checks.

## 2. Start Sol

In T3, resolve the latest Sol via `orchestrator_capabilities` (unless the user
named one; never hardcode an ID) and run each round with a fresh `delegate_task`
(`role: "review"`, `mode: "async"`, new `clientRequestId`). Never use `t3_thread_send`,
`create_threads`, or `t3_thread_launch` for review. Outside T3, use a native
Sol subagent. If no route runs Sol, report the blocker; never substitute. Record provider, model, and effort only if exposed.

Do not edit scoped files while review runs; wait without polling.
Timeout, error, or a missing `VERDICT:` line is not approval. On failure,
cancel, verify stop, restart with the ledger. On a missing verdict, if Sol
awaited a check and this round's narrow confirm is unused, run it and send
that confirm; otherwise start the next budgeted round or stop unapproved.

Round 1 brief (T3 children get no history):

```
Review only. Do not edit, commit, push, comment on PRs, or start subagents.
Repo: <abs path> Base: <sha> Scratch: <dir outside repo> Intent: <intent> Out of scope: <scope> Checks: <results>
Proof: <packet path>
See: git diff <base> [-- <paths>]; git status --short (read untracked).
Read surrounding code. Find real bugs, broken callers, and mismatch with intent.
Omit nits, style, rare or hypothetical cases, other platforms, unused flags,
extra guards, and small perf. Flag code or guards intent does not need.
Missing, stale, or mocked proof of testable behavior: blocker. Added tests that
fail prove's test bar (references/test-bar.md): should, or blocker if they stand
in for proof.
Save any repro script in Scratch (the only writable dir) and give its path.
blocker = intended case wrong. should = real bug callers hit on this target.
Reply:
VERDICT: APPROVE or CHANGES
S1 [blocker|should] <file>:<line> <claim>. Fix: <suggestion>. Repro: <path or none> (stable ids)
```

## 3. Answer findings

Every finding starts as **decline**. Reclassify severity yourself first; a
reviewer's `blocker` or `should` label is a claim, not a verdict.

Accept only if you verify BOTH against the code and real target:
1. It is factually true here.
2. It breaks the intended path callers hit on this target.

A factually true point about other hardware or platforms, an unused flag, a rare
or hypothetical case, a defensive guard, style, or a demand for a test that
fails prove's test bar is a **nit**: decline it, keep the repro in the packet.
Never fix or bundle nits or out-of-scope findings, even in the same file.

- **Accept:** smallest fix (prefer delete or narrow over new state or
  options). Run any repro before and after; add a test only if it passes
  prove's test bar. Delete an added test the bar rejects.
- **Decline:** one line with evidence (`file:line`, target hardware/config, or
  why it is a nit/out of scope). Never agree just to end the loop.

Update the ledger, re-run checks, and check `git diff --shortstat <base>`; cut
before the next round if the diff grew.

## 4. Next round

Start one only if budget remains and a verified blocker or should is open,
behavior code changed, or approval misses the current behavior diff.
Send the round 1 brief, the ledger (`fixed:` / `disagree:` / `declined:` +
evidence and repro paths), the same base diff, and the change since last round.
Sol checks open ids and changed code only, marking each `resolved` or
`still open: <reason>`.

## 5. Stop and ship

Agreed: APPROVE on the current behavior diff with no verified blocker or should
open. Stuck: disputed after two replies or budget ends (not approval): show both
sides in 2-3 lines so the user decides.

Diverging: if a later round finds more bugs of a class you already fixed, stop
patching and offer a design that handles only exact matches and refuses the rest.

Do not push during the loop. Push after agreement only if asked, and add above
the model blurb:

`Reviewed with sol-loop: <N> rounds with <model>. Sol verdict: approved at <short sha>`.

Add `plus <M> narrow confirmation(s)` after `rounds` if any ran, and
`on <effort>` only if verified.

Report: rounds, narrow confirms, model, Sol's changes, diff size
before/after, findings fixed and declined with reasons, usage, pushed or not.

## Layer-2 worker

Under an `epic` Orchestrator: stay in the assigned scope, start no subagents
beyond the reviewer, do not settle the parent, set merge order or write epic
workstreams, and return the verdict and ledger. Standalone `sol-loop` stays direct.
