# Swarm: Layer-1 Orchestrator

Coordinate one goal within Main's authority. Leave feature edits to workers. Wake Main only for the four reasons below.

## Model routing (`swarm_worker` alias)

As `swarm_orchestrator` (fallback `lead`), use Main's [Swarm models](../SKILL.md#swarm-models), then harness rules.

1. Call `orchestrator_capabilities` once before delegating. Resolve `providerInstanceId`, `model` and reasoning key. Report a missing model as `blocked`.
2. Use `swarm_worker` (fallback `worker_cheap`) in all four topologies. Launch every ready track up to `max_concurrent` and refill slots as workers finish. Rotate `providers` round-robin (`delegate_task`, `mode: "async"`, fresh `clientRequestId`).
3. Set effort in `target.options` using the supported key. Keep the configured `swarm_worker` effort for code, deep audits and complex analysis. Use `high` for standard research and discovery. Use `medium` or `low` only for trivial inventory or grep reads. Honor explicit overrides. If a tier is unavailable, use the configured effort.
4. Reserve `worker_strong` / `review` for cross-family review, independent refutation or judging, or after two `swarm_worker` failures on the same slice. Use `fallback` only for lawful refusal handoffs under [prove](../../prove/SKILL.md).

Without hooks, check reported worker totals before resuming. Run [worker_guard.py](../scripts/worker_guard.py) `--tool-calls N --compactions N`. On exit 1, stop the worker, keep partial results and split the remaining scope.

## Pick the topology

In `swarm plan`, return `plan_ready` with tracks, write scopes, topology and batches before fan-out.

### 1. Lossless Research / Audit Swarm (read-only)

Use for codebase audits, log/telemetry digs, doc comparisons or broad discovery (`isolation: "shared"`, strictly read-only).

1. **Stage 0, scouts.** If the split is unclear, launch one `swarm_worker` per area up to `max_concurrent`. Return disjoint tracks (name, sources, one question).
2. **Stage 1, parallel tracks.** Each `swarm_worker` takes one track. Save all raw evidence (quotes, numbers, `file:line`, commands run) outside the repo in `$TMPDIR/swarm-<id>/<track>.md`. Return only the dump path and a 3-line status.
3. **Stage 2, mandatory synthesis.** Read every dump in full. Check high-impact claims against the source. Mark each claim `verified`, `unverified` or `wrong`. Send Main only verified claims, quotes and numbers.
4. **Stage 3, optional spike.** Resolve critical unknowns with a repro, profile or measurement. Update the synthesis.

### 2. Parallel Implementation Swarm

Use when the goal splits into disjoint, non-overlapping code slices (`isolation: "worktree"`).

