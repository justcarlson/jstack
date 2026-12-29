# jstack rule enforcement

Maps each bullet in `rules/AGENTS.md` to the code that enforces it.
`scripts/validate-skills.mjs` fails when a bullet has no row, a row matches no
bullet, or an enforcer path does not exist.
It lives outside `rules/` so plugin clients do not load it as an always-on rule.

Claude Code and Antigravity load the jstack hooks. Codex and OpenCode do not
load jstack hooks (they get only the skill links), so a hook rule stays in
prose too (`hook + prose`), and metered routes require final-hop proxy
enforcement outside agent hooks.

| Rule | Enforcer | Note |
| --- | --- | --- |
| Build the full target directly | judgment | All models skip invented stages and safeguards. Live multi-user production and explicit safety gates can require them. |
| Follow `file-pr` authority | `scripts/validate-skills.mjs` | Checks links to authority, worker briefs and review readiness. Interpreting the user grant and repo limits requires judgment. |
| In repos you own, merge | `skills/pr/scripts/check-pr-body.mjs`, `skills/prove/scripts/proof-pack.mjs`, `skills/babysit-pr/scripts/pr-wait` | Scripts check the body, proof, CI and active reviews. Require cross-family `sol-loop` on high-risk diffs. |
| Never push to `main` or `master` | `hooks/pre-tool-guard.mjs` | hook + prose. Checks Git destinations, including matching and wildcard pushes. A pass grants no authority. |
| Never edit GitHub rulesets | `hooks/pre-tool-guard.mjs` | hook + prose |
| Never run `gh auth token` | `hooks/pre-tool-guard.mjs` | hook + prose |
| Use T3 `schedule_task` | `hooks/pre-tool-guard.mjs` | hook + prose. The hook blocks native `schedule`. |
| Never settle or archive your active thread | `hooks/pre-tool-guard.mjs` | hook + prose |
| Never loop `t3_thread_wait` | judgment | Hooks cannot see a `timedOut` result. |
| On `restart-continuation` | judgment | Requires live PR and test state. |
| Verify each PR head | `hooks/stop-proof-guard.mjs` | hook + prose. The hook checks the verified head and tracked tree when a packet exists. |
| Log local review | `skills/pr/scripts/check-pr-body.mjs`, `skills/prove/scripts/review-context/review-brief.mjs` | Requires explicit decisions, concrete evidence, and a Reason on every row. |
| Route multi-repo | judgment | Epic trajectory evals check one Orchestrator and outcome-only wakes. |
| Two-Lane swarm | `skills/swarm/scripts/wave.mjs`, `hooks/pre-tool-guard.mjs` | hook + prose. Lane A read-only scour; Lane B `<=4` worktree writers (0 metered), `wave.mjs` leases/gate/`select`, separate merge model. |
| Keep cohesive work in one PR | judgment | Group related work and overlap independent steps. |
| For new repos or packages | judgment | Scope review rules to the repo or package. |

## Skill enforcers

Maps mechanical skill invariants enforced outside `rules/AGENTS.md` to their
enforcer scripts, hooks, or validators. `scripts/validate-skills.mjs` checks
that every row names a valid coverage class and an existing enforcer path.

