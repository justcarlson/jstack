---
name: epic
description: Research, plan and ship ambitious multi-issue or multi-repo work end to end. Triggers on 'epic', '/epic', 'ship epic', 'epic full auto', or 'full-auto epic', from discovery and plan sign-off or full-auto council review to waves and live proof.
---

# Epic

Take an ambitious goal from research to verified rollout across repos, with one human stop at the plan or `council` self-approval in FULL AUTO. Composes `council`, `sol-loop`, `full-send`, `prove`, `file-pr`, `pr`, `babysit-pr`, `t3-launch-worktrees`, and any plan-publishing skill. Use models from `AGENTS.md` or `CLAUDE.md` (cross-family review and multi-model `council`). Update "the plan" (Tailplan/taildoc, Postplan, Markdown, or gist) **in place** at one link.

## Entry points

- **`epic <goal>`**: run Stages 1–2, publish one decision-ready plan, and **stop for approval**. No issues, code edits, or prod touches first.
- **`ship epic`** (`ship epic <plan-url>`, or explicit go-ahead on an active `epic` thread): run Stages 3–6 to production and update the plan.
- **`epic full auto <goal>`** (`full-auto epic`, or overrides like `"fully autonomous"`, `"unlimited budget"`, `"keep going"`, `"run until done"`): read [references/full-auto.md](references/full-auto.md). Run Stage 1 and the living Stage 2 plan, self-approve via mandatory `council` review, log defaults, and enter Stages 3–6 without pausing. Ship vertical slices continuously and run multi-day hill-climb loops under strict autonomy and `prove` gates.

## Stage 1: Discovery

Stay read-only. Audit live state first.

1. Inspect code, upstream repos and releases, prior threads, and telemetry or logs (`hindsight`, `logs`).
2. Fan out parallel read-only delegates on configured models; use `council` for major architecture comparisons. Delegates stay read-only and start no subagents.
3. Compare high-leverage options beyond current wiring against the simplest maintainable design. Stress-test assumptions.

## Stage 2: Decision-ready plan

1. Publish in place. Delegate rich layout to the design model when another drives. Keep a short top verdict, diagrams over dense tables, collapsible deep specs, and a 390 px mobile check.
2. Lead with the recommended design, core primitives, and **Skip / Not Now**.
3. Keep simplicity, zero-downtime cutover, and metadata-only observability (unless asked) in scope.
4. Ask only blocking architecture, cost, or account questions, numbered with defaults (`defaults` or override).
5. **Default:** stop until `ship epic` or explicit go-ahead. **FULL AUTO:** run mandatory `council` review and enter Stage 3 per [references/full-auto.md](references/full-auto.md).

## Stage 3: Wave decomposition

1. File GitHub issues across touched repos before editing code.
2. Group into **non-overlapping parallel waves** by repo and file scope as usable vertical slices. Serialize shared-file dependencies so dependent waves wait for clean merges and deploys on `main`.
3. Cover cross-repo touchpoints: telemetry, upstream compatibility, public mirrors, host rollouts, docs.

## Stage 4: Isolated `tstack` worktrees

1. Keep the parent thread a **pure orchestrator**: launch waves, track workers, resolve blockers, own merge order. No feature edits in its checkout.
2. On execution start (`ship epic` or FULL AUTO Stage 3), check `t3_thread_list` (`currentThreadId`, `pinned`). If unpinned, pin it (`t3_thread_organize`, `action: "pin"`, no `threadId`) so sweeps do not settle it mid-epic. Follow T3 PR linking/watching rules for owned PRs; never link a `t3_thread_launch` worker's PR.
3. Isolate each issue in a worktree: `delegate_task` (`isolation: "worktree"`) by default; `t3_thread_launch` (`t3-launch-worktrees`) only for requested top-level threads. Use fresh workers per wave and fix round.
4. Give each worker its file scope, issue link, proof bar, and orchestrator-owned merge order.
5. Each PR follows `tstack`: `full-send`, `sol-loop` (or `council` for architectural, security, multi-repo, or blocked PRs), `pr`, `file-pr`, `babysit-pr`, `## Review ledger`, and `pr-image`. Triage findings yourself; decline nits, out-of-scope items, and non-target edge cases.
6. Worker output is a claim: enforce [prove](../prove/SKILL.md) (`proof-pack.py verify`, inspect media) and its refusal-fallback and stop rules before merge. After 2 failed attempts sharing one premise, run Attack the Premise per [references/full-auto.md](references/full-auto.md).
7. Stay unattended under `full-send`'s four-gate rule; default reversible calls and log them in the plan.

## Stage 5: Sequential merge and live proof

1. Merge **one PR or non-overlapping wave at a time** after CI, previews, reviews, and Stage 4 proof pass. Settle merged `t3_thread_launch` workers per `t3-launch-worktrees` step 7.
2. Wait for production deploy health before rebasing and launching dependent waves.
3. Protect uptime: additive-first migrations, backwards-compatible cutovers, rollback or dead-man guards. Prune stale snapshots, remove temp worktrees, fast-forward local `main`.
4. Prove every deliverable live: prod health, real tool or UI runs, telemetry rows, PR screenshots, drift checks, and `proof-pack.py verify` on merged head with artifact inspection. Mocks and unit tests never close an epic.

## Stage 6: Close the loop

1. Update the **plan in place** with shipped status, PR links, deploy URLs, live proof, decisions, and manual steps.
2. Settle remaining merged `t3_thread_launch` workers. On clean completion with no open PRs or user steps, settle this thread last if Stage 4 pinned it (keep user pins; `t3_thread_organize`, `action: "settle"`, no `threadId`). Otherwise do not settle; `unpin` only if Stage 4 pinned it.
3. Report briefly: lead with blockers, link the plan and key PRs or deploys, state open PR/issue status, and say what is live and what needs the user.

## Traps

- `full send` is not the epic trigger; `full-send` belongs to each deliverable.
- Never run `ship epic` or FULL AUTO unpinned: sweeps settle unpinned threads and cut off waves.
- Never merge overlapping PRs; serialize shared files and deploys.
- Never stop at "PR opened" while CI, deploys, or waves run.
- Behind a chat bridge (e.g., `t3-slack`), post short milestone updates on shipped slices and say what runs next before ending a turn.
- FULL AUTO never bypasses `full-send` gates, CAPTCHAs, anti-bot/2FA, branch protection, or access denials.
