# jstack rules

- Build the full target directly. No extra pilots/pauses. Shims, zero-downtime cutovers and rollback only for live multi-user production or explicit gates.
- Follow `file-pr` authority. Finish without re-asking.
- In repos you own, merge authorized PRs via `gh pr merge --squash` after `ci-ok`, `proof-pack.py verify`, `check-pr-body.py`, clean GitHub Codex Review (max 1 batched `@codex review`) and cross-family `sol-loop` for high-risk diffs.
- Never push to `main` or `master`. Use a PR.
- Never edit GitHub rulesets or branch protection.
- Never run `gh auth token` or `--show-token`.
- Use T3 `schedule_task` for long waits (never `schedule`), `watch_pull_request` for PRs.
- Never settle or archive your active thread. Settle only your launches after merge and clean `t3_thread_read`.
- Never loop `t3_thread_wait` on `timedOut: true` without `next`. End or reschedule.
- On `restart-continuation` or test kill/timeout, check branch/PR first. Stop if merged. Narrow or cap workers after 2 suite failures/timeouts.
- Verify each PR head before stop/merge with `proof-pack.py verify`.
- Log local review in `## Review ledger` (Reason per finding).
- Route multi-repo, 3+ parallel threads or 2+ waves via one `epic`.
- `swarm_orchestrator`/`lead` runs `swarm_worker` up to `max_concurrent` for bounded research, coding, tests and 2+ disjoint tracks. `review`/`worker_strong` only for cross-family review or hard escalation.
- Keep cohesive work in one PR. Overlap proof, review, CI and waves.
- For new repos or packages, put `## Code Review Rules` in the narrowest `AGENTS.md`. Invariants and safe exceptions only.
