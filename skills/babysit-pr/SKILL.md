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

For a dependent draft, track upstream and apply [review readiness](../file-pr/SKILL.md#review-readiness) before waiting on bots.
Handle existing checks and comments first. Then call `watch_pull_request` and
end your turn. T3 Code wakes you when a check fails, required checks pass,
someone comments or reviews, or the branch conflicts.

- **Only the thread that owns the PR watches it.** Delegated children (reviewers, Sol rounds, `delegate_task` children) never call `watch_pull_request`; never watch PRs you do not own.
- **A wake is news, not a merge decision.** Check the merge gate yourself.
- **Unwatch when you hand off.** A watched thread stays in Working and out of the user's inbox. Call `unwatch_pull_request` before stopping (ready, blocked, or asking); merge or close ends it.
- **"Stopped watching, could not read it"** usually means GitHub's rate limit is exhausted. Check `gh api rate_limit --jq .resources.graphql`; if `remaining` is near 0, wait for `reset` with one background command, then watch again. Never retry in a tight loop.

### Optional: T3 Durable Workflow

For crash-safe unattended babysitting, put a workflow in `~/.t3/workflows/*.ts`, start it with `t3 workflow start <name> --key <key> --input ...`, and check with `t3 workflow show <run>`. It replaces the watcher; NEVER run a global `pullRequests.opened` trigger while a watcher is active.

### Everywhere else: `pr-wait`

Wait with `scripts/pr-wait` from this skill's directory (absolute path). Delegated children use it too, where native watches are not allowed.

```bash
pr-wait <pr> [--repo owner/name] [--until ready|green|any-change] [--allow-no-ci]
```

Prints one line per event. Exits 0 when `--until` is met or the PR merges, 1 when action is needed (failed check, conflicts, unresolved threads, closed), 2 on bad input. A repo with no required checks and no `pull_request` workflow counts as 0-CI (2 stable polls; `--allow-no-ci` forces this).

- `ready` (default): required checks green, active gating review bots finished on the current head (GitHub Codex Review via `chatgpt-codex-connector` checking `codex-review-state:v1`, where resolving all Codex inline threads clears stale `has_unresolved_findings`; Greptile/Macroscope if installed), and zero unresolved review threads. Falls back to `green` if no gating bot is active.
- `green`: required checks only.
- `any-change`: exit on the first event.

In Claude Code, use Monitor (`timeout_ms: 3600000`). Elsewhere, run one long command. Handle exit 1 before restarting. Resume watching after a push or interruption if checks or reviews remain pending. Never start a second watcher while another pid holds the lock. Kill the old pid only if events stop reaching you. Stay quiet when an event needs no action.

### Merge

Follow `full-send`'s Merge gate, including auto-merge and stacks. Proof must match the PR head. Without merge authority, report ready. Never merge or enable auto-merge in that case.

## GitHub rate limits

`gh pr create`, `gh pr view`, and `gh pr checks` use GraphQL. When it is used up, use REST: `gh api repos/<owner>/<repo>/pulls/<n>` and `.../commits/<sha>/check-runs`.

## Reviews

Act only on checks and comments newer than the latest push. Follow `sol-loop`'s decline-by-default triage: fix valid P0/P1 findings and real user-facing P2s in the intended path in one batched commit; decline narrow, rare, or out-of-scope P2 edge cases, nits, style, and extra guards with a one-line written reason (via `leaving-pr-comments`) and resolve the thread instead of chasing multi-round P2 trickle loops.

- **Cap `@codex review` at 1 batched re-run per PR.** Batch valid Codex and local review fixes into one push, then post one `@codex review` comment. This applies under `watch_pull_request` too. The connector does not auto-rerun on push. Never request review on intermediate pushes.
- **Merge gate:** wait for GitHub Codex Review (`chatgpt-codex-connector`) when active. Once all Codex inline threads on the current head are resolved (or after that single batched re-run has zero P0/P1 findings and every thread is resolved), do not loop again. Read `.macroscope/check-run-agents/*.md` before replying to Macroscope if present. CodeRabbit is advisory: never wait for it.

## Base branch and merging

Before merge, `git fetch` and compare the files changed on each side since the merge base. Check GitHub mergeability and protection even if `pr-wait` stops on `BEHIND`. Rebase only for conflicts (`DIRTY`), overlapping files or a strict up-to-date requirement. Prove the new head, push and wait for green.

If only unrelated files changed and GitHub permits a clean merge, keep the verified head and green CI. All other merge gates still apply. If another PR supersedes this one, stop watching and ask before closing unless authorized.

## Layer-2 worker

When an `epic` Orchestrator runs you as a Layer-2 worker, stay in your
worktree and scope, start no subagents, and do not manage merge order. Return the PR state, head SHA and open findings to
the Orchestrator.
