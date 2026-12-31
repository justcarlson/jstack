# Search topologies

Pick one mode in the charter (`search.mode`). Mode B is the default.

## Mode A: Ratchet 1+1

One parent, one child. Keep the child only if it passes the cascade and the Simplicity Criterion ([eval statistics](eval-statistics.md)). Else discard. Use for cheap, single-metric, fast evals.

## Mode B: Pareto-Island worktree archive

Each candidate lives on a git ref: `refs/climb/<run>/<cand-id>`. Kept candidates form the archive. The frontier is the set of candidates no other candidate beats on every objective.

### Four lanes

As `swarm_orchestrator` (fallback `lead`), run `jstack wave admit --profile hill-climb-rung` (`<=12` writers, metered DeepSeek primary, flat-rate backup) across the four lanes. Gate candidates with `jstack wave select` before holdout; run the Dedicated Merge Model only when 2–4 passing crossover candidates compete. Reserve `worker_strong` / `review` for Gate 3 critics, Stall L2/L3 diagnostics, Simplification rungs, and escalations.

1. **Structural/Algorithmic.** Change the algorithm or data layout.
2. **Systems/Execution.** Change caching, I/O, concurrency or batching.
3. **Simplification/Pruning.** Delete code. Keep the metric.
4. **Reflective Crossover.** Combine two frontier parents. Read both diffs and their ledger reasons first.

### Parent selection

Run `jstack wave climb select-parents` to rank frontier parents (UCB with `--exploration`, default `0.5`) and assign orthogonal lanes (forces a `simplification` slot on cadence).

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

Build each worker's digest with `jstack wave climb digest` (capped under 2,500 tokens). Workers get only this digest and nothing else from past rungs.

## Plateau Escape Ladder

A stall is a run of non-improving rungs. `infra_error` never counts.

- **L1 (3 rungs).** Rotate lanes. Seed the next parent from an under-explored stepping stone, not the top scorer.
- **L2 (6 rungs).** Diagnose before prescribing via read-only Lane A `hill-climb-scout` + `refutation` ([swarm](waves.md)). Profile evaluator/traces with no edits, then write hypotheses from that report.
- **L3 (10 rungs).** Attack the Premise. List hidden premises behind the last 10 rungs and test them via Lane A `refutation` (`council` only on explicit request). Pivot the paradigm, or graduate on clean convergence and stop.

None of these wake Main.

## Periodic Simplification Pass

Every 6 kept rungs, run a Simplification rung on `worker_strong` against the best parent following [distill](../../evolve/SKILL.md). Question abstractions, cut branches and LOC without moving them into tiny helper files, and verify with `jstack gate distill compare --fail-on-shell-game`. Keep it under the Simplicity Criterion.
