---
name: perf-analysis
description: Find the bottleneck with live profiling. Measure latency and performance regressions with paired benchmarks that check equivalent work.
---

# Measure the same work

Profile the [target](../project-goals/SKILL.md) under representative load.
Use traces, CPU samples, allocations and I/O waits to locate the limiting
step. [Test one cause](../empirical-research/SKILL.md) at a time. Fix input,
concurrency, cache conditions, machine, budgets and the minimum useful gain
before sampling. Keep cold and warm results separate.

## Paired runs

Make each harness verify a positive completed count and equivalent output
against the same fixture before emitting JSON. Exit nonzero on missing,
empty, skipped or mismatched work. Emit latency as `value` in ms and every capped metric.

```sh
jstack gate bench --baseline-command '["./before"]' --candidate-command '["./after"]' \
  --direction min --warmup 1 --rounds 10 --min-worthwhile-gain 0.05 --max-acceptable-loss 0.01 \
  --max-p95-ms 100 --max-peak-rss 64000000
```

Discard warmups. Interleave ABBA or BAAB blocks to limit drift. Inspect raw
pairs, variance and tail costs. Reject an inconclusive result, a breached
cap or a zero-work run. Reprofile on the original workload to confirm the
bottleneck moved and verify correctness on the same head.
