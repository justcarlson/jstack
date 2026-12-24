# jstack rule enforcement

Maps each bullet in `rules/AGENTS.md` to the code that enforces it.
`scripts/validate_skills.py` fails when a bullet has no row, a row matches no
bullet, or an enforcer path does not exist.
It lives outside `rules/` so plugin clients do not load it as an always-on rule.

Claude Code and Antigravity load the jstack hooks. Codex and OpenCode get only
the skill links, so a hook rule stays in prose too: `hook + prose`.

| Rule | Enforcer | Note |
| --- | --- | --- |
| Build the full target directly | judgment | All models skip invented stages and safeguards. Live multi-user production and explicit safety gates can require them. |
| Follow `file-pr` authority | `scripts/validate_skills.py` | Checks links to authority, worker briefs and review readiness. Interpreting the user grant and repo limits requires judgment. |
| In repos you own, merge | `skills/pr/scripts/check-pr-body.py`, `skills/prove/scripts/proof-pack.py`, `skills/babysit-pr/scripts/pr-wait` | Scripts check the body, proof, CI and active reviews. Require cross-family `sol-loop` on high-risk diffs. |
| Never push to `main` or `master` | `hooks/pre-tool-guard.py` | hook + prose. Checks Git destinations, including matching and wildcard pushes. A pass grants no authority. |
| Never edit GitHub rulesets | `hooks/pre-tool-guard.py` | hook + prose |
| Never run `gh auth token` | `hooks/pre-tool-guard.py` | hook + prose |
| Use T3 `schedule_task` | `hooks/pre-tool-guard.py` | hook + prose. The hook blocks native `schedule`. |
| Never settle or archive your active thread | `hooks/pre-tool-guard.py` | hook + prose |
| Never loop `t3_thread_wait` | judgment | Hooks cannot see a `timedOut` result. |
| On `restart-continuation` | judgment | Requires live PR and test state. |
| Verify each PR head | `hooks/stop-proof-guard.py` | hook + prose. The hook checks the verified head and tracked tree when a packet exists. |
| Log local review | `skills/pr/scripts/check-pr-body.py`, `skills/prove/scripts/review-context/review-brief.ts` | Requires explicit decisions, concrete evidence, and a Reason on every row. |
| Route multi-repo | judgment | Epic trajectory evals check one Orchestrator and outcome-only wakes. |
| Use `worker_cheap`/`swarm_worker` | judgment | Route disjoint work to workers. |
| Keep cohesive work in one PR | judgment | Group related work and overlap independent steps. |
| For new repos or packages | judgment | Scope review rules to the repo or package. |

## Base-branch policy evaluation

A CI or policy check that grades a PR against rules, budgets, or protocol specs reads those definitions from the base branch (`git show origin/main:<path>`), not the PR head. A PR then cannot weaken its own gate. `skills/model-protocol/scripts/spec-lock.py` and `skills/model-protocol/templates/spec-gate.yml` apply this pattern to `.tla`/`.cfg`/`.qnt` specs and `spec-lock.json` manifests.
