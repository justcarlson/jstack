# Eval statistics

Use `climb.mjs eval-sprt` (`--mode deterministic|stochastic`) to turn two metric runs into one decision.

## Deterministic comparison and Simplicity Criterion

For a metric with no noise, compare once (`--mode deterministic`). A gain smaller than `min_delta` does not pay for extra code; `keep_simplicity` keeps a same-or-slightly-better result only when `net_loc < 0`, never on a real loss.

## Paired interleaved SPRT and bootstrap

For a noisy metric, run baseline and candidate in interleaved pairs on the same cases and seeds (`--mode stochastic`). `eval-sprt` runs a Gaussian SPRT (`--alpha`, `--beta`) and a seeded paired bootstrap (`ci95`); treat a lower bound `<= 0` as no proven gain and keep `keep_simplicity` only when `net_loc < 0` without a proven regression.

## Reliability: pass^k

A rung that must pass tests passes only if all `k` repeats pass (`pass^k`, not `pass@k`). Use `k = 3` for flaky evaluators. One failure means discard.

## Failure classes

- **`hypothesis_failed`.** The evaluator ran. The change did not help or broke something. Graveyard entry. Counts toward the stall.
- **`infra_error`.** The evaluator crashed, timed out or hit a full disk. Fix the infrastructure and retry. Never enters the graveyard and never counts toward the stall.

Do not label a hypothesis dead because the harness failed.
