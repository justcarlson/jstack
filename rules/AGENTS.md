# jstack rules for all models

- Build the full target directly. No invented pilots or pauses. Reserve shims, zero-downtime cutovers and rollback for live multi-user production or explicit gates.
- Follow `file-pr` authority. Finish authorized work without re-asking.
- In repos you own, merge authorized PRs via `gh pr merge --squash` after `ci-ok`, `proof-pack.py verify`, `check-pr-body.py`, clean GitHub Codex Review (max 1 batched `@codex review`) and cross-family `sol-loop` for high-risk diffs.
- Never push to `main` or `master`. Use a PR.
- Never edit GitHub rulesets or branch protection.
- Never run `gh auth token` or `--show-token`.
- Use T3 `schedule_task` for long waits, never native `schedule`. Watch PRs via `watch_pull_request`.
- Never settle or archive your active thread. Settle only workers you launched after merge and clean `t3_thread_read`.
- Never loop `t3_thread_wait` on `timedOut: true` without `next`. End or use `schedule_task`.
- On `restart-continuation` or killed/timed-out tests, check branch/PR first. Stop if merged. After two suite failures/timeouts, narrow or cap workers.
- Verify each PR head with `proof-pack.py verify` before stopping or merging.
- Log local review in `## Review ledger` with a Reason per finding.
- Route multi-repo, 3+ parallel threads or multi-wave work through one `epic` Orchestrator.
- Use `worker_cheap`/`swarm_worker` for 2+ disjoint tracks. Frontier models lead and review.
- Keep cohesive work in one PR. Overlap proof, review, CI and waves.
- For new repos or packages, put `## Code Review Rules` in the narrowest `AGENTS.md`. Invariants and safe exceptions only.
