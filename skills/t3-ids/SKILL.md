---
name: t3-ids
description: Identify and resolve T3 Code thread, project, environment, run, scheduled-task, link and MCP/Executor IDs across local and remote hosts. Use whenever given an opaque T3 or MCP ID or link, or on thread_not_found.
---

# T3 Code and MCP IDs

T3 Code and MCP identifiers are opaque. Never grep local files, transcripts, or T3's SQLite database to locate one.

## Fast path: Executor (`t3id`)

When an Executor MCP server is available (inside T3 Code, in a local CLI, or from a remote client with no local T3 tools), check for the `t3id` app first (`tools.t3id.identify` or `search({ query: "t3 thread id" })`):

1. Call `tools.t3id.identify({ id })` with the raw ID, `https://app.t3.codes/threads/...` URL, or `[Title](t3-thread://v2/...)` link. Pass `include_preview: true` when you also need the latest reply snippet.
2. Read `kind`, `normalized_id`, `extracted` (`environment_id`, `thread_id`, `project_id`, `parent_thread_id`), and `matches` (host, title, status, link, workspace).
3. Follow `next_calls`: use `in_t3` when running inside T3 Code, or `via_executor` when running remotely.
4. Call `tools.t3id.hosts({})` to map environment IDs, check whether a laptop host is awake, or inspect T3-managed MCP server names across hosts.

## Fallback path: native T3 Code MCP

When Executor `t3id` is unavailable and you have native T3 Code tools:

1. **Unwrap links first.**
   - `https://app.t3.codes/threads/<envId>/<encodedId>` -> pass `environmentId` and URL-decode the thread segment **once**.
   - `[Title](t3-thread://v2/<envId>/<id>)` -> pass `environmentId` and keep literal `:` intact.
   - For `thread:delegated-task:...`, T3's canonical `threadId` keeps `command%3Amcp%3A...` single-encoded. Do not double-decode it; if pasted with literal `command:mcp:...`, re-encode the command tail.
2. **Resolve by pattern.**
   - Known thread (`mcp:launch:<sha256>`, `thread:delegated-task:...`, `thread:project:...`, `thread:subagent:...`, `thread:import:...`): call `t3_thread_read({ threadId, environmentId? })`.
   - `run:thread:<encodedThreadId>:ordinal:<n>`: decode `<encodedThreadId>` once and call `t3_thread_read`.
   - `command:mcp:<parentId>:delegate-task:<reqId>`: build `thread:delegated-task:` + `encodeURIComponent(id)` and call `t3_thread_read`.
   - `scheduled-task:...`: call `list_scheduled_tasks({ scheduledTaskId })`.
   - **Ambiguous `mcp:<uuid>`**: T3 uses `mcp:<uuid>` for **both** MCP-created projects and MCP-launched threads. Call `t3_thread_read` and `t3_project_read` (do not stop at `thread_not_found`).
   - **Bare `<uuid>`**: check `t3_environment_read` / `t3_environment_links`, `t3_thread_read`, and `t3_project_read`.
3. **Handle `thread_not_found` across hosts.**
   - IDs belong to one host. Call `t3_environment_links`, then retry with each reachable `environmentId`.
   - If Linked environments is off, ask the user to enable Settings -> Labs -> Linked environments.
   - If a laptop host is unreachable or asleep, report it once; never retry in a loop.

## Pattern reference

| Pattern | Meaning | Action |
| --- | --- | --- |
| `mcp:launch:<64-hex>` | Top-level thread from `t3_thread_launch` | `t3_thread_read` |
| `mcp:<uuid>` | **Ambiguous:** MCP thread OR MCP project | Probe both `t3_thread_read` and `t3_project_read` |
| `thread:delegated-task:command%3A...` | Subagent thread from `delegate_task` | `t3_thread_read` (embeds parent UUID) |
| `thread:project:<proj>:<uuid>` | Project-scoped / scheduled-task thread | `t3_thread_read` (embeds `projectId`) |
| `thread:subagent:<hex>` | Provider-owned subagent thread | `t3_thread_read` |
| `run:thread:<enc>:ordinal:<n>` | Run on a thread | Decode `<enc>` -> `t3_thread_read` |
| `scheduled-task:...` | Scheduled task | `list_scheduled_tasks` |
| `turn-item:...` / `message:...` | Item inside a thread | Pass `itemId` to `t3_thread_read` with its `threadId` |
| `<uuid>` | User thread, project, or environment | Probe env, thread, project |
| `app_` / `dpl_` / `acc_` / `call_` / `org_` | Executor V2 entity ID (not a T3 thread) | Inspect via Executor (`skills`/`search`), never `t3_thread_read` |

## Rules

- Report any resolved T3 thread by its returned `link` verbatim.
- Never echo raw API keys (`exp_...`) or read T3's SQLite files directly.
- Non-T3 strings (40-char git SHAs, GitHub PR numbers/URLs, Slack channel IDs) are outside this skill; route them to their own tools.
