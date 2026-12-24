---
name: distill
description: Question big-picture abstractions, cut branches and LOC by 2-4x, tighten types with discriminated unions, and add AI linting rules. Use to simplify, debloat, or make a codebase comprehensible for AI again.
---

# Distill

Strip accumulated bloat from a codebase so agents and humans can read the whole flow, spot bugs fast, and ship cleanly. Question every big-picture abstraction, cut branches and LOC by 2-4x, model states as strictly typed discriminated unions, and lock in AI linting rules so complexity does not grow back.

## Model routing

Run the architecture audit and cut pass with the strongest reasoning model named in `AGENTS.md` or `CLAUDE.md`. If the active model is a smaller tier or another family, delegate the cut pass in an isolated worktree (`delegate_task` with `isolation: "worktree"`).

## Loop

1. **Lock behavior and measure baseline.**
   Branch first if on the default branch. Lock live behavior with [prove](../prove/SKILL.md), then run `scripts/distill-metrics.py baseline` on the target paths (keep `.distill/` untracked).
2. **Audit every big-picture abstraction (read-only).**
   Fan out parallel read-only `worker_cheap` / `swarm_worker` tracks (Lossless Swarm raw dumps on disk) across subsystems, then synthesize and spot-check before cutting. Apply the zero-based boundary audit in [patterns](references/patterns.md) and rank cuts by total branches and LOC removed.
3. **Cut ruthlessly (target 2-4x fewer branches and LOC).**
   Attack the biggest structural layers first, one cohesive commit per cut, re-running checks after each edit. Follow [patterns](references/patterns.md) and the [principles](../principles/SKILL.md) cards `subtract-before-you-add`, `model-the-domain` and `type-system-discipline` (discriminated unions, parse once at boundary, inline single-use wrappers, zero tiny-file shell games).
4. **Tighten types.**
   Enable strict compiler checks for the stack (`ai-linting.md`) and remove `any`, chained casts (`as unknown as`), unreasoned suppressions, and silent fallback catches.
5. **Look up and wire AI linting rules.**
   Follow [ai-linting](references/ai-linting.md) (live docs lookup first, wire into default lint and CI, fix every violation). Prove each new rule with `proof-pack.py replay` against a pre-cut or past commit.
6. **Compare metrics and prove.**
   Run `scripts/distill-metrics.py compare --markdown --fail-on-shell-game` (fails on branch growth, shell-game splits, or `slop_signals` growth). Re-run the full suite and `proof-pack.py verify --markdown` on the current head.
7. **Review and ship.**
   Run cross-family [sol-loop](../sol-loop/SKILL.md) for high-risk cuts and [council](../council/SKILL.md) only on request. Before local review, run `proof-pack.py baseline --base <default-branch>`. Paste the metrics and proof from step 6 into PR `## Evidence` ([pr](../pr/SKILL.md)), then ship via [file-pr](../file-pr/SKILL.md) or [full-send](../full-send/SKILL.md).

## Guardrails

- **No shell games.** Scattering branches across dozens of tiny helper files makes AI comprehension worse. Keep related flow readable in one or two cohesive files.
- **No silent feature drops.** Preserve live behavior and wire contracts. Delete dead code and speculative hooks, not working features.
- **No test-bar regressions.** Keep safety invariants per `prove`'s `references/test-bar.md`. Delete only tests whose dead abstraction was removed or that fail the test bar.
- **Ship cohesive cuts in one PR.** Split only genuinely independent subsystems or when a tool or CI enforces a hard limit.

## Layer-2 worker

Under an `epic` Orchestrator or a `hill-climb` Simplification Rung, stay inside the assigned worktree and file scope, start no subagents, and do not settle the parent or merge unless briefed. Return the `distill-metrics.py compare` table, the proof packet, and any new lint rules wired.

## Files

- [patterns](references/patterns.md): abstraction-cutting, discriminated-union, and anti-shell-game patterns.
- [ai-linting](references/ai-linting.md): AI linting rule categories, stack defaults, and live lookup checklist.
- `scripts/guardrails.py`: stdlib Python CLI (`file-size`, `folder-shape`, `private-strings`, `all`, `self-test`); run `all` before and after a cut.
- `scripts/distill-metrics.py`: stdlib Python CLI (`baseline`, `report`, `compare`, `self-test`).
