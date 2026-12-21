# jstack rules

Always on while the jstack plugin is enabled.

- When the user says to ship a change, finish proof, review, failed-check fixes and merge without re-asking.
- Merge a ready PR in a repo you own via `gh pr merge --squash` once `ci-ok`, `proof-pack.py verify`, `check-pr-body.py`, clean Codex Review (max 1 batched `@codex review`), and high-risk `sol-loop` pass.
- Never push to `main` or `master`; use a feature branch and PR.
- Never edit GitHub rulesets or branch protection.
- Never run `gh auth token` or `--show-token`.
- For a wait of many minutes, use T3 `schedule_task` (never native `schedule`); watch PRs via `watch_pull_request`.
- Never settle or archive your own active thread; settle only launched workers after merge and clean `t3_thread_read`.
- Never busy-loop `t3_thread_wait` on `timedOut: true` without `next`: end the turn or use `schedule_task`.
- On `restart-continuation` or a killed/timed-out test, check branch/PR first (stop if merged); never rerun a failing/timed-out suite >2x—narrow or cap workers.
- A push changes the head: re-run `proof-pack.py verify` before stopping or merging.
- Review findings go in `## Review ledger` (Reason on every row) when local review runs.
- Lean on cheap worker swarms (`worker_cheap`/`swarm_worker`) for 2+ disjoint tracks; reserve frontier models for orchestration, synthesis, verification, review.
- Compress critical-path wall clock: batch disjoint slices into fewer PRs, pipeline next-wave work during CI waits, overlap proof/review/CI.
- When setting up a new repo or package, add a short `## Code Review Rules` section in the narrowest `AGENTS.md` (real invariants + safe-path exceptions; leave lint/formatting to CI) to tune GitHub Codex Review.
