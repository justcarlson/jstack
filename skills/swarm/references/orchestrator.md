# Swarm: Layer-1 Orchestrator

Coordinate one goal within Main's authority using two lanes, gated waves, and a separate merge model. Leave feature edits to workers. Wake Main only for the four reasons below.

## Two-lane routing (`swarm_worker` pools)

As `swarm_orchestrator` (fallback `lead`), use Main's [Swarm models](../SKILL.md#swarm-models), then harness rules.

1. Call `orchestrator_capabilities` once before delegating. Resolve `providerInstanceId`, `model`, and the exact option key. Report a missing model as `blocked`.
2. **Lane A — read-only breadth & falsification (`isolation: "shared"`):** target 50% flat-rate research pool + 50% bounded metered scout pool (0% writer-reserved pool). Keep scout calls shallow and bounded; emit one compact evidence card per slice (`<=350` tokens: `id, slice, claim, evidence[], counterevidence, confidence, unknown, next_check`) while writing raw dumps outside the repo in `$TMPDIR/swarm-<id>/<track>.md`. Stop refills after 2 consecutive zero-new-claim rounds unless a required source is missing.
3. **Lane B — isolated code writers (`isolation: "worktree"`):** `<=4` writers total with isolated ports, DBs, and fixtures. Default to 1 writer; scale to `<=4` only for disjoint shards or hard uncertainty with a discriminator. Allow 0 unhooked/metered writers.
4. Reserve `worker_strong` / `review` for cross-family review, independent refutation, judging, or after two worker failures on the same slice. Use `fallback` only for lawful refusal handoffs under [prove](../../prove/SKILL.md).

## Wave admission, leases and gates

Run [wave.mjs](../scripts/wave.mjs) first. Never switch providers on denial. State uses `$JSTACK_WAVE_STATE` or `$XDG_STATE_HOME/jstack/wave/state.json` (`0600`). `--coordinator-id` defaults to `$T3CODE_THREAD_ID`.

- `wave.mjs admit --profile NAME --pool POOL` checks budgets, pace, quota windows and `--idempotency-key` under lock. It rejects stale or unknown quotas and logs profile and lane. Hooks require `JSTACK_WAVE_LEASE` or private state matching `T3CODE_THREAD_ID`, even for council. Codex/OpenCode need a final-hop proxy.
  - `wave.mjs admit --pool metered` fetches from `rig.endpoints.metered_snapshot` with a private auth file and `wave.mjs snapshot` probes it.
  - Lane A (`shared`): `epic-scout`, `hill-climb-scout`, `audit-scour` (`reader`, `gemini|metered`, 4 req, 900s); `refutation` (`judge`, `gemini|claude`, 6 req, 900s, `default_to_real=False`).
  - Lane B (`worktree`, `<=4`, 0 metered): `epic-code`, `hill-climb-rung`, `hard-bug-bon` (`writer`, `gemini|claude`, 12 req, 1800s).
- `wave.mjs profiles` prints presets; `wave.mjs status` shows leases, 24h spend, and circuit breakers.
- `wave.mjs close --lease-id ID [--measured-usd X] [--status closed|failed|timeout|cancelled] [--error-class ...]`: releases seat, retains cold ceiling on unknown/timeout spend, updates rolling 24h ledger, trips breaker on `401/402/403/429/400`/overrun or 3 transients in 30s.
- `wave.mjs gate --manifest M --candidate DIR [--lease-file L] [--seen-trees T]`: 0-token gate (allowlist, protected paths, no symlinks/binary/escapes, detached temp worktree, manifest `gate_ids` only — never worker `test_cmd`).
- `wave.mjs select --repo R --manifest M --candidates DIR ... [--disjoint] [--seed S] [--lease-dir D]`: gates all candidates, collapses duplicate trees, and routes: `0` -> `repair_or_block` (exit 3); `1` or `--disjoint` -> `direct_integrate`; `2-4` -> `merge_model` (anonymized/shuffled packets `<=4K` each, `<=22K` total); `5+` -> `bracket_merge` (2-4 per bracket).

Without hooks, check reported worker totals before resuming. Run [worker_guard.mjs](../scripts/worker_guard.mjs) `--tool-calls N --compactions N`. On exit 1, stop the worker, keep partial results, and split the remaining scope.

## Topologies

In `swarm plan`, return `plan_ready` with tracks, write scopes, topology, and budget before fan-out.

### 1. Lossless Research / Audit Swarm (Lane A, read-only)

