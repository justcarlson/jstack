# Launch and recovery

Apply [dispatch](../SKILL.md#dispatch) first. Verify server, environment,
project, Git root, intended branch and resolved base SHA. Use the live
`orchestrator_capabilities` catalog for provider, model and exact option key.
Report unavailable targets; never substitute. Machine IDs are local to the
target server. Isolate untrusted work in linked environments.

Same-project/linked children use async delegates (shared read-only or
worktree). Top-level callers launch across local projects directly via
`t3_thread_launch` without asking unless explicitly forbidden; leaves never
launch threads. Set `workspaceStrategy` explicitly.

- New worktree uses a verified `baseRef`. Remote default uses
  `remote/branch` and `startFromOrigin: true`. A stack uses its local parent
  and false; uncommitted edits stay put.
- Supply verified `worktreePath` for existing_worktree, or root for project checkout.

Use a unique `clientRequestId` per launch. Put the brief in message or task,
without setup commands. Set worker `notifyOnCompletion: true` for first
result. Verify project, branch, path, run state and group with `t3_thread_read`.
After a lost reply read the thread or `t3_thread_list` (same server/project).
Retry only the identical request and ID; if uncertain, block before creating
anything else.

## Lazy grouping

No grouping for plans or delegate-only work. Before the first top-level
worker launch persist one group ID and name (<=80 characters). Reuse Main's
group. Delegates inherit nesting. Check automatic grouping first. Layer 1
may use `t3_thread_group` action group on ungrouped launches and Main.
Never ungroup or move a thread. Skip unavailable or denied
grouping without blocking work.

## Closeout

Follow the returned next instruction. Never loop on a timed-out wait without
next. End for notification, schedule once or check after independent work.
Read final state and return the verbatim link and outcome. Launch alone is
insufficient. Only the permitted owner may settle IDs returned by this
workflow's own launches. Never infer ownership from naming or creator.
Never settle Main, self, user threads or a requested open thread.

After merge or completed handoff with no user step, reread immediately.
Require idle (no queued, preparing, starting or running), unpinned, zero open
PRs or pending requests, no background tasks, no bound schedule and no user
post. Only then use `t3_thread_organize` action settle on the verified ID.
