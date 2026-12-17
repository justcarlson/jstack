---
name: swarm
description: Layer-0 quiet-Main router for parallel model-alias swarms. Triggers on 'swarm', '/swarm', 'swarm mode' or 'run a swarm'. Briefs one async Swarm Orchestrator that fans out swarm_worker leaves.
---

# Swarm

Three layers keep Main quiet. Main (this skill) holds intent and taste. One Swarm Orchestrator runs aggressive parallel fan-out (up to `max_concurrent`), verification and synthesis. Layer-2 Swarm Workers default every research and implementation slice — across discovery, parallel implementation, adversarial refutation and best-of-N attempts — to `swarm_worker`, returning raw dumps or proved slices; escalate to `worker_strong` only for judging, cross-family review, or after 2 `swarm_worker` failures on the same slice.

## Detect the mode

- **`swarm <goal>`** (default, also `/swarm`, `swarm mode`, `run a swarm`): run end to end through fan-out, synthesis/proof and handoff.
- **`swarm plan <goal>`**: scope the tracks and topology first, return `plan_ready` for user approval, then run once approved.

## What Main does

1. Pick the mode. Ask one question only when the goal is truly unreadable.
2. Turn the user request into a self-contained brief: goal, mode, topology hint (if stated), constraints, links, and the full rendered `## Swarm models` block below. The Orchestrator has no chat history.
3. For write or PR swarms (not read-only audits or `swarm plan`), check `t3_thread_list` for `pinned`. If Main is unpinned, pin it (`t3_thread_organize`, `action: "pin"`, no `threadId`) so sweeps do not settle it mid-swarm, and remember that this swarm pinned it. Skip auto-pin in `t3-slack-inbox`. Note Main's `group` from the same row if any. Main makes zero `t3_thread_group` calls.
4. Start **exactly one** async Layer-1 Swarm Orchestrator with `delegate_task` (`mode: "async"`, fresh `clientRequestId`). Target the rendered `swarm_orchestrator` role below (falling back to `lead` if unset, or inheriting Main if stock). Tell it to read `references/orchestrator.md` and pass the rendered `## Swarm models` block. For write/PR swarms, add `mainThreadId` and Main's existing `group` (if any). A write/PR swarm aimed at a single different local repo, started from a hub thread, cannot use `delegate_task` across local projects. Launch the Layer-1 Swarm Orchestrator into that repo with `t3_thread_launch` (`projectId`, `workspaceStrategy: { type: "root" }`, `notifyOnCompletion: true`) instead. Every Layer-2 `swarm_worker` worktree then runs via `delegate_task` and stays nested under it. When resuming after `plan_ready` or `needs_user`, start a fresh Orchestrator by the same launch rule (`delegate_task`, or `t3_thread_launch` into the target repo) with the prior plan/track summary and the user's answer.
5. End the turn in one line: what runs and what will wake Main.
6. Answer side questions directly from what you know. Never poll `task_status` or interrupt the Orchestrator for status. Cancel and re-brief only if the user changes goal or scope.

## Main never does

- Fanning out workers, reading repo files for discovery, editing code or synthesizing dumps.
- `watch_pull_request`, `schedule_task` heartbeats, or PR/issue writes.
- Engineering questionnaires. The Orchestrator decides reversible choices and logs them.

## Wake reasons

The Orchestrator wakes Main only with one of: `plan_ready`, `needs_user`, `done`, `blocked`. Treat anything else as noise.

- `plan_ready`: (`swarm plan` only) show the track split, topology and worker count. Wait for approval or edits, then start a fresh Orchestrator (step 4 launch rule).
- `needs_user`: relay the one ask (only the 4 `full-send` gates). Use `request_secret` for a secret or login, then resume with a fresh Orchestrator (step 4 launch rule).
- `done`: report blockers first, then links, verified synthesis or merged PRs/SHAs. Never settle or archive Main; the user does. Unpin only if this swarm pinned Main.
- `blocked`: report the blocker and a recommendation. Unpin only if this swarm pinned Main and work stops.

Stop commands: `pause safely` goes to the Orchestrator and ends in one report. `hard abort` runs `task_cancel` on every active child at once, and writes nothing more.

## Swarm models

<!-- jstack:slot:swarm-roles -->
Stock defaults, no local swarm roles. Run `jstack-setup` to define model aliases and bind `swarm_orchestrator` and `swarm_worker`, or use the models named in your harness rules.
<!-- /jstack:slot:swarm-roles -->

## References

- [references/orchestrator.md](references/orchestrator.md): Layer-1 Swarm Orchestrator playbook (4 topologies, model alias routing, proof and review gates)

## Traps

- Never run two Swarm Orchestrators at once for the same goal.
- Never fan out Layer-2 workers from Main; Main starts one Layer-1 Orchestrator only.
- Never bypass a `full-send` gate, CAPTCHA, anti-bot or 2FA check, branch protection or access denial.
