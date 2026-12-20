---
name: babysit-pr
description: Monitor a pull request through review and CI. Use when the user asks to monitor, watch, or babysit a PR.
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

- `ready` (default): required checks green, Greptile or Macroscope reviewed the
  head — or no gating bot has ever reviewed the PR — and no unresolved threads.
  Use this to babysit.
- `green`: required checks only. Use it when you only care about checks, not
  review bots.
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

With merge authority (the user asked, or you own the repo and `rules/AGENTS.md`
allows it), once every non-CI gate passes on the final HEAD (`proof-pack.py
verify`, `check-pr-body.py`, cross-family `APPROVE`, completed bot reviews,
resolved threads, no blocking human review — leaving only required CI pending),
enable auto-merge: `gh pr merge --squash --auto`, or in T3 Code
`pull_request_merge` with `method: "squash"`, `expectedHeadSha` and
`auto: true`. Disable auto-merge (`gh pr merge --disable-auto`) before pushing
any later commit. A push voids proof: prove again. When ready, merge with
`gh pr merge --squash`. Without merge authority (`full-stop`, Layer-2 workers),
never merge or set auto-merge: report the PR ready.

For a stack, pass `stack: true` to merge all layers: prove each layer's head
first. `auto: true` does not run `proof-pack.py verify`; disable it before any
push and never set it until all non-CI gates pass on the proved head.

## GitHub rate limits

`gh pr create`, `gh pr view`, and `gh pr checks` use GraphQL. When it is used
up, use REST (separate limit): `gh api repos/<owner>/<repo>/pulls/<n>` and
`.../commits/<sha>/check-runs`.

## Reviews

Only act on checks and comments newer than the latest push. Every bot or
reviewer comment starts as **decline** until you verify against the source that
it is a real bug in the intended path on the real target.

A factually true point about another platform or hardware, a rare or
hypothetical edge case, an unused flag, an extra guard, style, or extra tests
is a **decline** — never fix or bundle it, even while editing the same file.
Prefer fixes that delete or narrow code over adding new state, helpers, or
options.

If the repo has
`.macroscope/check-run-agents/*.md`, read those rules before replying to
Macroscope. CodeRabbit is advisory: never wait for it or hold a merge for it.

When declining a finding, reply with a one-line written reason (via
`leaving-pr-comments`) and resolve the thread.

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
