---
name: t3-launch-worktrees
description: Launch requested T3 Code threads in the intended checkout, or recover an uncertain launch.
---

Use current T3 schemas and routing rules. Use `t3_thread_launch` only for a user-requested new top-level thread; use `delegate_task` for child work in the current project (or a remote `target.environmentId`). For a worktree in another local repo from a different project, use `t3_thread_launch`, or launch the orchestrator in the target project so its workers use `delegate_task`.

Thread groups: `delegate_task` never creates a group; a subagent spawned after its parent joins a group inherits `group` and stays nested under the parent. T3 auto-groups and passes the group on through `t3_thread_launch` and `create_threads` only for top-level callers. Subagent and workflow callers do not, and self-grouping does not change that: call `t3_thread_group({environmentId?, threadId: launchedThreadId, action: "group", group: {id, name}})` on each launched thread, and on an ungrouped `mainThreadId` if needed. Grouping is cosmetic: on any `t3_thread_group` error (tool absent, `capability_denied`, `invalid_request`, runtime-mode denial), skip it and never block a launch. Never `ungroup` or move a thread you did not group.

1. Verify the target server, project Git repository, and intended base ref. Do not assume `main`. Resolve requested models and settings through `orchestrator_capabilities`. For another machine, pass its `environmentId`; IDs belong to that machine.
2. Set `workspaceStrategy`:
   - New checkout: `{type: "worktree", baseRef: "<verified-ref>"}`.
   - Stack: parent branch as `baseRef`, `startFromOrigin: false`. Uncommitted edits are not copied.
   - Existing checkout: `{type: "existing_worktree", worktreePath: "<verified-project-worktree>"}`.
   - Project checkout: `{type: "root"}`.

   Omission uses the project root, regardless of UI defaults or shell directory. Always supply worktree `baseRef`: optional in the schema, it was required at runtime in a previous failed launch.
3. Put the goal, essential context, constraints, and authorized stopping point in `message`; no checkout setup. Retain a unique `clientRequestId` for the launch. Pass `notifyOnCompletion: true` when you must act on the worker's completion.
4. Launch, then use `t3_thread_read` to verify project, branch, worktree path, and run state. When joining an explicit group, also verify `group.id`. If the worker is ungrouped (for example on a remote host), call `t3_thread_group({environmentId?, threadId, action: "group", group})`. If it is in another group, leave it.
5. After an error or lost reply, read the known thread or find recent matches with `t3_thread_list` on that server and project. A failed launch may still create a thread. Retry the same launch with the same request ID. If recovery remains uncertain, report the blocker instead of creating another thread.
6. Follow `t3_thread_wait` instructions to the stopping point, then read the result. Obey returned `next`; end the turn when instructed. Report the returned `link` verbatim and verified outcome or blocker. Launch success is not task completion. If `t3_thread_wait` returns `timedOut: true` without `next`, never re-call it every 45 s: end the turn (`notifyOnCompletion` wakes you), set a one-shot `schedule_task`, or check once after other work.
7. Settle only a `threadId` returned by this workflow's own `t3_thread_launch`, after its PR merges or its handoff closes out with no user step left, unless the launch asked it to stay open. First check `t3_thread_read`: `status` is not `running`/`preparing`/`starting`/`queued`, `pinned` is `false`, `openPullRequestCount` and `pendingRequestCount` are `0`, `pendingBackgroundTasks` is empty, no `schedule_task` is bound to it, and the user has not posted in it. Then call `t3_thread_organize` (`action: "settle"`, `threadId`). Never settle your own thread. Do not infer a worker from `createdBy: "agent"` or an `mcp:launch:*` id: `t3-slack` makes user Slack threads with `t3_thread_launch`.
