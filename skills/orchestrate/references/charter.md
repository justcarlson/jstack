# Charter

The charter is the contract for one climb. It is `climb.toml` in the repo root. `jstack wave climb init` validates it and locks it. After that, any change to the charter or a pinned file is tamper (exit 3).

## Example

```toml
# climb.toml
schema = "jstack.climb/1"
name = "faster-parser"
goal = "Cut parse time without breaking correctness"

# Only these paths may change. Anything else is a scope escape (Gate 0, exit 1).
mutable_globs = ["src/parser/**/*.mjs", "src/parser/*.mjs"]

[evaluator]
# One command. It prints one JSON object of metric values on stdout.
command = "node bench/run.mjs --json"
# Hashed at init. Workers may not edit them (Gate 0, exit 3).
pin_files = ["bench/run.mjs", "bench/cases.json"]
# Optional: run in a linked low-trust VM (t3_environment_links).
isolation = "none"            # "none" | "remote-vm"

# Pareto vector. [direction, noise, min_delta]
#   direction: "max" or "min"
#   noise:     typical run-to-run spread (0 for deterministic metrics)
#   min_delta: smallest gain that counts as real
[objectives]
throughput = ["max", 0.02, 0.01]
p95_latency_ms = ["min", 1.5, 2.0]

[guardrails]
max_net_loc_per_rung = 80      # added minus removed lines, per rung
require_tests_pass = true      # evaluator must report tests_pass = 1

[holdout]
# A sealed oracle that workers never see.
command = "node bench/holdout.mjs --json"
pin_files = ["bench/holdout.mjs", "bench/holdout_cases.json"]
max_goodhart_gap = 0.05        # dev_delta - holdout_delta above this raises goodhart_alert
cadence_keeps = 3              # run the holdout every N kept rungs

[search]
mode = "B"                     # "A" ratchet, "B" pareto-island (default), "C" two-timescale
simplify_every = 6             # kept rungs between Simplification Rungs

# cheap: no pre-execution critic. medium and expensive: run it.
cost_regime = "medium"         # "cheap" | "medium" | "expensive"

[budget]
max_rungs = 60
max_cost_usd = 40.0
max_wall_hours = 24
```

## Lock workflow

1. Draft `climb.toml` (Main asks at most one question, only if the metric is unreadable). `evaluator.pin_files` should cover the evaluator, its cases, and its data; `holdout` is optional but strongly advised (`max_net_loc_per_rung` defaults to 200).
2. Run `jstack wave climb init --charter climb.toml`. Commit `climb.toml` and `evaluator.pin_files` only — keep `.climb/` and `holdout.pin_files` uncommitted (`jstack wave climb preflight` rejects tracked `.climb/` or holdout pins). List holdout pins relative to the repo root where `init` ran.
3. To change the goal, end the run and start a new one with a new run id. Never edit in place.

## Holdout command contract

`holdout.command` runs from the recorded repo root. It must exit 0 and print one JSON object on stdout:

```json
{"holdout_delta": 0.04}
```

`holdout_delta` is a finite number: the holdout gain of the candidate over the baseline, in the same units as `--dev-delta`. A non-zero exit, bad JSON, a missing key, `NaN` or `inf` is an `infra_error` (exit 4). It never passes Gate 3.

## Budget cap

When `jstack wave climb status` or `select-parents` reports `budget_exceeded`, the Orchestrator stops dispatching, checkpoints state (the living plan and issues), and wakes Main with `budget_cap` and a recommendation: extend the budget in a new run, graduate the best rung, or stop.
