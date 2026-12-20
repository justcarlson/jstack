---
name: babysit-pr
description: Watch a PR through CI and review bots. Use to monitor, watch, or babysit a PR.
---

# Babysit PR

## Waiting

Never write a watcher, polling loop, or `sleep` loop. Use one watcher per PR:
`watch_pull_request` in T3 Code, `pr-wait` elsewhere. Never run both on one PR.
Every watcher on a GitHub account shares one rate limit.

### In T3 Code: `watch_pull_request`

Handle existing checks and comments first. Then call `watch_pull_request` and
end your turn. T3 Code wakes you when a check fails, required checks pass,
someone comments or reviews, or the branch conflicts.

- **Only the thread that owns the PR watches it.** If you are a delegated
  child task (a reviewer, a Sol round, any `delegate_task` child), never call
  `watch_pull_request`. The parent owns the PR. Do not watch PRs you are not
  working on.
- **A wake is news, not a merge decision.** Check the merge gate yourself.
- **Unwatch when you hand off.** A watched thread stays in Working and out of
  the user's inbox. When you stop (ready, blocked, or asking a question), call
  `unwatch_pull_request` first. A merge or close ends the watch itself.
- **"Stopped watching, could not read it"** usually means the GitHub rate
  limit is used up. Run `gh api rate_limit --jq .resources.graphql`. If
  `remaining` is near 0, wait for `reset` with one background command, then
  watch again. Never retry in a tight loop.

### Optional: T3 Durable Workflow

For a crash-safe, unattended babysit, put a workflow in `~/.t3/workflows/*.ts`
and start it by hand: `t3 workflow start <name> --key <key> --input ...`. Check
with `t3 workflow show <run>`. It replaces the watcher. NEVER run a global
`pullRequests.opened` trigger while a watcher is active on the PR.

### Everywhere else: `pr-wait`

Wait with `scripts/pr-wait` from this skill's directory (absolute path).
Delegated children use it too, where native watches are not allowed.

```bash
pr-wait <pr> [--repo owner/name] [--until ready|green|any-change] [--allow-no-ci]
```

It prints one line per real event. It exits 0 when `--until` is met or the PR
merges, 1 when it needs you (a required check failed, conflicts, unresolved
threads, PR closed), and 2 on bad input. A repo with no required
checks and no `pull_request` workflow counts as 0-CI and finishes after two
stable polls; `--allow-no-ci` forces that.

- `ready` (default): required checks green, every active gating review bot
  finished on the current head (GitHub Codex Code Review via
  `chatgpt-codex-connector` checking `<!-- codex-review-state:v1 {...} -->`
  `status`, `commit_sha`, and `has_unresolved_findings`; Greptile/Macroscope
  when installed, ignored when absent), and zero unresolved review threads.
  Falls back to `green` when no gating bot is active on the PR.
- `green`: required checks only.
- `any-change`: exit on the first event.

In Claude Code, run it with the Monitor tool (`timeout_ms: 3600000`), so each
line wakes you. Without a monitor, run it as one long command. It ends on its
own.

Restart it after you push, after an exit 1, and after a resume. It remembers
what it already reported, so nothing in between is lost. If it reports another
pid watches the PR, do not start a second one. Kill the old one only if its
events do not reach you.

With either watcher: when an event needs no action, end your turn without a
message. Never post or say "still waiting".

### Merge

Follow `full-send`'s canonical Merge gate (including auto-merge and stack rules). A push voids proof: prove again. Without merge authority (`full-stop`, Layer-2 workers), never merge or set auto-merge.

## GitHub rate limits

`gh pr create`, `gh pr view`, and `gh pr checks` use GraphQL. When it is used up, use REST: `gh api repos/<owner>/<repo>/pulls/<n>` and `.../commits/<sha>/check-runs`.

## Reviews

Act only on checks and comments newer than the latest push. Follow `sol-loop`'s canonical decline-by-default triage: fix only verified bugs in the intended path; decline nits, style, rare/hypothetical cases, and extra guards with a one-line written reason (via `leaving-pr-comments`) and resolve the thread.

Wait for GitHub Codex Review (`chatgpt-codex-connector`) whenever it is active on the PR; do not merge before its `codex-review-state:v1` completes cleanly on the current head with zero unresolved threads. Read `.macroscope/check-run-agents/*.md` before replying to Macroscope if present. CodeRabbit is advisory: never wait for it.

## Base branch and merging

Watch changes to `main` and rebase when needed. `pr-wait` reports when new base
commits touch this PR's files and when it becomes BEHIND or DIRTY.
`watch_pull_request` reports conflicts only, so check BEHIND before calling the
PR ready.
If an overlapping PR makes this one obsolete, stop monitoring and ask before
closing it unless closure was authorized.

Stop when `pr-wait` exits 0, or in T3 Code when the merge gate passes on the
latest head. Without merge authority (see Merge), report the PR ready. Right
before merge, run `git fetch` and recheck. Never merge when BEHIND or DIRTY, or
when base commits after the last green run touch this PR's files. Rebase, push,
and wait for green again.

## Layer-2 worker

When an `epic` Orchestrator runs you as a Layer-2 worker, stay in your
worktree and scope, start no subagents, and do not manage merge order. Return the PR state, head SHA and open findings to
the Orchestrator.
