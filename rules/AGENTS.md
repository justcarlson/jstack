# jstack rules

Always on while the jstack plugin is enabled.

- Merge a PR only with `tools.jstack.merge_guarded`, after `tools.jstack.submit_proof`. A Tier 2 PR returns `requires_human_merge`: a human merges it natively in GitHub. Never run `gh auth token`, `gh pr merge`, `gh pr merge`, the GitHub merge API or T3 `pull_request_merge`.
- Never push to `main` or `master`. Push a feature branch and open a PR.
- Never edit rulesets or branch protection.
- For a wait of many minutes, use T3 `schedule_task`. For PR monitoring, use `watch_pull_request`. Do not use Antigravity's native `schedule`.
- A push changes the head. Run `proof-pack.py verify` again before you stop or merge.
- Review findings go in the PR body under `## Review ledger`.
