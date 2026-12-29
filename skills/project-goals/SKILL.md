---
name: project-goals
description: Set repo priorities, budgets and evidence levels. Use to prove changes, verify worker results, select real targets or report partial and blocked outcomes.
---

# Bind a claim to a target

Read the current repo's `PROJECT_GOALS.md` for ranked outcomes, trade-offs,
excluded work and target identities. Match it to `.jstack/goals.json`. Resolve
conflicts against user limits and the stricter safety bar before changing either.
Missing goals? Infer from repo contracts, mark assumptions and confirm only
material gaps. Record agreed defaults when authorized.

```json
{
  "priority": ["preserve data", "reduce latency"],
  "subsystems": {"storage": "L2", "web": "L3", "deployment": "L4"},
  "core_solo": ["src/ledger/**"],
  "budgets": {"p95_ms": 100, "peak_rss_bytes": 64000000, "bundle_bytes": 800000}
}
```

Use measured baselines, units, representative inputs and parallelism. These are
example budgets. Apply the project limits via `gate bench` and its regression
caps. Pass actual repo-relative paths to `wave admit` for exclusive `core_solo`
writes. Track each escape in `debt.md` per [principles](../principles/SKILL.md).
The CLI reads the globs. The owner maps priorities and evidence bars to gates.

## Ladder

Choose the lowest level that could falsify each claim, at least the subsystem bar.
Raise it for integrations and visible changes. Bind repo, revision, environment,
account role, device and build to the user's actual target. Compare before/after.

- L0 checks types, lint, format and build.
- L1 exercises automated unit and integration behavior.
- L2 runs the real CLI, service or API and retains output.
- L3 drives the real interface and inspects pixels, motion or sound.
- L4 verifies a sanctioned live account, device, remote host, VM or production-like deployment.

Read [surfaces](references/surfaces.md) for the relevant lane and [test bar](references/test-bar.md)
before keeping tests. One high-level artifact cannot cover an untested subsystem.

## Packet

`npx skills add` installs judgment only. If `bin/jstack.mjs` is missing, report
missing runtime and use `./install.sh` or the full Claude/Codex plugin.
`jstack` means `node <plugin-root>/bin/jstack.mjs`. Run `jstack doctor` first.
From the tested checkout (or specify `--repo`, `--cwd`, `--dir` and full `--head`):

```sh
jstack gate proof init --task "verify the installed command" --level L2
jstack gate proof run --level L1 --label tests --require-tests -- node --test --test-reporter=tap
jstack gate proof run --level L2 --label smoke -- ./tool --version
jstack gate proof verify --check-test-bar origin/main --markdown
```

Use distinct labels for parallel steps. Capture a red repro with `run --expect-fail`.
For a new prevention check, `init --guard`, then `replay --commit SHA --overlay PATH -- CMD`
and `run -- CMD` with identical argv. For a planted fault use `gate mutate --file F
--find OLD --replace NEW -- CMD`. Require green, target assertion failure and restored
green. For models add `verify --check-spec-lock origin/main --spec-report spec-report.json`.
Run `baseline --base REF` once before review. Refresh stale labels and replays
after changes, preserving baseline and guard. Justify review growth by finding ID
with `note --review-growth-justification` when exceeding `--max-review-churn`.

Before handoff or merge verify the integrated live head, tracked tree and
coverage, open a real artifact and paste the verified Markdown into Evidence.
Reuse only fresh proof. Report level reached, missing claims and next action.
Record truthful `note --status partial` or `blocked` when incomplete. A blocked
packet or `--allow-blocked` never clears delivery.

## Refusal and avoidance

Stop for real policy or safety concerns. Never bypass human gates, CAPTCHA,
anti-bot, 2FA, access or approval denials. Record `block --surface NAME --class
captcha|anti-bot|2fa|access-denied|approval --reason WHY` and ask once.
For avoidance of a lawful authorized step only, give the configured fallback a
neutral brief with goal, authorization and packet path. Apply the same gate.
Without a fallback report the blocker. Never repeat a refused prompt.

<!-- jstack:slot:rig -->
Stock defaults, no local rig. Use harness tools. No fallback model or uploader.
Keep artifacts local unless authorized. Configure lanes with evolve.
<!-- /jstack:slot:rig -->
