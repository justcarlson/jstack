# Charter

The charter is the contract for one climb. It is `climb.toml` in the repo root. `climb.py init` validates it and locks it. After that, any change to the charter or a pinned file is tamper (exit 3).

## Example

```toml
# climb.toml
schema = "jstack.climb/1"
name = "faster-parser"
goal = "Cut parse time without breaking correctness"

# Only these paths may change. Anything else is a scope escape (Gate 0, exit 1).
mutable_globs = ["src/parser/**/*.py", "src/parser/*.py"]

[evaluator]
# One command. It prints one JSON object of metric values on stdout.
command = "python3 bench/run.py --json"
# Hashed at init. Workers may not edit them (Gate 0, exit 3).
pin_files = ["bench/run.py", "bench/cases.json"]
# Optional: run the evaluator in a leased sandbox. See the oc-sandbox skill.
isolation = "none"            # "none" | "oc-sandbox"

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
command = "python3 bench/holdout.py --json"
pin_files = ["bench/holdout.py", "bench/holdout_cases.json"]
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

## Fields

- **`mutable_globs`** (required). Glob list. A changed file outside it is a scope escape.
- **`evaluator.command`** (required). Prints metric JSON. Keys must cover every objective.
- **`evaluator.pin_files`**. Files hashed at init. The evaluator, its cases and its data belong here.
- **`objectives`** (required, at least one). Each value is `[direction, noise, min_delta]`.
- **`guardrails.max_net_loc_per_rung`**. Hard cap on net lines per rung. Default 200.
- **`holdout`**. Optional but strongly advised. Without it, Gate 3 only runs the critic.
- **`cost_regime`**. Sets how much to spend before a rung runs.
- **`budget`**. Hard caps. `select-parents` reports `budget_exceeded` when one trips.

## Lock workflow

1. Draft `climb.toml`. Main asks at most one question, and only when the metric is unreadable.
2. `climb.py init --charter climb.toml` validates, hashes the charter and every pin file, and writes `.climb/charter.lock`, `.climb/ledger.jsonl` and `.climb/state.json`.
3. Commit `climb.toml` and the pin files. Do not commit `.climb/`.
4. Every `preflight` and `gate0` re-checks the hashes. A mismatch exits 3 and stops the rung.
5. To change the goal, end the run and start a new one with a new run id. Never edit in place.