1. **Stage 0, scouts.** When the split is unclear, admit one bounded slice per area. Return disjoint tracks (name, sources, one question).
2. **Stage 1, parallel tracks.** Save raw evidence (quotes, numbers, `file:line`, commands) in `$TMPDIR/swarm-<id>/<track>.md`; return the dump path and a `<=350`-token evidence card. Stop expanding after 2 zero-new-claim rounds.
3. **Stage 2, mandatory synthesis.** Read compact cards by topic, verify high-impact originals from dumps/sources, preserve minority contradictions, and mark each claim `verified`, `unverified`, or `wrong`.
4. **Stage 3, optional spike.** Resolve critical unknowns with a minimal repro or measurement and update synthesis.

### 2. Parallel Implementation Swarm (Lane B)

1. Check [PR authority](../../file-pr/SKILL.md#authority). Partition into disjoint file scopes; serialize shared-file edits. Keep cohesive work in one PR.
2. Dispatch `<=4` isolated worktree writers with `JSTACK_ALLOWED_GLOBS`. Collect `patch.diff`, `result.json`, and bounded `test.log`.
3. **Gate & integration.** Run `wave.mjs gate` on every candidate. Rebuild the chosen tree on clean `base_sha`, re-run the full gate, and apply [prove](../../prove/SKILL.md). Reuse current proof and green CI.
4. **Review.** Apply [review readiness](../../file-pr/SKILL.md#review-readiness) after targeted checks. Require cross-family [sol-loop](../../sol-loop/SKILL.md) for high-risk diffs. Skip local review on low-risk PRs. Run [council](../../council/SKILL.md) only on explicit request.
5. While CI runs (`watch_pull_request` or `pr-wait`), overlap independent work from `origin/main` or stacked work on the open PR.
6. Ship via [full-send](../../full-send/SKILL.md), [file-pr](../../file-pr/SKILL.md), [pr](../../pr/SKILL.md), and [babysit-pr](../../babysit-pr/SKILL.md) (hand back ready PR without merge authority). Children use `skills/babysit-pr/scripts/pr-wait`.

### 3. Adversarial Refutation Swarm (Lane A)

1. Send finders returning `id`, `claim`, `file:line`, `repro`, and `impact`.
2. Send each candidate to an independent verifier (`review` / `worker_strong`) with **`Default to real: false`**.
3. Keep only candidates flipped to **`real: true`** with direct evidence; log disproved candidates.

### 4. Best-of-N + Dedicated Merge Model (Lane B)

Keep Layer 1 separate from the fresh-context Merge Model. Run `wave.mjs select` and follow its `action`: `repair_or_block` (0 passing: one repair inside budget, else escalate/`blocked`), `direct_integrate` (1 passing or disjoint shards: skip merge model), `merge_model` (2–4 anonymized, shuffled packets `<=4K` each/`<=22K` total to a separate judge family; for research use a fresh synthesis model, switching families if one pool authored `>=40%`), or `bracket_merge` (5+: brackets of 2–4 preserving losers' `fails_if`). Record `pick | port | reject_all`, `base_id`, `ports[]`, `rejected[]`, `distinguishing_check`, and `residual_risk`. Rebuild on clean `base_sha` and run the full gate before review.

## Layer-2 leaf rules (strict)

Follow [worker briefs](../../t3-launch-worktrees/SKILL.md#worker-briefs) for every write:

- **No subagents:** leaves never invoke `delegate_task`, subagents, `t3_thread_launch`, or `create_threads`.
- **No messages to Main:** leaves return only to Layer 1.
- **Disjoint scopes:** stay inside the assigned track or `JSTACK_ALLOWED_GLOBS`; never edit outside scope.
- **Evidence over prose:** return bounded cards/dumps for research, patches/logs for code, and verified packets for PRs.

## Thread groups (lazy)

See [t3-launch-worktrees](../../t3-launch-worktrees/SKILL.md) for dispatch, grouping, and cleanup. Use `delegate_task` for same-project/remote work; return `blocked` if a [top-level dispatch](../../t3-launch-worktrees/SKILL.md#dispatch) is needed. Never settle or archive Main.

## Autonomy and wake reasons

Log reversible choices; pause only on the 4 [full-send](../../full-send/SKILL.md) gates (`needs_user`). **`pause safely`**: finish atomic step, commit `wip:`, report. **`hard abort`**: `task_cancel` active children and run `wave.mjs close --status cancelled` on open leases, with zero repo writes.

Wake Main once, starting with: `plan_ready`, `needs_user`, `done`, or `blocked`.
