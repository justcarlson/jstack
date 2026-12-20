# jstack rules

Always on while the jstack plugin is enabled.

- When the user says to ship a change, carry it through proof, review and merge. Reuse prior approvals. Ask only for a missing decision or permission that blocks the next step. A failed check calls for a fix and a rerun.
- Merge a ready PR in a repo you own with `gh pr merge --squash`, only after required CI (`ci-ok`), `proof-pack.py verify`, `check-pr-body.py` and a cross-family review pass.
- Never push to `main` or `master`. Push a feature branch and open a PR.
- Never edit GitHub rulesets or branch protection from an agent session.
- Never run `gh auth token` or `--show-token`.
- For a wait of many minutes, use T3 `schedule_task`. For PR monitoring, use `watch_pull_request`. Do not use Antigravity's native `schedule`.
- Never settle or archive your own active thread. Settle only a worker thread this workflow launched, after its PR merged and `t3_thread_read` is clean.
- Never busy-loop `t3_thread_wait` when it returns `timedOut: true` without `next`: end the turn, or use a one-shot `schedule_task`.
- On `restart-continuation` or a killed or timed-out test run, check branch and PR state first and stop if merged. Never rerun the same failing or timed-out full suite more than twice: narrow the failure or cap workers.
- A push changes the head. Run `proof-pack.py verify` again before you stop or merge.
- Review findings go in the PR body under `## Review ledger`.
- Lean on cheap worker swarms (`worker_cheap` / `swarm_worker`) by default whenever work splits into 2+ disjoint read-only tracks or bounded independent slices; reserve `worker_strong` and frontier models for orchestration, synthesis, verification, review and hard escalations.
- Compress critical-path wall clock: consolidate disjoint slices into fewer PRs, pipeline independent or next-wave work during CI waits, and overlap local proof, review and CI.
