# Where jstack enforces each rule

Claude Code and Codex 0.180 use trusted `hooks/hooks.json` (PreToolUse,
PostCompact, Stop). Antigravity uses `hooks.json` (no PostCompact).
OpenCode 2.6.7 uses the V2 `plugins/opencode/jstack-guard.ts` adapter for
execute.before, permission.evaluate and compaction, with optional tool.use
denials. It has no equivalent Stop handler. Enable the adapter or plugin
explicitly where installation only links skills. The two hook launchers
load `bin/jstack-guard.mjs` in process.

Keep prose for unverified clients and paths. Offline contracts cannot prove
client loading or live decisions. Hooks reduce mistakes. Only the authorized
owner can publish. Enforce lineage and grants at dispatch, metering at the
final proxy, and required checks and protection at the forge.

| Rule | Enforcer | Note |
| --- | --- | --- |
| Build the full target directly | judgment | Assess production and explicit gates. |
| Follow `ship` authority | `scripts/validate-skills.mjs` | Checks authority and readiness links. Owner interprets grants. |
| In owned repos merge | `bin/jstack.mjs` | ship status, pr-body, review, wait and proof contribute evidence. Owner confirms authority and current head. |
| Never push to `main` or `master` | `hooks/pre-tool-guard.mjs` | Inspect push destinations, including wildcard and matching refs. |
| Never edit GitHub rulesets | `hooks/pre-tool-guard.mjs` | Reject protection changes. |
| Never run `gh auth token` | `hooks/pre-tool-guard.mjs` | Deny token disclosure. |
| Use T3 `schedule_task` | `hooks/pre-tool-guard.mjs` | Block native schedule. Owner selects the wait. |
| Never settle or archive your active thread | `hooks/pre-tool-guard.mjs` | Deny self and child settlement. Owner verifies launch and live state. |
| Never loop `t3_thread_wait` | judgment | Requires the preceding tool result. |
| On `restart-continuation` | judgment | Inspect live state and test history. |
| Verify each PR head | `hooks/stop-proof-guard.mjs`, `bin/jstack.mjs` | Check full head and tracked tree. Missing proof blocks ahead branches. Partial and blocked are incomplete. |
| Log local review | `bin/jstack.mjs` | ship review and pr-body check evidence, decisions and reasons. |
| Route multi-repo | judgment | One orchestrator. Offline scenarios check trajectories. |
| Lane A read-only scour | `bin/jstack.mjs`, `hooks/pre-tool-guard.mjs` | wave profiles, leases, gates and selection. Owner partitions scouts and separates the judge. |
| Keep cohesive work in one PR | judgment | Group related edits and overlap independent work. |
| For new repos or packages | judgment | Put review policy at its narrowest scope. |

## Skill enforcers

| Skill invariant | Enforcer | Coverage | Note |
| --- | --- | --- | --- |
| Never merge with `--admin` | `hooks/pre-tool-guard.mjs` | hook + prose | Reject bypasses and child merges. |
| Never ungroup or move a thread out of its group | `hooks/pre-tool-guard.mjs` | hook + prose | Deny remove, move and ungroup. |
| Delegated children never call `watch_pull_request` | `hooks/pre-tool-guard.mjs` | hook + prose | Use ship wait. |
| Worktree `t3_thread_launch` supplies `baseRef` | `hooks/pre-tool-guard.mjs` | hook + prose | Reject missing or blank refs. Verify the target independently. |
| Codex non-OpenAI delegation and shell model bypasses | `bin/jstack-guard.mjs` | hook + prose | Inspect direct, nested and shell targets. Require final-hop controls. |
| Worker file-scope isolation (`JSTACK_ALLOWED_GLOBS`) | `hooks/pre-tool-guard.mjs` | hook + prose | Check supported write tools. |
| Wave admission, lease binding, and deterministic gate | `bin/jstack.mjs`, `bin/jstack-guard.mjs` | hook + prose | Profiles, quota windows, solo globs, locked reservations, live nonces and manifest gates. No council exception. |
| Worker tool and compaction limits | `bin/jstack-guard.mjs`, `bin/jstack.mjs` | hook + prose | Count observed child events and check reported totals with wave worker. |
| Single canonical owner and reference byte ratchet | `scripts/validate-skills.mjs`, `size-budget.json` | validator | Check names, links, slots, policy, cards, per-skill and total bytes. |
| Liveness `checked` requires completed nonempty search | `bin/jstack.mjs` | script | gate spec requires queue exhaustion and positive distinct states. |
| Distill cuts must not grow `slop_signals` | `bin/jstack.mjs` | script | gate distill compare --fail-on-shell-game. |
| Keep `.climb/` and `holdout.pin_files` untracked | `bin/jstack.mjs` | script | wave climb preflight rejects tracked state or holdout. |
| No secrets in `~/.config/hindsight/sources.json` | `bin/jstack.mjs` | script | eval discover rejects secret-like config. |
| No secrets or dangling aliases in `rig.json` | `bin/jstack.mjs` | script | rig write and check validate references and sensitive values. |
| Metered workers require snapshot endpoint and private auth | `bin/jstack.mjs` | script | rig check --strict checks owner-only auth. Admission checks snapshot freshness under lock. |
| Disjoint wave scopes and brief token cap | `bin/jstack.mjs` | script | wave checkpoint add-task checks overlaps and brief size. check-ready requires proof, pass and verdict. |
| Proof packet, guard replay, mutation, and test-bar checks | `bin/jstack.mjs`, `scripts/test-budget.mjs` | script | gate proof verifies inputs, replay, execution and mutation evidence. Test ceilings ban disabled and empty tests. |
| PR body shape and `## Review ledger` schema | `bin/jstack.mjs` | script | ship pr-body checks headings, reasons and minor/nit declines. |
| Review bot and CI readiness without duplicate watchers | `bin/jstack.mjs` | script | ship wait serializes per PR and checks current reviews. |
| Every suppression has an unexpired owner and reason | `bin/jstack.mjs`, `bin/jstack-guard.mjs` | script | gate debt and optional staged Git hook. |

## Base-branch protocol checks

CI extracts the legacy spec checker when present on the base, otherwise
that base's `bin/jstack.mjs` and runs gate spec. Both check the base manifest
and all six models with strict liveness. See
[the reusable gate](skills/principles/templates/spec-gate.yml).
