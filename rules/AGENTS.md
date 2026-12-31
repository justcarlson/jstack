# jstack rules

- Build the full target directly; no pilots/pauses. Shims, staged cutovers and rollback only for live multi-user prod/explicit gates.
- Follow `ship` authority. Finish without re-asking.
- In owned repos merge authorized PRs via `gh pr merge --squash` after `ci-ok`, verified proof, `jstack ship pr-body`, clean Codex Review (max 1 `@codex review`), high-risk cross-family approval.
- Use T3 `schedule_task` for long waits (never `schedule`), `watch_pull_request` for PRs.
- Never settle or archive your active thread; settle only your launches after merge and clean `t3_thread_read`.
- Never loop `t3_thread_wait` on `timedOut: true` without `next`; end or reschedule.
- On `restart-continuation` or test kill/timeout, check branch/PR first; stop if merged. Cap workers after 2 suite failures/timeouts.
- Verify each PR head before stop/merge via `project-goals` and `jstack gate proof verify`.
- Log local review in `## Review ledger` (Reason per finding).
- Proactively swarm non-trivial research, audits, multi-track builds and multi-repo work via `orchestrate`.
- Lane A read-only scour <=40 scouts, Lane B <=12 worktree writers (metered DeepSeek primary), `jstack wave` leases/gate, separate cross-family merge.
- Keep cohesive work in one PR; overlap proof, review, CI and waves.
- For new repos or packages put `## Code Review Rules` in narrowest `AGENTS.md` (invariants/safe exceptions).
