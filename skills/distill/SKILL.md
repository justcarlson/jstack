---
name: distill
description: Question big-picture abstractions, cut branches and LOC by 2-4x, tighten types with discriminated unions, and add AI linting rules. Use to simplify, debloat, or make a codebase comprehensible for AI again.
---

# Distill

Strip accumulated bloat from a codebase so agents and humans can read the whole flow, spot bugs fast, and ship cleanly. Question every big-picture abstraction, cut branches and LOC by 2-4x, model states as strictly typed discriminated unions, and lock in AI linting rules so complexity does not grow back.

## Model routing

Run the architecture audit and cut pass with the strongest reasoning model named in `AGENTS.md` or `CLAUDE.md` (for example Claude Opus at high reasoning effort). If the active model is a smaller tier or another family, delegate the cut pass in an isolated worktree (`delegate_task` with `isolation: "worktree"`). Review the resulting diff cross-family with [sol-loop](../sol-loop/SKILL.md) or [council](../council/SKILL.md).

## Loop

1. **Lock behavior and measure baseline.**
   Branch first if on the default branch. Lock live behavior before cutting with [prove](../prove/SKILL.md) (`proof-pack.py init` plus L1/L2/L3 checks). Run `scripts/distill-metrics.py baseline` on the target paths to record `source_loc`, `branches`, `files`, `tiny_files`, `slop_signals`, and hotspots in `.distill/baseline.json` (keep `.distill/` untracked).
2. **Audit every big-picture abstraction (read-only).**
   List every major layer: wrappers, base classes, managers, registries, strategies, factories, adapters, middleware chains, single-implementation interfaces, config flags with one live value, and duplicated internal guards. Across multiple subsystems or folders, fan out parallel read-only `worker_cheap` / `swarm_worker` tracks (Lossless Swarm raw dumps on disk), then synthesize and spot-check before cutting. Apply a zero-based test to each: *if we deleted this layer today and replaced it with a direct data structure, discriminated union, or function, what breaks?* Keep a layer only when it isolates a genuine volatile boundary (external I/O, two or more live implementations, a security or trust boundary, or non-trivial logic reused across three or more distinct callers). Rank cuts by total branches and LOC removed.
3. **Cut ruthlessly (target 2-4x fewer branches and LOC).**
   Attack the biggest structural layers first, one cohesive commit per cut, re-running checks after each edit. Follow [patterns](references/patterns.md) and the [principles](../principles/SKILL.md) cards `subtract-before-you-add`, `model-the-domain` and `type-system-discipline`:
   - Replace boolean soup and optional-field bags with strictly typed discriminated unions and exhaustive switching.
   - Parse untrusted input once at the boundary into strict domain types; delete repeated null and shape checks inside internal callers.
   - Inline single-use wrappers and merge pass-through layers into cohesive modules.
   - Never hide branches by splitting code into tiny helper files. Total branches and file count must stay flat or drop.
4. **Tighten types.**
   Turn on strict compiler checks (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noFallthroughCasesInSwitch` in TypeScript; strict `mypy` or `pyright` in Python; `clippy::all` in Rust). Remove `any`, chained casts (`as unknown as`), unreasoned suppressions, and silent fallback catches.
5. **Look up and wire AI linting rules.**
   Inspect the repo's current linter config and read [ai-linting](references/ai-linting.md). Look up current AI linting rules for the repo's stack (for example Oxlint type-aware and anti-slop rules, Ruff complexity and typing rules, Clippy, golangci-lint, or dead-code tools like `knip`) before editing config. Wire fast, actionable rules into the repo's default lint and CI check, and fix every violation they surface. Each new rule: `proof-pack.py replay` against the pre-cut baseline commit or a past commit that `git log -S` finds. A rule that fails on nothing real does not ship.
6. **Compare metrics and prove.**
   Run `scripts/distill-metrics.py compare --markdown --fail-on-shell-game`. Confirm real cuts in `source_loc`, `branches`, and `slop_signals` with no shell-game warning. Re-run the full suite and `proof-pack.py verify --markdown` on the current head.
7. **Review and ship.**
   Run `proof-pack.py baseline --base <default-branch>`, then run cross-family review with [sol-loop](../sol-loop/SKILL.md) (or [council](../council/SKILL.md) for repo-wide architectural cuts). Paste both `distill-metrics.py compare --markdown` and `proof-pack.py verify --markdown` into PR `## Evidence` ([pr](../pr/SKILL.md)), then ship via [file-pr](../file-pr/SKILL.md) or [full-send](../full-send/SKILL.md).

## Guardrails

- **No shell games.** Scattering branches across dozens of tiny helper files makes AI comprehension worse. Keep related flow readable in one or two cohesive files.
- **No silent feature drops.** Preserve live behavior and wire contracts. Delete dead code and speculative hooks, not working features.
- **No test-bar regressions.** Keep safety invariants per `prove`'s `references/test-bar.md`. Delete only tests whose dead abstraction was removed or that fail the test bar.
- **Ship in slices.** For large repos, distill one subsystem per PR instead of holding one giant cut-over.

## Layer-2 worker

Under an `epic` Orchestrator or a `hill-climb` Simplification Rung, stay inside the assigned worktree and file scope, start no subagents, and do not settle the parent or merge unless briefed. Return the `distill-metrics.py compare` table, the proof packet, and any new lint rules wired.

## Files

- [patterns](references/patterns.md): abstraction-cutting, discriminated-union, and anti-shell-game patterns.
- [ai-linting](references/ai-linting.md): AI linting rule categories, stack defaults, and live lookup checklist.
- `scripts/guardrails.py`: stdlib Python CLI (`file-size`, `folder-shape`, `private-strings`, `all`, `self-test`); run `all` before and after a cut.
- `scripts/distill-metrics.py`: stdlib Python CLI (`baseline`, `report`, `compare`, `self-test`).
