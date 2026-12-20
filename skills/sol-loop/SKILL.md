---
name: sol-loop
description: Use when the user says "sol loop".
---

# sol-loop

Review code before or after a PR with another model family's reviewer.
Decline feedback by default: fix only verified bugs on the intended path.

## Budget

- Default: 3 rounds. Round 1 is full; later rounds check only changes and
  open findings.
- Extend to 5 only for security, auth, data loss, or state/concurrency while a
  blocker or should is open, or if asked.
- A narrow confirm is not a round: at most one per round, sent as a next round
  with only a prescribed fix or requested evidence. Anything but APPROVE from
  it is an open finding.
- Stop early if a round returns only declined findings or nits. Declined items
  and format/comment/doc-only commits need zero extra rounds.
- One reviewer, no subagents. Ledger: id, severity, outcome, usage.
- **One-Step Diff Review:** for a small, scoped slice that `proof-pack.py verify` already proved, or a small post-`APPROVE` bot fix, run one narrow delta round with a cross-family frontier reviewer. `APPROVE` with no verified blocker or should ships; a narrow confirm is not needed. Run the full budget instead if the diff is large, touches security, auth, data loss or state, or the reviewer returns any finding.

## 1. Scope

Run `git status --short`. Never stash, discard, or include unrelated changes;
review only separable paths, else stop and ask. After `git fetch origin`
find the base:

- PR: `gh pr view <n> --json baseRefName,headRefOid`. Check out the branch
  only if clean; `HEAD` must be the PR head or ahead only by this change.
  Base: `git merge-base HEAD origin/<baseRefName>`.
- Local: `git merge-base HEAD origin/<default-branch>`. No remote: a base the
  user names, or `HEAD` for uncommitted changes.

Review base to working tree in those paths, with untracked files; use
one diff command. State intent and out-of-scope in 1-2 sentences. Run
covering checks; send no broken code. Before round 1 run
`proof-pack.py baseline --base <ref>` (e.g. `origin/main`).

## 2. Start a reviewer

Honor the requested reviewer, the `review` role below, and local routing rules
(cross-family). In T3 resolve exact IDs with `orchestrator_capabilities`. For
clean commits, use the [brief builder](../prove/scripts/review-context/README.md)
with `--mode sol-loop` (plus `--effort <variant>` when configured, e.g. `xhigh`;
add `--allow-pending-proof` on Round 1 to overlap slow local proof) to prepare
`target` and `task`. Proof must still pass `proof-pack.py verify` before merge.
Pass those to a fresh `delegate_task` per round (`role: "review"`,
`mode: "async"`, new `clientRequestId`), never `t3_thread_send`,
`create_threads` or `t3_thread_launch`. Outside T3 use a native reviewer.
Report an unavailable model; never silently substitute. Record the verdict in
the PR body `## Review ledger` (`check-pr-body.py`).

Do not edit scoped files while review runs; wait without polling. Timeout,
error, or a missing `VERDICT:` line is not approval. On failure, cancel, verify
stop, restart with the ledger. A missing verdict after the reviewer awaited a
check: run it and send the unused narrow confirm; else start the next round or stop.

For dirty trees or an unusable helper, use the
[manual brief](references/review-brief.md). Keep untracked paths in scope.
A failed proof or a model mismatch still blocks approval.

## 3. Answer findings

Every finding starts as **decline**. Reclassify severity; a reviewer's
`blocker` or `should` is a claim, not a verdict. Accept only if you verify BOTH
against the code and real target: (1) it is true here, (2) it breaks the
intended path callers hit.

A true point about other hardware or platforms, an unused flag, a rare or
hypothetical case, a defensive guard, style, or a test that fails prove's test
bar is a **nit**: decline it, keep the repro in the packet. Never
fix or bundle nits or out-of-scope findings, even in the same file.

- **Accept:** smallest fix (prefer delete or narrow over new state/options).
  Run any repro before and after; add a test only if it passes
  prove's test bar, else delete it.
- **Decline:** one line with evidence (`file:line`, target config, or why it is
  a nit/out of scope). Never agree just to end the loop.

Update the ledger, re-run checks, check `git diff --shortstat <base>`; cut if
the diff grew.

STOP ON `APPROVE`: once `VERDICT: APPROVE` arrives (or zero verified
blocker/should remain), stop editing at once; zero post-APPROVE edits or
nits. Never apply a declined finding, and never upgrade a nit to should
to pass a ledger check.

## 4. Next round

Start one only if budget remains and a verified blocker or should is open,
behavior code changed, or approval misses the current behavior diff. Send the
same stable review rules, the base, previous head and current head, the verified
proof packet and the ledger path. Use `--previous` and `--ledger` with the
builder. Reviewers read the delta and open findings first, then the base diff as
needed. Never paste diffs or transcripts into the handoff. Report `resolved` or
`still open: <reason>`.

## 5. Stop and ship

Agreed: APPROVE on the current behavior diff, no verified blocker or should
open. Stuck: disputed after two replies or budget ends (not approval): show both
sides in 2-3 lines. Diverging (more bugs of a fixed class): stop patching;
offer a design that handles only exact matches.

Push only after agreement, if asked. Before `gh pr create` or a `gh pr edit`
that updates `## Review ledger`, run the `pr` skill's `scripts/check-pr-body.py`.
Add above the model blurb:

`Reviewed with sol-loop: <N> rounds with <model>. Reviewer verdict: approved at <short sha>`.

Add `plus <M> narrow confirmation(s)` after `rounds` if any ran; `on <effort>`
only if verified.

Report: rounds, narrow confirms, model, diff size, findings fixed and declined
with reasons, usage, pushed or not.

## Review roles

<!-- jstack:slot:review-roles -->
Stock defaults, no local review roles. Use your harness's cross-family reviewer.
<!-- /jstack:slot:review-roles -->

## Layer-2 worker

Under an `epic` Orchestrator: stay in scope, start no subagents beyond the
reviewer or set merge order; return the verdict and ledger.
