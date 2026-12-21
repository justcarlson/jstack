# jstack rules for all models

- Build the full target directly. Never invent mini-pilots or Phase 1 pauses. Add compatibility shims, zero-downtime cutovers or rollback guards only when live multi-user production or an explicit safety gate requires them.
- When asked to ship, prove, review, fix failures and merge without re-asking.
- In repos you own, merge via `gh pr merge --squash` after `ci-ok`, `proof-pack.py verify`, `check-pr-body.py`, clean GitHub Codex Review (max 1 batched `@codex review`) and cross-family `sol-loop` for high-risk diffs.
- Never push to `main` or `master`. Use a branch and PR.
- Never edit GitHub rulesets or branch protection.
- Never run `gh auth token` or `--show-token`.
- Use T3 `schedule_task` for long waits, never native `schedule`. Watch PRs via `watch_pull_request`.
- Never settle or archive your active thread. Settle only workers you launched after merge and clean `t3_thread_read`.
- Never loop `t3_thread_wait` on `timedOut: true` without `next`. End or use `schedule_task`.
- On `restart-continuation` or killed/timed-out tests, check branch/PR first. Stop if merged. After two suite failures/timeouts, narrow or cap workers.
- Verify each PR head with `proof-pack.py verify` before stopping or merging.
- Log local review in `## Review ledger` with a Reason per finding.
- Use `worker_cheap`/`swarm_worker` for 2+ disjoint tracks. Reserve frontier models for coordination, synthesis, verification and review.
- Keep cohesive work in one PR. Overlap proof, review, CI and independent waves.
- For new repos or packages, add brief `## Code Review Rules` to the narrowest `AGENTS.md`. Cover invariants and safe exceptions. Leave style to CI.
