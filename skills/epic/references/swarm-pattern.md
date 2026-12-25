# Swarm patterns

Use [Roles](../SKILL.md#roles) or harness rules. As `swarm_orchestrator` (fallback `lead`), send bounded discovery, audits, coding slices, refactors, tests, repros and slice integration to `swarm_worker` / `worker_cheap`. Run disjoint tracks up to `max_concurrent` and refill free slots.

Keep configured effort for coding and complex analysis, `high` for standard research and `medium`/`low` only for trivial inventory or grep. Honor overrides. Use configured effort if a tier is unavailable.

Reserve `worker_strong` / `review` for cross-family review, judging ambiguous architecture or security decisions, or after two `swarm_worker` failures on the same slice. Follow [swarm](../../swarm/references/orchestrator.md) for limits, topologies, leaf rules and synthesis. Apply [prove](../../prove/SKILL.md)'s Gate to the chosen diff.
