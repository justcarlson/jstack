# Eval statistics

Use `climb.py eval-sprt` to turn two metric runs into one decision.

## Deterministic comparison and Simplicity Criterion

For a metric with no noise, compare once. `delta` is positive when the candidate is better (flip the sign for `min`).

- `delta >= min_delta`: **KEEP**.
- `delta >= -eps` and `net_loc < 0`: **KEEP** (`keep_simplicity`). Same or slightly better result (below `min_delta`), less code. A real loss (`delta < -eps`) is never kept.
- Tiny or zero gain with added lines: **DISCARD**.
- Anything else: **DISCARD**.

A gain smaller than `min_delta` does not pay for extra code.

## Paired interleaved SPRT

For a noisy metric, run baseline and candidate in pairs, interleaved, on the same cases and seeds. Feed the paired differences to a sequential test. It stops early when the evidence is clear.

Thresholds come from the error rates `alpha` (false accept) and `beta` (false reject):

```
upper = log((1 - beta) / alpha)     # LLR >= upper: accept
lower = log(beta / (1 - alpha))     # LLR <= lower: reject
```

Between them, the decision is `continue`: run more pairs. The test uses a Gaussian log-likelihood ratio of the mean difference being `min_delta` against 0, with a robust variance floor so a few identical pairs cannot fake certainty.

## Paired bootstrap

`eval-sprt` also reports a deterministic paired bootstrap: 2,000 resamples of the paired differences with a fixed `--seed`. It gives a 95% interval `ci95 = [lower, upper]`. Treat a lower bound at or below 0 as no proven gain.

Stochastic Simplicity Criterion: a rejected rung with `net_loc < 0` becomes `keep_simplicity` only if `ci95[0] >= -min_delta` and `ci95[1] >= 0`. A CI wholly below 0 is a proven regression and stays rejected.

## Reliability: pass^k

A rung that must pass tests passes only if all `k` repeats pass (`pass^k`, not `pass@k`). Use `k = 3` for flaky evaluators. One failure means discard.

## Failure classes

- **`hypothesis_failed`.** The evaluator ran. The change did not help or broke something. Graveyard entry. Counts toward the stall.
- **`infra_error`.** The evaluator crashed, timed out or hit a full disk. Fix the infrastructure and retry. Never enters the graveyard and never counts toward the stall.

Do not label a hypothesis dead because the harness failed.
