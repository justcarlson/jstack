# Where jstack enforces each rule

`PreToolUse` (`hooks/pre-tool-guard.mjs` / `plugins/opencode/jstack-guard.ts`)
is verified pre- and post-compaction on Claude Code, OpenCode V2, Codex, and
Antigravity for the four core guard invariants (main/master pushes,
`--no-verify` / `git commit -n`, `gh auth token` / `--show-token`, and GitHub
ruleset/branch-protection edits). `Stop` (`hooks/stop-proof-guard.mjs`) is
verified on Claude Code, Codex, and Antigravity (OpenCode has no Stop handler).
`PostCompact` is verified on Claude Code, Codex, and OpenCode
(`session.compaction`); Antigravity has no `PostCompact` event.

Claude Code loads PreToolUse, PostCompact and Stop from `hooks/hooks.json`.
Antigravity uses `hooks.json` (no PostCompact).
OpenCode 2.6.7 uses the V2 `plugins/opencode/jstack-guard.ts` adapter for
execute.before, permission.evaluate and compaction, with optional tool.use
denials. Enable the adapter or plugin explicitly where installation only links
skills. The two hook launchers load `bin/jstack-guard.mjs` in process.

Keep prose for rules without full 4-client pre/post coverage. Offline
contracts cannot prove client loading or live decisions. Hooks reduce mistakes.
Only the authorized owner can publish. Enforce lineage and grants at dispatch,
metering at the final proxy, and required checks and protection at the forge.

## Codex 0.180.0

Codex enables native `hooks` by default and has removed `plugin_hooks`.
Run `./install.sh --client codex` from a checkout you trust and keep it
available. The installer registers three commands in `$CODEX_HOME/hooks.json`
(default `~/.codex/hooks.json`). They call `bin/jstack-guard.mjs` directly.

- PreToolUse runs `pre-tool` with the Rust regex `.*` and a 10-second timeout.
- PostCompact runs `post-compact` without a matcher and times out after 10 seconds.
- Stop runs `stop` without a matcher and times out after 15 seconds.

Codex silently skips untrusted hooks. The installer uses the Codex app-server
to list hooks, write each matching jstack definition's `currentHash` to
`[hooks.state."<key>"].trusted_hash` in `config.toml` and verify trust.
The hash covers the definition only. Changes to the script at the same path
do not invalidate it. Keep the checkout under trusted control.

Use `./install.sh --client codex --hooks-only --check` to check definitions
and live trust. Use `--reconcile` to repair drift or `--uninstall` to remove
the managed hooks and their matching trust entries. With `--hooks-only`,
jstack skips skill installation, reconciliation and removal. The Codex
app-server may initialize its own `skills/.system` directory on startup.
Use the same flag with `--json-api check|apply|reconcile`. Selecting
skills with `--only` skips hook management. Codex trust keys depend on array
indices, so jstack updates its groups in place, appends new groups and leaves
an empty group on removal when a user group follows it.

Set `--codex-bin PATH` or `JSTACK_CODEX_BIN` to select the executable.
Otherwise jstack searches PATH and then `~/.local/bin/codex`. Without Codex
it manages definitions only and reports that trust is unverified. Run
`--reconcile` with Codex available before relying on enforcement.

PreToolUse treats `apply_patch` content as data. With `JSTACK_ALLOWED_GLOBS`
set it checks every add, update, delete and move path, including symlink
targets, and denies unreadable patch headers. PostCompact stays silent on
success and returns `continue: false` with a `stopReason` on denial.

## Enforcers

| Rule | Enforcer | Note |
| --- | --- | --- |
| Build the full target directly | judgment | Assess production and explicit gates. |
| Follow `ship` authority | `scripts/validate-skills.mjs` | Checks authority and readiness links. Owner interprets grants. |
| In owned repos merge | `bin/jstack.mjs` | ship status, pr-body, review, wait and proof contribute evidence. Owner confirms authority and current head. |
| Use T3 `schedule_task` | `hooks/pre-tool-guard.mjs` | Block native schedule. Owner selects the wait. |
| Never settle or archive your active thread | `hooks/pre-tool-guard.mjs` | Deny self and child settlement. Owner verifies launch and live state. |
| Never loop `t3_thread_wait` | judgment | Requires the preceding tool result. |
| On `restart-continuation` | judgment | Inspect live state and test history. |
| Verify each PR head | `hooks/stop-proof-guard.mjs`, `bin/jstack.mjs` | Check full head and tracked tree. Missing proof blocks ahead branches. Partial and blocked are incomplete. |
| Log local review | `bin/jstack.mjs` | ship review and pr-body check evidence, decisions and reasons. |
| Proactively swarm | judgment | One orchestrator. Offline scenarios check trajectories. |
| Lane A read-only scour | `bin/jstack.mjs`, `hooks/pre-tool-guard.mjs` | wave profiles, leases, gates and selection. Owner partitions scouts and separates the judge. |
| Keep cohesive work in one PR | judgment | Group related edits and overlap independent work. |
| For new repos or packages | judgment | Put review policy at its narrowest scope. |

## Skill enforcers

| Skill invariant | Enforcer | Coverage | Note |
| --- | --- | --- | --- |
| Never push to `main` or `master` | `hooks/pre-tool-guard.mjs` | hook | Inspect push destinations, including wildcard and matching refs. Verified pre- and post-compaction on all 4 clients. |
| Never edit GitHub rulesets or branch protection | `hooks/pre-tool-guard.mjs` | hook | Reject protection changes. Verified pre- and post-compaction on all 4 clients. |
| Never run `gh auth token` or `--show-token` | `hooks/pre-tool-guard.mjs` | hook | Deny token disclosure. Verified pre- and post-compaction on all 4 clients. |
| Never commit or push with `--no-verify` / `git commit -n` | `hooks/pre-tool-guard.mjs` | hook | Require Git verification hooks on commit and push. Verified pre- and post-compaction on all 4 clients. |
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
