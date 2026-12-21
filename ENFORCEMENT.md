# jstack rule enforcement

Maps each bullet in `rules/AGENTS.md` to the code that enforces it.
`scripts/validate_skills.py` fails when a bullet has no row, a row matches no
bullet, or an enforcer path does not exist.
It lives outside `rules/` so plugin clients do not load it as an always-on rule.

Claude Code and Antigravity load the jstack hooks. Codex and OpenCode get only
the skill links, so a hook rule stays in prose too: `hook + prose`.

| Rule | Enforcer | Note |
| --- | --- | --- |
| When the user says to ship a change | judgment | Workflow intent; no mechanical check. |
| Merge a ready PR in a repo you own | `skills/pr/scripts/check-pr-body.py`, `skills/prove/scripts/proof-pack.py`, `skills/babysit-pr/scripts/pr-wait` | Risk-tiered merge gate; scripts check the PR body, proof packet, and active Codex/bot reviews. |
| Never push to `main` or `master` | `hooks/pre-tool-guard.py` | hook + prose |
| Never edit GitHub rulesets | `hooks/pre-tool-guard.py` | hook + prose |
| Never run `gh auth token` | `hooks/pre-tool-guard.py` | hook + prose |
| For a wait of many minutes | `hooks/pre-tool-guard.py` | hook + prose; the hook blocks Antigravity's native `schedule`. |
| Never settle or archive your own active thread | `hooks/pre-tool-guard.py` | hook + prose |
| Never busy-loop `t3_thread_wait` | judgment | Hooks cannot see a `timedOut` result; skills steer to `notifyOnCompletion` and async delegates. |
| On `restart-continuation` or a killed | judgment | Needs live PR and test state; no mechanical check. |
| A push changes the head | `hooks/stop-proof-guard.py` | hook + prose |
| Review findings go in `## Review ledger` | `skills/pr/scripts/check-pr-body.py`, `skills/prove/scripts/review-context/review-brief.ts` | Requires explicit decisions, concrete evidence, and a Reason on every row. |
| Lean on cheap worker swarms | judgment | Model-routing default; no mechanical check. |
| Compress critical-path wall clock | judgment | Workflow sequencing; no mechanical check. |
| When setting up a new repo or package | judgment | Repo/package setup convention for Codex review rules; no mechanical check. |

## Base-branch policy evaluation

A CI or policy check that grades a PR against rules, budgets, or protocol specs reads those definitions from the base branch (`git show origin/main:<path>`), not the PR head. A PR then cannot weaken its own gate. `skills/model-protocol/scripts/spec-lock.py` and `skills/model-protocol/templates/spec-gate.yml` apply this pattern to `.tla`/`.cfg`/`.qnt` specs and `spec-lock.json` manifests.
