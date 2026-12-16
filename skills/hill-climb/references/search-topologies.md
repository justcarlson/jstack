# Search topologies

Pick one mode in the charter (`search.mode`). Mode B is the default.

## Mode A: Ratchet 1+1

One parent, one child. Keep the child only if it passes the cascade and the Simplicity Criterion ([eval statistics](eval-statistics.md)). Else discard. Use for cheap, single-metric, fast evals.

## Mode B: Pareto-Island worktree archive

Each candidate lives on a git ref: `refs/climb/<run>/<cand-id>`. Kept candidates form the archive. The frontier is the set of candidates no other candidate beats on every objective.

### Four lanes

Workers get one lane each, so changes stay orthogonal. Fan out parallel rung workers on `swarm_worker` / `worker_cheap` (up to `max_concurrent` from `## Roles`) by default; reserve `worker_strong` / `review` for Simplification rungs, Stall L2/L3 diagnostics, and Gate 3 cross-family critics.

1. **Structural/Algorithmic.** Change the algorithm or data layout.
2. **Systems/Execution.** Change caching, I/O, concurrency or batching.
3. **Simplification/Pruning.** Delete code. Keep the metric.
4. **Reflective Crossover.** Combine two frontier parents. Read both diffs and their ledger reasons first.

### Parent score (UCB)

```
score = pareto_rank_bonus + normalized_fitness + exploration_bonus / sqrt(1 + children_spawned)
```

- `pareto_rank_bonus`: 1.0 on the frontier, else 0.
- `normalized_fitness`: mean of each objective scaled to 0..1 across the archive (flip `min` objectives).
- `exploration_bonus`: `--exploration`, default 0.5. A parent with few children scores higher.

`climb.py select-parents` ranks parents and assigns lanes. It forces a `simplification` slot when `keeps_since_simplify` reaches the cadence.

## Mode C: Two-Timescale harness climb

Use when the thing to improve is the agent harness, not the task code. Run two loops:

- **Fast loop.** Task-level rungs, as Mode A or B.
- **Slow loop.** Edit one of four modular runtime surfaces, then re-run the fast loop to judge it:
  1. Context and state: what the agent sees and remembers.
  2. Control: planning, retries, stop rules.
  3. Action interface: tools and their schemas.
  4. Verification and recovery: checks, rollback, resume.

Change one surface per slow rung. Judge it only on the holdout.

## Frontier Digest

Each worker gets one digest, under 2,500 tokens (estimated as `ceil(chars/4)`). Build it with `climb.py digest`. It holds the charter summary, the Pareto frontier, top wins, the Dead-End Graveyard (never `infra_error` rows), unexplored axes and stall and budget status. Workers get nothing else from past rungs.

## Plateau Escape Ladder

A stall is a run of non-improving rungs. `infra_error` never counts.

- **L1 (3 rungs).** Rotate lanes. Seed the next parent from an under-explored stepping stone, not the top scorer.
- **L2 (6 rungs).** Diagnose before prescribing. A read-only `worker_strong` / `review` profiler runs the evaluator, reads traces and reports the real bottleneck. No edits. Then write the next hypotheses from that report.
- **L3 (10 rungs).** Attack the Premise. List the hidden premises behind the last 10 rungs. Convene a cross-family `council` (`worker_strong` / `review`) to challenge them. Either pivot the paradigm, or graduate on clean convergence and stop.

None of these wake Main.

## Periodic Simplification Pass

Every 6 kept rungs, run a Simplification rung on `worker_strong` against the best parent following [distill](../../distill/SKILL.md). Question abstractions, cut branches and LOC without moving them into tiny helper files, and verify with `distill-metrics.py compare --fail-on-shell-game`. Keep it under the Simplicity Criterion.
