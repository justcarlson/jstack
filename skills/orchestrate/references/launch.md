# Launch and recovery

Apply [dispatch](../SKILL.md#dispatch) first. Verify server, environment,
project, Git root, branch and resolved base SHA. Check provider, model and
exact option key in live `orchestrator_capabilities`. Report unavailable
targets. Never substitute. Machine IDs are server-local. Isolate untrusted
work in linked environments.

Same-project/linked children use async delegates (shared read-only or
worktree). Top-level callers launch across local projects directly via
`t3_thread_launch` without asking unless explicitly forbidden; leaves never
launch threads. Set `workspaceStrategy` explicitly.

- New worktree uses a verified `baseRef`. Remote default uses
  `remote/branch` and `startFromOrigin: true`. A stack uses its local parent
  and false; uncommitted edits stay put.
- Supply verified `worktreePath` for existing_worktree, or root for project checkout.

Send the brief in message or task without setup commands. Use a unique
`clientRequestId` per launch. Set worker `notifyOnCompletion: true` for
first result. Verify project, branch, path, run state and group via
`t3_thread_read`. For lost replies, check the thread or `t3_thread_list`
on the same server/project. Retry only the same request and ID. If
uncertain, block further launches.

## Lazy grouping

Main never calls `t3_thread_group`. Never use it in the same turn as
`t3_thread_launch` or `delegate_task`. Launch first, alone or with pin.
After launch returns, Layer 1 groups launches and Main in a separate
turn (action `group`) only if still ungrouped.

Skip grouping for plans and delegate-only work. Delegates inherit nesting.
Reuse Main's group or save one ID and name (<=80 characters) before the
first worker launch. Never move or ungroup threads. Skip denied or
unavailable grouping.

## Closeout

Follow the returned `next`. Never loop on timeout without next.
End for notification, schedule once or check after independent work.
Read final state. Return the verbatim link and outcome. Only the authorized
owner may settle IDs from this workflow's launches. Never infer ownership
from naming or creator.
Never settle Main, self, user threads or a requested open thread.

After merge or completed handoff with no user step, reread immediately.
Require idle (no queued, preparing, starting or running), unpinned, zero open
PRs or pending requests, no background tasks, no bound schedule and no user
post. Only then use `t3_thread_organize` action settle on the verified ID.
