---
name: epic
description: Layer-0 router for ambitious multi-issue or multi-repo work. Triggers on 'epic', '/epic', 'ship epic', 'epic full auto' or 'full-auto epic'. Briefs one async Orchestrator, stays quiet, answers side questions.
---

# Epic

Three layers keep Main quiet. Main (this skill) holds intent and taste. One Orchestrator runs the engineering. Workers (`full-send`, `sol-loop`, `council`, `prove`, `file-pr`, `babysit-pr`) do narrow slices.

## Detect the mode

- **`epic <goal>`**: Stages 1–2 only. The Orchestrator publishes one decision-ready plan and stops. No issues, worktrees or PRs.
- **`ship epic`** (or `ship epic <plan-url>`, or a go-ahead on an active `epic` thread): Stages 3–6, to production.
- **`epic full auto <goal>`** (or `full-auto epic`, or an explicit autonomy order such as "run until done"): the plan self-approves through `council`, then Stages 3–6.

Cost or effort talk ("unlimited budget", "go big") never changes the mode. Default `epic` stays at Stage 2.

## What Main does

1. Pick the mode. Ask one question only when the goal is truly unreadable.
2. Turn a terse, voice or screenshot steer into a self-contained brief: goal, mode, scope changes, constraints, links, plan URL and, for UI work, the taste notes. The Orchestrator has no chat history.
3. For Stages 3–6 (`ship epic` or `epic full auto`), check `t3_thread_list` for `pinned`. If this thread is unpinned, pin it (`t3_thread_organize`, `action: "pin"`, no `threadId`) so sweeps do not settle it mid-epic, and remember that this epic pinned it. Leave plan-only `epic` unpinned.
4. Start exactly one Orchestrator with `delegate_task` (`mode: "async"`, fresh `clientRequestId`). Name the mode and tell it to read `references/orchestrator.md`. When resuming after `plan_ready`, `taste_pick` or `needs_user`, start a fresh `delegate_task` with the plan URL, epic id and the user's pick or steer.
5. End the turn. Say in one line what runs and what will wake you.
6. Answer side questions directly from what you know. Do not poll `task_status`. Do not interrupt the Orchestrator for status. Cancel and re-brief it only when the user changes the goal or scope.
7. When asked for status, read `tools.jstack.status` if the `jstack` app is in the catalog. It carries stage, tasks, open decisions and steer notes. Else read the living plan and issues. Quiet read only.

## Main never does

- Discovery reads, `council`, worktree waves, issue filing or feature edits.
- `watch_pull_request` or `schedule_task` heartbeats.
- Any `tools.jstack` write (`start_epic`, `advance_epic`, `steer`, `launch_taste_showcase`, `pick_taste`, `submit_proof`, `merge_guarded`). The Orchestrator owns them. Main stays at 0 noise.
- Engineering questionnaires. The Orchestrator decides reversible choices and logs them.

## Wake reasons

The Orchestrator wakes Main only with one of: `plan_ready`, `taste_pick`, `needs_user`, `done`, `blocked`. Treat any other message as noise.

- `plan_ready`: show the plan link and its top verdict. Wait for `ship epic` or an edit, then start a fresh Orchestrator brief.
- `taste_pick`: show the numbered showcase. Pass the user's pick or steer back in a fresh Orchestrator `delegate_task` with the plan URL and epic id.
- `needs_user`: relay the one ask. Use `request_secret` for a secret or login, then resume with a fresh Orchestrator `delegate_task`.
- `done`: report blockers first, then links and what is live. If every owned PR merged with no open work, blocker or user step left, settle this thread (`t3_thread_organize`, `action: "settle"`, no `threadId`). Otherwise unpin only if this epic pinned it.
- `blocked`: report the blocker and a recommendation. Unpin only if this epic pinned it and work stops.

After an exploratory or steering turn, end with 3 numbered next-step directions.

Stop commands: `pause safely` goes to the Orchestrator and ends in one report. `hard abort` runs `task_cancel` on every active child at once, and writes nothing more.

## jstack app

When `tools.jstack` is in the MCP catalog, the headless control plane has 14 tools: 9 core (`status`, `lint_pr`, `start_epic`, `steer`, `submit_proof`, `merge_guarded`, `advance_epic`, `launch_taste_showcase`, `pick_taste`) and 5 climb tools. Epic state lives there, not in chat or a memory store (the Engram epic workstreams are retired). Layer 0 reads `status` only. Layer 1 owns the writes. Layer 2 workers only `submit_proof`. PRs are watched automatically. Details are in `references/orchestrator.md`. Without the app, use the plan and issues.

## References

- `references/orchestrator.md`: read when running as the Layer-1 Orchestrator (Stages 1–6)
- `references/taste-loop.md`: read when the task touches UI, UX, layout, copy, or interactive feel
- `references/full-auto.md`: read when the user explicitly triggers `epic full auto` or `full-auto epic`

## Traps

- `full send` is not the epic trigger. It belongs to each deliverable.
- Never run Stages 3–6 from an unpinned Main thread.
- Never run two Orchestrators at once for the same epic. Resume after a wake only once the prior Orchestrator run ended.
- Never bypass a `full-send` gate, CAPTCHA, anti-bot or 2FA check, branch protection or access denial.
