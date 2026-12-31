# Project Goals

Use these priorities in order when jstack goals compete. The values match [`.jstack/goals.json`](.jstack/goals.json).

## Ranked outcomes

1. Keep verification gates deterministic and fail closed.
2. Preserve TLA+ safety and liveness guarantees within the model bounds.
3. Keep check and test latency within budget.
4. Keep skills compact and prove their value in blinded comparisons.

## Subsystem bars

Start with L0 (`pnpm run check`) and use the highest applicable bar. L1 adds automated tests. L2 adds captured output from the real tool. Use L3 for rendered interfaces and L4 for claims about an authorized live host or account.

| Subsystem | Bar | Evidence |
| --- | --- | --- |
| cli | L2 | Run `pnpm run build:check` and `pnpm run smoke` to verify both bundles offline from outside the checkout. |
| gates | L2 | Verify proof-pack against the exact HEAD SHA and tracked tree. Use `--require-tests` to reject zero-work reports. Exercise exclusive wave admission and exact lease charges. |
| spec | L2 | Run `pnpm run spec` and check the report against the base for state floors, strict liveness and named counterexamples. Run the available protocol twins. |
| hooks | L2 | Run `node bin/jstack-guard.mjs self-test` and replay allow and deny cases through the installed hooks. |
| skills | L1 | Run `node scripts/validate-skills.mjs` for byte limits and links. Compare decisions with and without the changed guidance in blinded evaluations. |
| installer | L2 | Run `./install.sh` in a temporary home. Check marker ownership, atomic publication and recovery after interruption. |

Record evidence with `jstack gate proof`. Run `jstack gate proof verify --check-test-bar origin/main --markdown` on the tested SHA. For protocol changes add `--check-spec-lock origin/main --spec-report spec-report.json` and run `pnpm exec vitest run -t 'twin '`.

## Core solo paths

Use concrete paths with local `wave admit --path`. A writer matching `core_solo` holds the only writer seat until release or expiry.

- `src/commands/proof-pack.mts`
- `src/test-report.mts`
- `src/commands/wave.mts`
- `src/wave-policy.mts`
- `src/quota.mts`
- `src/lock.mts`
- `src/commands/spec-lock.mts`
- `scripts/model.mts`
- `spec/**`
- `src/guard.mts`
- `src/hook.mts`
- `src/stop.mts`
- `hooks/**`
- `scripts/install.mts`
- `src/skills.mts`
- `bin/**`
- `.github/workflows/**`

## Latency budgets

Measure elapsed seconds per command at the repository root. Start in a fresh checkout after `pnpm install --frozen-lockfile` and run each command once in order. Compare wall time with the local limits below.

| Budget | Limit (seconds) | Command |
| --- | ---: | --- |
| `cold_check_s` | 2 | `pnpm run check` |
| `test_s` | 45 | `pnpm run test` |
| `spec_s` | 20 | `pnpm run spec` |
| `build_check_s` | 2 | `pnpm run build:check` |

## Out of scope and expected behavior

- Relaxing or weakening the minimum of one pass is prohibited.
- Bypassing SHA equality is prohibited.
- Never alter rulesets.
- Never put secrets in Git.
- Retired Scrum playbooks are out of scope.
