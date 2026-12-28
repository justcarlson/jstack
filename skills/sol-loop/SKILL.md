---
name: sol-loop
description: Use when the user says "sol loop".
---

# sol-loop

- Require cross-family review before or after a PR for auth/RBAC, data integrity/migrations, concurrency/locks, security/secrets/firewall, public API/wire format, core orchestration/runtime or large multi-file logic.
- Skip local `sol-loop`/`council` on low-risk PRs (docs, chores, config, lockfiles or small fixes) with clean deterministic CI, `proof-pack.mjs verify` and GitHub Codex Review (if active).
- If a small proved change or post-`APPROVE` bot fix needs review, use One-Step Diff Review (one delta round, no confirm on clean `APPROVE`).

## Scope

Run `git status --short`. Never stash, drop or include unrelated edits. Stop and ask if entangled. Then `git fetch origin`.

- PR base via `gh pr view <n> --json baseRefName,headRefOid` then `git merge-base HEAD origin/<baseRefName>`.
- Local base via `git merge-base HEAD origin/<default-branch>`. No remote? Use the user's base or `HEAD`.

State intent and exclusions in 1-2 sentences. Run relevant checks and `proof-pack.mjs baseline --base <ref>` before Round 1.

## Rounds

Cap review at 3 rounds (5 only on request or for security, auth, data loss or state/concurrency with an open blocker/should). Review the full diff first. Allow at most one narrow confirm per round for a prescribed fix or requested evidence only. Without `APPROVE` the finding stays open.

One reviewer (`## Review roles` or harness), no subagents. Report unavailable models. Never substitute silently.

1. Run the [builder](../prove/scripts/review-context/README.md) with `--mode sol-loop`, `--effort <variant>` if set, `--allow-pending-proof` for slow proof (Round 1 only). Use the [manual brief](references/review-brief.md) for dirty trees or builder failure.
2. In T3 use `orchestrator_capabilities` for IDs and a fresh `delegate_task` per round (`role: "review"`, `mode: "async"`, new `clientRequestId`). Never use `t3_thread_send`, `create_threads` or `t3_thread_launch`. Elsewhere use native review.
3. Wait without polling or editing scoped files. On timeout, error or missing `VERDICT:`, cancel, verify stop and restart with ledger. Run any check the reviewer awaited and use the narrow confirm if available.

## Triage

Every finding starts as **decline**. Reassess severity. Require a failing test, repro command + output or `static-proof: <file:line>`, never `repro: none`. Even with proof, independently verify the code is wrong here **and** callers hit the bug on the intended path before accepting.

- Never accept just to end review. Never fix declined or out-of-scope findings or nits (other platforms/hardware, unused flags, rare or hypothetical cases, extra guards, style, tests below `prove`'s bar). Never upgrade a nit to `should`.
- Batch minimal fixes in one commit. Prefer deletion or narrowing to new state/options. Run repros before and after. Add tests only if they meet `prove`'s bar.

Log verdicts and findings in `pr`'s `## Review ledger` (`Reason` on every row: `--decision ID=Accepted:<reason>` or decline `file:line`/scope; `No findings.` only for clean Round 1). Rerun checks and trim per `git diff --shortstat <base>`.

Once `VERDICT: APPROVE` arrives or no verified `blocker`/`should` remains, stop editing immediately. No extra rounds for declines, nits or format/comment/doc-only changes.

Repeat within budget only for changed behavior or an open verified blocker/should. Pass `--previous` and `--ledger`, never diffs or transcripts. Review only changes and open items (`resolved` or `still open: <reason>`).

## Ship

Stop and redesign if diverging (routine single-PR review stays direct). If stuck after 2 replies or out of rounds, show both sides in 2–3 lines and optionally escalate via [swarm](../swarm/references/orchestrator.md) Lane A `refutation` or Lane B `hard-bug-bon` (`wave.mjs select` + Dedicated Merge Model). Push only on request with `APPROVE` on the current diff and no open verified blocker/should.

Run `check-pr-body.mjs` before `gh pr create` or `gh pr edit`. Above the model credit write
`Reviewed with sol-loop: <N> rounds with <model>. Reviewer verdict: approved at <short sha>`.

Add `plus <M> narrow confirmation(s)` after `rounds` if used, `on <effort>` only if verified. Report rounds, model, diff size, fixes and declines with reasons, and push state.

## Review roles

<!-- jstack:slot:review-roles -->
Use the harness's cross-family reviewer.
<!-- /jstack:slot:review-roles -->

## Layer-2 worker

Under `epic` stay in scope. Launch only the reviewer. No merge ordering. Return verdict and ledger.
