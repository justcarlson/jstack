---
name: hill-climb
description: Chartered, multi-rung optimization against a locked metric. Triggers on 'hill climb', '/hill-climb' or Stage 6 of epic full auto. One async Climb Orchestrator, sealed holdout, anti-Goodhart gates.
---

# Hill-climb

Improve a measurable target rung by rung. Lock the goal first. Keep a change only when evidence says it is better and not gamed.

Use it for chartered, multi-rung work. For a short, one-metric loop, use the inline rules in `epic`'s `references/full-auto.md`.

## Three layers

- **Layer 0, Main.** Pick the mode and charter. Pin the thread when the run is unattended. Start one async Climb Orchestrator and stay quiet. Wake only on `charter_ready` (skip it in full-auto), `goodhart_alert`, `budget_cap`, `done` or `blocked`. Never run rungs, evals or code search.
- **Layer 1, Climb Orchestrator.** A pure coordinator. Lock the charter. Run [climb.py](scripts/climb.py) for preflight, Gate 0, SPRT, archive, digest and holdout. Dispatch fresh worktree workers across orthogonal lanes. Update one living plan in place. Escalate plateaus. Graduate the verified winner through `full-send` (`prove`, `sol-loop` or `council`, `file-pr`, `babysit-pr`).
- **Layer 2, stateless workers and critics.** One fresh isolated worktree per rung. Default parallel rung workers to `swarm_worker` / `worker_cheap` (up to `max_concurrent` from `## Roles`); each gets a Frontier Digest under 2,500 tokens and no access to the sealed holdout. Reserve `worker_strong` / `review` for Stall L2/L3 diagnostics, Simplification rungs, and Gate 3 cross-family critics (plus the pre-execution semantic gate in `medium` and `expensive` regimes). Take reviewer models from `## Roles` or your instructions.

## Charter

Write `climb.toml`, then run `climb.py init`. It locks SHA-256 hashes in `.climb/charter.lock` before Rung 0. Never edit the charter, the evaluator or the holdout after that. Schema: [charter](references/charter.md).

## Search modes

- **Mode A, Ratchet 1+1.** One parent, one child, strict keep or discard.
- **Mode B, Pareto-Island worktree archive (default).** Four lanes: Structural/Algorithmic, Systems/Execution, Simplification/Pruning and Reflective Crossover.
- **Mode C, Two-Timescale harness climb.** Tune the agent harness slowly and the task fast.

Details: [search topologies](references/search-topologies.md).

## Eval cascade

1. **Gate 0, integrity and anti-cheat (~1 s).** `climb.py gate0`. Exit 3 on tamper, exit 1 on scope escape.
2. **Gate 1, fast smoke.** Cheap check that the change runs.
3. **Gate 2, full dev.** `climb.py eval-sprt`: paired SPRT or bootstrap, plus the Simplicity Criterion. See [eval statistics](references/eval-statistics.md).
4. **Gate 3, sealed holdout.** `climb.py holdout`, the Goodhart gap check, the cross-family critic and `proof-pack.py verify`. See [anti-goodhart](references/anti-goodhart.md).

Run `climb.py record --outcome kept|reverted|infra_error` after every rung. Run `climb.py holdout --run --dev-delta <d>` on the holdout cadence. On `budget_exceeded`, checkpoint and wake Main with `budget_cap`.

## Prevent, persist, redirect

- **Prevent.** Run `preflight` first. An `infra_error` never taints the graveyard and never counts as a stall. Gate `medium` and `expensive` rungs with the pre-execution critic.
- **Persist.** `.climb/ledger.jsonl`, the Frontier Digest (`climb.py digest`) and the Dead-End Graveyard. Never keep critical state only in chat.
- **Redirect.** Follow the Stall L1/L2/L3 escalation ladder and periodic Simplification Rungs (using [distill](../distill/SKILL.md)) in [search topologies](references/search-topologies.md). Never wake Main for a stall; `select-parents` reports the level.

## Thread groups (lazy)

Touch none for `delegate_task`-only rungs. For a single-repo climb from a hub thread, launch the Climb Orchestrator in the target repo. Before any cross-repo `t3_thread_launch` or `create_threads`, resolve and persist one `Group: { id, name }` (≤80 chars) and follow [t3-launch-worktrees](../t3-launch-worktrees/SKILL.md) for subagent grouping, error skip, and no ungroup. Never archive or settle Main.

## Optional: crash-safe outer runner

For a multi-day climb, wrap the loop in a T3 Durable Workflow (`T3.workflow` in `~/.t3/workflows/*.ts`). Run each rung worker as `T3.agent("<step>", { brief, quiet, returns })` and use `T3.ask(...)` only for `goodhart_alert`, `budget_cap` or a `full-send` gate. Start it with `t3 workflow start <name> --key <key>`. The charter, ledger and holdout rules do not change.

## Graduate

Hold the winner to the `full-send` gates. Run [prove](../prove/SKILL.md) on the head. Review with [sol-loop](../sol-loop/SKILL.md) or [council](../council/SKILL.md). For risky or untrusted work, lease a sandbox with [oc-sandbox](../oc-sandbox/SKILL.md). Hand the final PR to [full-send](../full-send/SKILL.md).

## Roles

<!-- jstack:slot:swarm-roles -->
Stock defaults, no local swarm roles. Run `jstack-setup` to define model aliases and bind `swarm_orchestrator` and `swarm_worker`, or use the models named in your harness rules.
<!-- /jstack:slot:swarm-roles -->

## Traps

- Never loosen the charter to declare victory.
- Never let a worker read the holdout or edit a pinned file.
- Never keep a rung for a gain inside the noise. Use the Simplicity Criterion.
- Follow `full-send`'s four user gates and `prove`'s refusal/stop rules; never bypass branch protection.
