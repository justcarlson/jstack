---
name: epic
description: Layer-0 router for ambitious multi-issue or multi-repo work. Triggers on 'epic', '/epic', 'ship epic', 'epic full auto' or 'full-auto epic'. Briefs one async Orchestrator, stays quiet, answers side questions.
---

# Epic

Three layers keep Main quiet. Main (this skill) holds intent and taste. One Orchestrator runs the engineering. Workers (`full-send`, `sol-loop`, `council`, `prove`, `file-pr`, `babysit-pr`) do narrow slices.

## Detect the mode

- **`epic <goal>`**: Stages 1–2 only. The Orchestrator publishes one decision-ready plan and stops. No issues, worktrees or PRs.
- **`ship epic`** (or `ship epic <plan-url>`, or a go-ahead on an active `epic` thread): Stages 3–6, to production.
- **`epic full auto <goal>`** (or `full-auto epic`, or an explicit autonomy order such as "run until done"): the plan self-checks and enters Stages 3–6 directly (`council` is explicit-only).

Cost or effort talk ("unlimited budget", "go big") never changes the mode. Default `epic` stays at Stage 2.

## What Main does

1. Pick the mode. Ask one question only when the goal is truly unreadable.
2. Turn a terse, voice or screenshot steer into a self-contained brief: goal, mode, scope changes, constraints, links, plan URL and, for UI work, the taste notes. The Orchestrator has no chat history.
3. For Stages 3–6 (`ship epic` or `epic full auto`), check `t3_thread_list` for `pinned`. If this thread is unpinned, pin it (`t3_thread_organize`, `action: "pin"`, no `threadId`) so sweeps do not settle it mid-epic, and remember that this epic pinned it. Leave plan-only `epic` unpinned. Skip the auto-pin in `t3-slack-inbox`. The same `t3_thread_list` row shows Main's `group`, if any. Main makes zero `t3_thread_group` calls.
4. Start exactly one Orchestrator with `delegate_task` (`mode: "async"`, fresh `clientRequestId`). Name the mode and tell it to read `references/orchestrator.md`. For Stages 3–6, add `mainThreadId` and Main's existing `group` (if any). Keep `delegate_task` for plan-only `epic`, same-repo epics and multi-repo epics. Exception: Stages 3–6 aimed at a single different local repo from a hub thread. `delegate_task` cannot cross local projects, so launch the Orchestrator into that repo with `t3_thread_launch` (`projectId`, `workspaceStrategy: { type: "root" }`, `notifyOnCompletion: true`). T3 auto-groups Main (top-level) with it, and every Stage 4 worker runs there via `delegate_task` (`isolation: "worktree"`), nested under it. On `done` or `blocked`, settle that Orchestrator if `t3-launch-worktrees` step 7 passes. When resuming after `plan_ready`, `taste_pick` or `needs_user`, start a fresh Orchestrator by the same launch rule (`delegate_task`, or `t3_thread_launch` into the target repo) with the plan URL, epic id and the user's pick or steer.
5. End the turn. Say in one line what runs and what will wake you.
6. Answer side questions directly from what you know. Do not poll `task_status`. Do not interrupt the Orchestrator for status. Cancel and re-brief it only when the user changes the goal or scope.
7. When asked for status, read the living plan and issues. Quiet read only.

## Main never does

- Discovery reads, `council`, worktree waves, issue filing or feature edits.
- `watch_pull_request` or `schedule_task` heartbeats.
- Plan, issue or PR writes. The Orchestrator owns them. Main stays at 0 noise.
- Engineering questionnaires. The Orchestrator decides reversible choices and logs them.

## Wake reasons

The Orchestrator wakes Main only with one of: `plan_ready`, `taste_pick`, `needs_user`, `done`, `blocked`. Treat any other message as noise.

- `plan_ready`: show the plan link and its top verdict. Wait for `ship epic` or an edit, then start a fresh Orchestrator brief.
- `taste_pick`: show the numbered showcase. Pass the user's pick or steer back in a fresh Orchestrator (step 4 launch rule) with the plan URL and epic id.
- `needs_user`: relay the one ask. Use `request_secret` for a secret or login, then resume with a fresh Orchestrator (step 4 launch rule).
- `done`: report blockers first, then links and what is live. Never settle or archive this thread; the user does. Unpin only if this epic pinned it.
- `blocked`: report the blocker and a recommendation. Unpin only if this epic pinned it and work stops.

After an exploratory or steering turn, end with 3 numbered next-step directions.

Stop commands: `pause safely` goes to the Orchestrator and ends in one report. `hard abort` runs `task_cancel` on every active child at once, and writes nothing more.

## Roles

<!-- jstack:slot:roles -->
Stock defaults, no local roles. Use the models named in your harness rules.
<!-- /jstack:slot:roles -->

## References

- `references/orchestrator.md`: read when running as the Layer-1 Orchestrator (Stages 1–6)
- `references/taste-loop.md`: read when the task touches UI, UX, layout, copy, or interactive feel
- `references/swarm-pattern.md`: read when fanning cheap workers out, or before a hard task needs several attempts
- `references/full-auto.md`: read when the user explicitly triggers `epic full auto` or `full-auto epic`

## Traps

- `full send` is not the epic trigger. It belongs to each deliverable.
- Never run Stages 3–6 from an unpinned Main thread outside `t3-slack-inbox`.
- Never run two Orchestrators at once for the same epic. Resume after a wake only once the prior Orchestrator run ended.
- Never bypass a `full-send` gate, CAPTCHA, anti-bot or 2FA check, branch protection or access denial.
