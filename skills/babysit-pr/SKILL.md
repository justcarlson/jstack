---
name: babysit-pr
description: Watch a PR through CI and review bots. Use to monitor, watch, or babysit a PR.
---

# Babysit PR

One watcher per PR. No custom watchers, polling or `sleep` loops. Quota is account-wide. For dependent drafts track upstream and apply [review readiness](../file-pr/SKILL.md#review-readiness) before waiting on bots.

## T3 Code

Only the owning thread may call `watch_pull_request`, never delegated children (including `delegate_task`). Handle checks/comments first, watch and end your turn. On wake (failure, required checks passed, comment, review, conflict) recheck the merge gate.

Call `unwatch_pull_request` before handoff, questions or stopping ready/blocked. Merge or close ends watching.

A durable workflow (`~/.t3/workflows/*.ts`) can replace the watch. Use `t3 workflow start <name> --key <key> --input ...` and `t3 workflow show <run>`. Never run global `pullRequests.opened` alongside a watcher.

## `pr-wait` elsewhere or for children

Use this skill's `scripts/pr-wait` by absolute path.

```bash
pr-wait <pr> [--repo owner/name] [--until ready|green|any-change] [--allow-no-ci]
```

- `green` waits for required checks only.
- `ready` (default) requires `green`, active gating bots (Codex, Greptile, Macroscope) done on this head and no unresolved threads. It falls back to `green` without gating bots.
- `any-change` stops at the first event.

One line per event. Exit `0` on `--until` or merge, `1` for action before restart, `2` for bad input or lock. Use Claude Code Monitor (`timeout_ms: 3600000`) or one long command elsewhere. Resume pending watches after pushes or interruptions. Stay quiet unless action is needed.

## Rate limits

On "Stopped watching, could not read it" run `gh api rate_limit --jq .resources.graphql`. If `remaining` nears 0, wait for `reset` in one background command, then rewatch. No retry loops.

Out of GraphQL quota for `gh pr create`, `gh pr view` or `gh pr checks`? Use REST (`gh api repos/<owner>/<repo>/pulls/<n>`, `.../commits/<sha>/check-runs`).

## Reviews

Act only on checks/comments newer than the last push. Use [`sol-loop` triage](../sol-loop/SKILL.md#triage). Fix verified P0/P1s and user-facing P2s on the intended path. Decline narrow, rare or out-of-scope P2s and nits with a one-line reason via `leaving-pr-comments`. Resolve the thread.

Read `.macroscope/check-run-agents/*.md` before replying to Macroscope if present. Never wait for CodeRabbit.

Cap `@codex review` at 1 batched re-run per PR, even under `watch_pull_request`. Push local and Codex fixes in one commit, then post `@codex review`. Pushes do not trigger review. Never request it mid-batch.

Wait for active GitHub Codex Review (`chatgpt-codex-connector`). Stop once all Codex inline threads on this head are resolved or the single rerun has zero P0/P1 and all threads resolved.

## Merge

Run `git fetch` and compare changed files on both sides since merge base. Check GitHub mergeability and protection even on `BEHIND`. Rebase only for `DIRTY` conflicts, file overlap or strict up-to-date rules. Prove, push and wait for green after rebasing. Keep the green head for unrelated changes if mergeable.

Apply `full-send`'s merge gate (stacks, auto-merge, proof matching PR head). Without merge authority, report ready and never merge or enable auto-merge. If superseded, unwatch. Ask before closing unless authorized.

## Layer-2 worker

Under `epic` stay in scope and worktree. No subagents or merge ordering. Return PR state, head SHA and open findings to the Orchestrator.