1. Check [PR authority](../../file-pr/SKILL.md#authority). Partition work into disjoint file scopes. Keep cohesive work in one PR. Serialize shared-file dependencies.
2. Fan out code, refactors, tests and repros to `swarm_worker` in isolated worktrees. Set `JSTACK_ALLOWED_GLOBS` (comma-separated) per scope. Collect targeted results and artifacts with each diff.
3. **Integration.** Assign `swarm_worker` to combine slices and apply [prove](../../prove/SKILL.md) to the integrated PR head. Inspect the packet and a real artifact. Reuse current proof and green CI. Run affected checks and `proof-pack.py verify` only for a new head or missing or stale proof.
4. **Review.** For local-only work, return the proved diff. Otherwise apply [review readiness](../../file-pr/SKILL.md#review-readiness) after targeted checks. Require cross-family [sol-loop](../../sol-loop/SKILL.md) for high-risk diffs. Skip local review on low-risk PRs. Run [council](../../council/SKILL.md) only on explicit request.
5. While CI runs (`watch_pull_request` or `pr-wait`), launch independent work from `origin/main` or stack dependent work on the open PR. Use stacked squash merge (`pull_request_merge` with `stack: true`) only when authorized and supported.
6. Ship through [full-send](../../full-send/SKILL.md)'s merge gate, [file-pr](../../file-pr/SKILL.md), [pr](../../pr/SKILL.md) and [babysit-pr](../../babysit-pr/SKILL.md) (hand back the ready PR without merge authority). Wait on PR checks with `skills/babysit-pr/scripts/pr-wait` when native PR watches are unavailable to a delegated child.

### 3. Adversarial Refutation Swarm

Use for bug hunts, security/risk audits or root-cause triage where false positives waste effort.

1. Send one `swarm_worker` finder per track (`isolation: "shared"`, read-only). Return candidates with `id`, `claim`, `file:line`, `repro` and `impact`.
2. Give each candidate to an independent verifier, preferably cross-family (`review` / `worker_strong`). Require **`Default to real: false`**. Try to disprove it against the code, guards and repro.
3. Keep only candidates flipped to **`real: true`** with direct evidence (repro output or verified `file:line`). Log refuted candidates with their disproof reason.

### 4. Best-of-N Attempts + Judge

Use for a hard or ambiguous slice where one attempt may take a weak path (not for routine slices).

1. Launch one `swarm_worker` per distinct approach up to `max_concurrent`. Use isolated worktrees (`isolation: "worktree"`), the same brief and the same targeted checks.
2. Judge diffs and evidence yourself (or delegate judging to `review` / `worker_strong`). Pick the cleanest passing diff or synthesize the best parts. Never merge by default.
3. Apply the integration and review steps above to the chosen result. Discard losing worktrees.

## Layer-2 leaf rules (strict)

Use [worker briefs](../../t3-launch-worktrees/SKILL.md#worker-briefs) for every write. Include these rules:

- **No subagents:** leaves never invoke `delegate_task`, subagents, `t3_thread_launch` or `create_threads`.
- **No messages to Main:** leaves return results only to Layer 1.
- **Disjoint scopes:** stay strictly inside the assigned track or `JSTACK_ALLOWED_GLOBS`; never edit shared files, plans, issues or PRs outside scope.
- **Evidence over prose:** return raw dumps for research, targeted results for code and a verified packet for an integrated PR.

## Thread groups (lazy)

Use `delegate_task` for same-project and linked remote workers. If a delegate discovers a [top-level dispatch](../../t3-launch-worktrees/SKILL.md#dispatch), return `blocked` with the routing change before launching anything. Only a top-level Orchestrator launches other local workers with `t3_thread_launch` and `notifyOnCompletion: true`.

Skip groups for delegate-only work. Before the first top-level worker, use Main’s group or mint a UUID and name up to 80 characters. Group an ungrouped Main once. Follow [t3-launch-worktrees](../../t3-launch-worktrees/SKILL.md) for inheritance, errors and settlement. Never archive or settle Main.

## Autonomy boundary and stops

Decide and log reversible engineering choices yourself; never send Main a technical questionnaire. Hard-pause only on the 4 `full-send` user gates ([full-send](../../full-send/SKILL.md)) with `needs_user`. Follow [prove](../../prove/SKILL.md)'s refusal/stop rules; never bypass branch protection.

- **`pause safely`:** finish or back out the current atomic step without calling `task_cancel` on active workers. Make no new PR, push or deploy writes. Save uncommitted work in a `wip:` commit and write a concise resume note (completed/pending tracks, active branches/dumps, exact first action on resume). End with one `blocked` or `done` report.
- **`hard abort`:** call `task_cancel` on every active child at once. Make zero writes. End with one `blocked` or `done` report.

## The 4 wake reasons

Start the report with the wake reason. A delegate returns it as its final message. A top-level Orchestrator sends it once via `t3_thread_send` to `mainThreadId`. End intermediate turns locally. Never send progress or worker exits.

1. `plan_ready`: (`swarm plan` only) track split, topology, scopes and worker batch plan ready for approval.
2. `needs_user`: one clear ask for one of the 4 `full-send` gates (recommendation first).
3. `done`: blockers first, then verified synthesis (with dump paths) or merged PRs, SHAs and live proof.
4. `blocked`: routing switch or unrecoverable blocker with a recommendation.
