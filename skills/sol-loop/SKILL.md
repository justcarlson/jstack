---
name: sol-loop
description: Use when the user says "sol loop".
---

# sol-loop

Review high-risk code before or after a PR with another model family's reviewer.
Decline feedback by default: fix only verified bugs backed by run evidence.

## When to run (risk-tiered)

- **Skip local `sol-loop`/`council`** on low-risk PRs: docs, chore, config, lockfiles, or small scoped fixes where deterministic CI, `proof-pack.py verify`, and GitHub Codex Review (when active) are clean.
- **Require cross-family `sol-loop`** on high-risk diffs: auth/RBAC, data integrity/migrations, concurrency/locks, security/secrets/firewall, public API/wire-format, core orchestration/runtime, or large multi-file logic.
- **One-Step Diff Review:** for a small, proved slice or post-`APPROVE` bot fix that still warrants local review, run one narrow delta round; `APPROVE` with zero findings ships without a narrow confirm.

## Budget

- Default: 3 rounds (5 only for security, auth, data loss, or state/concurrency while a blocker/should is open, or if asked). Round 1 is full; later rounds check only changes and open findings.
- Narrow confirm: at most one per round, with only a prescribed fix or requested evidence. Anything but `APPROVE` is an open finding.
- Stop early if a round returns only declined findings or nits. Declined items and format/comment/doc-only commits need zero extra rounds.
- One reviewer, no subagents. Ledger: id, reviewer, round, severity, decision, reason (required on every row).

## 1. Scope

Run `git status --short`. Review only separable paths (never stash, discard, or include unrelated changes; stop and ask if entangled). After `git fetch origin`, find the base:
- PR: `gh pr view <n> --json baseRefName,headRefOid`; base is `git merge-base HEAD origin/<baseRefName>`.
- Local: `git merge-base HEAD origin/<default-branch>` (no remote: user-named base or `HEAD`).

State intent and out-of-scope in 1-2 sentences, run covering checks, and run `proof-pack.py baseline --base <ref>` before Round 1.

## 2. Start a reviewer

Use a cross-family reviewer (`## Review roles` below or harness rules; resolve exact IDs via `orchestrator_capabilities` in T3). For clean commits, run the [brief builder](../prove/scripts/review-context/README.md) with `--mode sol-loop` (plus `--effort <variant>` if configured; `--allow-pending-proof` on Round 1 to overlap slow proof). Launch one fresh `delegate_task` per round (`role: "review"`, `mode: "async"`, new `clientRequestId`); never `t3_thread_send`, `create_threads` or `t3_thread_launch`. Outside T3 use a native reviewer. Report unavailable models; never substitute silently.

Do not edit scoped files while review runs; wait without polling. Timeout, error, or missing `VERDICT:` is not approval (cancel, verify stop, restart with ledger; if the reviewer awaited a check, run it and use the unused narrow confirm). For dirty trees or an unusable helper, use the [manual brief](references/review-brief.md). Record the verdict in `## Review ledger` (`check-pr-body.py`).

## 3. Answer findings (canonical triage policy)

Every finding starts as **decline**. Reclassify severity; a reviewer's `blocker` or `should` is a claim, not a verdict. Require concrete run evidence (failing test, repro command + output, or `static-proof: <file:line>`); never accept `repro: none` or unverified speculation. Accept only if you verify BOTH against the code and real target: (1) it is true here, (2) it breaks the intended path callers hit.

Other-platform/hardware points, unused flags, rare/hypothetical cases, extra guards, style, or tests failing `prove`'s test bar are **nits**: decline them. Never fix or bundle nits or out-of-scope findings, even in the same file.

- **Accept:** smallest fix (prefer delete or narrow over new state/options). Run the repro before and after; add a permanent test only if it passes `prove`'s test bar. Record the fix/evidence in the ledger `Reason` (`--decision ID=Accepted:<reason>`).
- **Decline:** one line with evidence (`file:line`, target config, or nit/out-of-scope). Never agree just to end the loop.

Update the ledger, re-run checks, check `git diff --shortstat <base>`; cut if the diff grew.

STOP ON `APPROVE`: once `VERDICT: APPROVE` arrives (or zero verified blocker/should remain), stop editing at once; zero post-APPROVE edits or nits. Never apply a declined finding, and never upgrade a nit to `should` to pass a ledger check.

## 4. Next round

Run another round only if budget remains and a verified blocker/should is open or behavior code changed. Pass `--previous` and `--ledger` to the builder; never paste diffs or transcripts. Reviewers check the delta and open findings first (`resolved` or `still open: <reason>`).

## 5. Stop and ship

Agreed: `APPROVE` on the current behavior diff with zero open verified blocker/should. Stuck (disputed after 2 replies or budget ends): show both sides in 2-3 lines. Diverging: stop patching and redesign.

Push only after agreement, if asked. Run `check-pr-body.py` before `gh pr create` or `gh pr edit`. Add above the model blurb:

`Reviewed with sol-loop: <N> rounds with <model>. Reviewer verdict: approved at <short sha>`.

Add `plus <M> narrow confirmation(s)` after `rounds` if any ran; `on <effort>` only if verified. Report rounds, model, diff size, fixed/declined findings with reasons, and push state.

## Review roles

<!-- jstack:slot:review-roles -->
Stock defaults, no local review roles. Use your harness's cross-family reviewer.
<!-- /jstack:slot:review-roles -->

## Layer-2 worker

Under an `epic` Orchestrator: stay in scope, start no subagents beyond the
reviewer or set merge order; return the verdict and ledger.