| Skill invariant | Enforcer | Coverage | Note |
| --- | --- | --- | --- |
| Never merge with `--admin` | `hooks/pre-tool-guard.mjs` | hook + prose | Blocks `gh pr merge --admin`; prose stays brief in `full-send` for Codex/OpenCode. |
| Never ungroup or move a thread out of its group | `hooks/pre-tool-guard.mjs` | hook + prose | Blocks `t3_thread_group` `ungroup`/`remove`/`move`; prose stays in `t3-launch-worktrees`. |
| Delegated children never call `watch_pull_request` | `hooks/pre-tool-guard.mjs` | hook + prose | Blocks `watch_pull_request` under child `T3CODE_THREAD_ID` prefixes; prose stays in `babysit-pr`. |
| Worktree `t3_thread_launch` supplies `baseRef` | `hooks/pre-tool-guard.mjs` | hook + prose | Blocks worktree launches with missing/blank `baseRef`; prose stays in `t3-launch-worktrees`. |
| Codex non-OpenAI delegation and shell `codex -m` bypasses | `hooks/pre-tool-guard.mjs` | hook | Normalizes direct and lazy `delegate_task` forms and scans shell `codex -m`/`--model`/`-c model=`. Codex/OpenCode lack jstack hooks; final-hop proxy enforcement is required for metered routes. |
| Wave admission, lease binding, and deterministic gate | `skills/swarm/scripts/wave.mjs`, `hooks/pre-tool-guard.mjs` | hook + prose | `wave.mjs` enforces profiles, pace/dollar budgets, cache window IDs, locked leases, reconciliation, trusted-manifest gating, and `select` merge routing. Hook verifies `JSTACK_WAVE_LEASE` or coordinator-scoped owner-only wave state without council exceptions on Claude Code/Antigravity; metered routes need final-hop proxy enforcement. |
| Worker file-scope isolation (`JSTACK_ALLOWED_GLOBS`) | `hooks/pre-tool-guard.mjs` | hook + prose | Blocks file-writing tools outside assigned globs when set. |
| Worker tool and compaction limits | `hooks/pre-tool-guard.mjs`, `skills/swarm/scripts/worker_guard.mjs` | hook + prose | T3 child hooks count calls and Claude compactions. Other clients check reported totals before resuming. |
| Single canonical owner and reference byte ratchet | `scripts/validate-skills.mjs`, `size-budget.json` | validator | Scans all `skills/**/*.md` for duplicated canonical policy blocks and ratchets `total_reference_bytes`. |
| Liveness `checked` requires completed nonempty search | `skills/model-protocol/scripts/spec-lock.mjs` | script | Rejects liveness `checked` claims missing `queue_empty: true` or `distinct_states >= 1`. |
| Distill cuts must not grow `slop_signals` | `skills/distill/scripts/distill-metrics.mjs` | script | `--fail-on-shell-game` fails on branch growth, shell-game splits, or `slop_signals` growth. |
| Keep `.climb/` and `holdout.pin_files` untracked | `skills/hill-climb/scripts/climb.mjs` | script | `preflight` fails if `.climb/` or any holdout pin file is tracked in Git. |
| No secrets in `~/.config/hindsight/sources.json` | `skills/hindsight/scripts/hindsight-discover` | script | `--check` and `--write-config` reject secret-like values without echoing them. |
| No secrets or dangling aliases in `rig.json` | `skills/jstack-setup/scripts/jstack-rig.mjs` | script | Rejects tokens/passwords/credential URLs and dangling alias refs on write/check. |
| Metered swarm workers require a snapshot endpoint and private auth | `skills/jstack-setup/scripts/jstack-rig.mjs`, `skills/swarm/scripts/wave.mjs` | script | Metered `roles.swarm_worker` entries, including the `worker_cheap` fallback, require `endpoints.metered_snapshot` over HTTPS or loopback HTTP. `check --strict` requires an owner-only (`0600`) bearer file from `JSTACK_METERED_AUTH_FILE` or `metered-auth.token` / `metered-auth.json` in the jstack config directory. Live admission fetches before locking and checks freshness under the lock. |
| Disjoint wave scopes and brief token cap | `skills/epic/scripts/epic-state.mjs` | script | `add-task` rejects overlapping globs and briefs >= 2500 tokens; `check-ready` gates head/proof/verdict. |
| Proof packet, guard replay, mutation, and test-bar checks | `skills/prove/scripts/proof-pack.mjs`, `scripts/test-budget.mjs` | script | Enforces verified head/tree, guard replay red->green, mutation proofs, and banned test patterns. |
| PR body shape and `## Review ledger` schema | `skills/pr/scripts/check-pr-body.mjs`, `skills/prove/scripts/review-context/review-brief.mjs` | script | Validates required sections, concrete review evidence, `Reason` on every row, and `minor`/`nit` declines. |
| Review bot and CI readiness without duplicate watchers | `skills/babysit-pr/scripts/pr-wait` | script | Enforces per-PR lock, required checks, and active gating bot completion on the current head. |

## Base-branch policy evaluation

A CI or policy check that grades a PR against rules, budgets, or protocol specs reads those definitions from the base branch (`git show origin/main:<path>`), not the PR head. A PR then cannot weaken its own gate. `skills/model-protocol/scripts/spec-lock.mjs` and `skills/model-protocol/templates/spec-gate.yml` apply this pattern to `.tla`/`.cfg`/`.qnt` specs and `spec-lock.json` manifests.
