---
name: project-goals
description: Rank subsystem priorities, choose L0–L4 evidence levels and prove changes on the installed CLI. Verify the proof packet for the exact commit.
---

# Bind each claim to its target

Read `PROJECT_GOALS.md` and `.jstack/goals.json`. Rank outcomes, name the
[invariants](../design-principles/SKILL.md) and record excluded work.
Use the stricter applicable bar. Mark inferred priorities when files are absent.

```json
{
  "priority": ["preserve data", "reduce latency"],
  "subsystems": {"storage": "L2", "web": "L3"},
  "core_solo": ["src/ledger/**"],
  "budgets": {"p95_ms": 100, "peak_rss_bytes": 64000000}
}
```

Local `wave admit` reads `core_solo`. Supply concrete writer paths. Map the
other fields to gates explicitly, including units, workload and budgets.

## Ladder

Choose the lowest level that can falsify each claim and meets its subsystem bar.

- L0 builds and checks types, lint and format.
- L1 exercises behavior in automated tests.
- L2 runs the real CLI, API or service and captures output.
- L3 drives the interface and inspects the rendered result.
- L4 verifies an authorized live account, host, device or deployment.

## Packet

Use `./install.sh` for the runtime. From the tested checkout, run the installed
CLI against the full HEAD SHA. Give concurrent steps distinct labels.

```sh
jstack doctor
jstack gate proof init --task "verify installed CLI" --level L2
jstack gate proof run --level L1 --label tests --require-tests -- node --test --test-reporter=tap
jstack gate proof run --level L2 --label smoke -- ./tool --version
jstack gate proof verify --check-test-bar origin/main --markdown
```

For models add `--check-spec-lock origin/main --spec-report spec-report.json`
to verify. Open the artifact and check the actual target. Rerun after a head,
tree or input change. Report missing evidence as partial or blocked.

## Test bar

Fail closed on zero executed tests at L1 and above. A successful process,
empty report or expected failure earns no test credit. Only when no tests
apply, record `--allow-empty --test-justification "reason"` explicitly.
Keep a permanent test for a costly regression only if earlier checks miss it,
a real fault fails it and a valid refactor passes. Use `gate mutate` to prove
the fault is detected and recovery passes.

<!-- jstack:slot:rig -->
<!-- /jstack:slot:rig -->
