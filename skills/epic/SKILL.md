---
name: epic
description: Route epic, ship epic, epic full auto, full-auto epic, multi-repo work, 3+ parallel threads or multiple waves through one Orchestrator.
---

# Epic

Main briefs one Orchestrator. Only the Orchestrator launches and supervises workers.

## Detect the mode

- **`epic <goal>`**: Stages 1–2 only. The Orchestrator publishes one decision-ready plan and stops. No issues, worktrees or PRs.
- **`ship epic`** (or `ship epic <plan-url>`, or a go-ahead on an active `epic` thread): Stages 3–6 within the authorized scope.
- **`epic full auto <goal>`** (or `full-auto epic`, or an explicit autonomy order such as "run until done"): the plan self-checks and enters Stages 3–6 directly (`council` is explicit-only).

Without the keyword, preserve the requested goal and stopping point. Fan-out changes routing only. Cost or effort talk never changes mode.

## What Main does

1. Pick the mode. Ask one question only when the goal is truly unreadable.
2. Brief the Orchestrator without chat history. Include mode, goal, scope changes, user approval and limits, links, plan URL and UI taste notes. Tell it to read `references/orchestrator.md`.
3. For Stages 3–6, pass `t3_thread_list.currentThreadId` as `mainThreadId` with Main’s `group`. Pin an unpinned Main with `t3_thread_organize` (except in `t3-slack-inbox`) and remember if you pinned it. Main never groups threads.
4. Run one Orchestrator. On resume, include the plan URL, epic id and user steer. Before **any replacement**, call `task_cancel` on the previous delegate's task id, even if completed or settled. Pending worker callbacks can revive it. Confirm it stopped.

   - Follow [dispatch](../t3-launch-worktrees/SKILL.md#dispatch). For plan-only or same-project work without top-level waves use one async `delegate_task` with nested delegates.
   - For cross-repo execution or any top-level worker wave, use one `t3_thread_launch` with `notifyOnCompletion: false`. Pass `mainThreadId` even for audits. Require `t3_thread_send` only on the five wake reasons. Resume a launched Orchestrator in place.
   - Use a fresh `clientRequestId` per start. If a delegate discovers a top-level wave, use its `blocked` checkpoint to switch before launch. On `done` or `blocked`, settle a launched Orchestrator only if `t3-launch-worktrees` step 7 passes.
5. End the turn. Say in one line what runs and what will wake you.
6. Answer side questions directly from what you know. Do not poll `task_status`. Do not interrupt the Orchestrator for status. Re-brief on scope changes via step 4.
7. When asked for status, read the living plan and issues. Quiet read only.

## Main never does

- Discovery reads, `council`, worktree waves, issue filing or feature edits.
- `watch_pull_request` or `schedule_task` heartbeats.
- Plan, issue or PR writes. The Orchestrator owns them. Main stays at 0 noise.
- Engineering questionnaires. The Orchestrator decides reversible choices and logs them.

## Wake reasons

The Orchestrator wakes Main only with one of: `plan_ready`, `taste_pick`, `needs_user`, `done`, `blocked`. Treat any other message as noise.

- `plan_ready`: show the plan link and its top verdict. Wait for `ship epic` or an edit, then resume via step 4.
- `taste_pick`: show the numbered showcase. Resume via step 4 with the user’s pick.
- `needs_user`: relay the one ask. Use `request_secret` for a secret or login, then resume via step 4.
- `done`: report blockers first, then links and what is live. Never settle or archive this thread; the user does. Unpin only if this epic pinned it.
- `blocked`: handle a routing switch via step 4. Report real blockers with a recommendation. Unpin only if this epic pinned it and work stops.

Relay stop commands to the Orchestrator. `pause safely` ends in one report. On `hard abort`, cancel active delegates and stop launched workers without further writes.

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
