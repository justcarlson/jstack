---
name: hill-climb
description: Chartered, multi-rung optimization against a locked metric. Triggers on 'hill climb', '/hill-climb' or Stage 6 of epic full auto. One async Climb Orchestrator, sealed holdout, anti-Goodhart gates.
---

# Hill-climb

Improve a measurable target rung by rung; lock the goal and keep only verified, ungamed gains.

Use for multi-rung work; short one-metric loops use `epic`'s `references/full-auto.md`.

## Three layers

- **Layer 0, Main.** Pick the mode and charter. Pin unattended runs. Target `swarm_orchestrator` (fallback `lead`) for one async Climb Orchestrator. Wake only on `charter_ready` (skip in full-auto), `goodhart_alert`, `budget_cap`, `done`, or `blocked`; no rungs, evals or search.
- **Layer 1, Climb Orchestrator.** Lock the charter. Run [climb.py](scripts/climb.py) for preflight, Gate 0, SPRT, archive, digest and holdout. Fan out `swarm_worker` (fallback `worker_cheap`) across the four Pareto-Island lanes up to `max_concurrent` from `## Roles`. Update one living plan and reports in place with the configured publisher's rich HTML/UI layout (never raw Markdown dumps; delegate rich HTML layout to `design` when another model drives). Escalate plateaus and graduate the winner via `full-send`.
- **Layer 2, workers and critics.** Give each rung a fresh isolated worktree, a Frontier Digest under 2,500 tokens and no holdout access. Reserve `worker_strong`/`review` for Gate 3 critics, Stall L2/L3, Simplification and escalations; run pre-execution critics on `medium`/`expensive` rungs.

## Charter

Write `climb.toml` and run `climb.py init` to lock SHA-256 hashes in `.climb/charter.lock` before Rung 0. Never edit charter, evaluator or holdout after. Schema: [charter](references/charter.md).

## Search modes

- **Mode A, Ratchet 1+1.** One parent, one child, strict keep or discard.
- **Mode B, Pareto-Island worktree archive (default).** Four lanes: Structural/Algorithmic, Systems/Execution, Simplification/Pruning and Reflective Crossover.
- **Mode C, Two-Timescale.** Slow harness, fast task.

Details: [search topologies](references/search-topologies.md).

## Eval cascade

1. **Gate 0, integrity (~1 s).** `climb.py gate0`. Exit 3 on tamper, exit 1 on scope escape.
2. **Gate 1, fast smoke.** Cheap check that the change runs.
3. **Gate 2, full dev.** `climb.py eval-sprt`: paired SPRT or bootstrap, plus the Simplicity Criterion. See [eval statistics](references/eval-statistics.md).
4. **Gate 3, sealed holdout.** `climb.py holdout`, the Goodhart gap check, the cross-family critic and `proof-pack.py verify`. See [anti-goodhart](references/anti-goodhart.md).

Run `climb.py record --outcome kept|reverted|infra_error` per rung and `climb.py holdout --run --dev-delta <d>` on cadence. On `budget_exceeded`, checkpoint and wake Main (`budget_cap`).

## Prevent, persist, redirect

- **Prevent.** Run `preflight` first. An `infra_error` never taints the graveyard and never counts as a stall. Gate `medium` and `expensive` rungs with the pre-execution critic.
- **Persist.** `.climb/ledger.jsonl`, the Frontier Digest (`climb.py digest`) and the Dead-End Graveyard. No chat-only state.
- **Redirect.** Follow the Stall L1/L2/L3 escalation ladder and periodic Simplification Rungs (using [distill](../distill/SKILL.md)) in [search topologies](references/search-topologies.md). Never wake Main for a stall; `select-parents` reports the level.

## Thread groups (lazy)

Touch none for `delegate_task`-only rungs. For a single-repo climb from a hub thread, launch the Climb Orchestrator in the target repo. Before any cross-repo `t3_thread_launch` or `create_threads`, resolve and persist one `Group: { id, name }` (≤80 chars) and follow [t3-launch-worktrees](../t3-launch-worktrees/SKILL.md) for subagent grouping, error skip, and no ungroup. Never archive or settle Main.

## Optional: crash-safe outer runner

For a multi-day climb, wrap the loop in a T3 Durable Workflow (`T3.workflow` in `~/.t3/workflows/*.ts`). Run each rung worker as `T3.agent("<step>", { brief, quiet, returns })` and use `T3.ask(...)` only for `goodhart_alert`, `budget_cap` or a `full-send` gate. Start it with `t3 workflow start <name> --key <key>`. The charter, ledger and holdout rules do not change.

## Graduate

Hold the winner to the `full-send` gates. Run [prove](../prove/SKILL.md) on the head. Review with [sol-loop](../sol-loop/SKILL.md) or [council](../council/SKILL.md). For risky or untrusted work, delegate to a linked low-trust VM environment (`t3_environment_links`). Hand the final PR to [full-send](../full-send/SKILL.md).

## Roles

<!-- jstack:slot:swarm-roles -->
Stock defaults, no local swarm roles. Run `jstack-setup` to define model aliases and bind `swarm_orchestrator` and `swarm_worker`, or use the models named in your harness rules.
<!-- /jstack:slot:swarm-roles -->

## Traps

- Never loosen the charter to declare victory.
- Never let a worker read the holdout or edit a pinned file.
- Never keep a rung for a gain inside the noise. Use the Simplicity Criterion.
- Follow `full-send`'s four user gates and `prove`'s refusal/stop rules; never bypass branch protection.
