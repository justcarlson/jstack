# Swarm: Layer-1 Orchestrator

Coordinate one goal within Main's authority using two lanes, gated waves, and a separate merge model. Leave feature edits to workers. Wake Main only for the four reasons below.

## Two-lane routing (`swarm_worker` pools)

As `swarm_orchestrator` (fallback `lead`), use Main's [Swarm models](../SKILL.md#swarm-models), then harness rules.

1. Call `orchestrator_capabilities` once before delegating. Resolve `providerInstanceId`, `model`, and the exact option key. Report a missing model as `blocked`.
2. **Lane A — read-only breadth & falsification (`isolation: "shared"`):** target 50% flat-rate research pool + 50% bounded metered scout pool (0% writer-reserved pool). Keep scout calls shallow and bounded; emit one compact evidence card per slice (`<=350` tokens: `id, slice, claim, evidence[], counterevidence, confidence, unknown, next_check`) while writing raw dumps outside the repo in `$TMPDIR/swarm-<id>/<track>.md`. Stop refills after 2 consecutive zero-new-claim rounds unless a required source is missing.
3. **Lane B — isolated code writers (`isolation: "worktree"`):** `<=4` writers total with isolated ports, DBs, and fixtures. Default to 1 writer; scale to `<=4` only for disjoint shards or hard uncertainty with a discriminator. Allow 0 unhooked/metered writers.
4. Reserve `worker_strong` / `review` for cross-family review, independent refutation, judging, or after two worker failures on the same slice. Use `fallback` only for lawful refusal handoffs under [prove](../../prove/SKILL.md).

## Wave admission, leases, and deterministic gate (`wave.py`)

Run [wave.py](../scripts/wave.py) before dispatching metered or quota-limited waves (supply policy via `--policy` or flags; never cross-refill a denied pool onto another provider):

- `wave.py admit --state S --pool metered|gemini|claude ...`: locks state (`fcntl.flock`), enforces micro-cent budgets/pace (fail-closed if stale or indeterminate), checks quota window IDs and caps, fences expired leases, supports `--idempotency-key`, and issues a lease (`run_id`, `wave_id`, `seat_id`, `coordinator_id`, `task_id`, `target`, `isolation`, `max_requests`, `cold_reserve_usd`, `expires_at`, `nonce`). Pass `JSTACK_WAVE_LEASE` (`JSTACK_WAVE_STATE`) where hooks load; Codex/OpenCode lack jstack hooks, so metered routes need final-hop proxy enforcement.
- `wave.py close --state S --lease-id ID [--measured-usd X] [--error-class ...]`: frees the seat, reconciles spend (retains cold ceiling if usage is unknown — never refunds timeouts), updates the rolling 24h ledger across UTC midnight, and trips the breaker on `401`/`402`/`403`/`429`/`400`/overrun or 3 transient errors in 30s.
- `wave.py gate --manifest M --candidate DIR [--lease-file L] [--seen-trees T]`: 0 LLM tokens. Checks manifest/lease/`base_sha`/digest, allowlist and protected paths (rejects escapes, symlinks, binary diffs, and unauthorized test/hook/CI/runner edits), applies in a detached temp worktree, deduplicates trees, and runs only manifest `gate_ids` (never worker `test_cmd`).
- `wave.py status --state S`: shows leases, 24h spend, and circuit state.

Without hooks, check reported worker totals before resuming. Run [worker_guard.py](../scripts/worker_guard.py) `--tool-calls N --compactions N`. On exit 1, stop the worker, keep partial results, and split the remaining scope.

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
3. **Gate & integration.** Run `wave.py gate` on every candidate. Rebuild the chosen tree on clean `base_sha`, re-run the full gate, and apply [prove](../../prove/SKILL.md). Reuse current proof and green CI.
4. **Review.** Apply [review readiness](../../file-pr/SKILL.md#review-readiness) after targeted checks. Require cross-family [sol-loop](../../sol-loop/SKILL.md) for high-risk diffs. Skip local review on low-risk PRs. Run [council](../../council/SKILL.md) only on explicit request.
5. While CI runs (`watch_pull_request` or `pr-wait`), overlap independent work from `origin/main` or stacked work on the open PR.
6. Ship via [full-send](../../full-send/SKILL.md), [file-pr](../../file-pr/SKILL.md), [pr](../../pr/SKILL.md), and [babysit-pr](../../babysit-pr/SKILL.md) (hand back ready PR without merge authority). Children use `skills/babysit-pr/scripts/pr-wait`.

### 3. Adversarial Refutation Swarm (Lane A)

1. Send finders returning `id`, `claim`, `file:line`, `repro`, and `impact`.
2. Send each candidate to an independent verifier (`review` / `worker_strong`) with **`Default to real: false`**.
3. Keep only candidates flipped to **`real: true`** with direct evidence; log disproved candidates.

### 4. Best-of-N + Dedicated Merge Model (Lane B)

Keep the Layer-1 Orchestrator (admission, manifest, gating) strictly separate from the fresh-context Merge Model:

- **0 passing:** skip merge; do one targeted repair inside budget, else escalate or report `blocked`.
- **1 passing or disjoint passing shards:** skip comparative merge; integrate directly and re-run the full gate.
- **2–4 competitors:** pass anonymized, randomized gate-passing packets (`<=4K` tokens each, `<=22K` total) to a fresh-context code/tech judge separate from worker and orchestrator families. For pure research synthesis, use a fresh synthesis model (switch families if one pool authored `>=40%`).
- **5+ competitors:** brackets of 2–4 preserving losers' `fails_if`. Record `pick | port | reject_all`, `base_id`, `ports[]`, `rejected[]`, `distinguishing_check`, and `residual_risk`. Rebuild on clean `base_sha` and run the full gate before review.

## Layer-2 leaf rules (strict)

Follow [worker briefs](../../t3-launch-worktrees/SKILL.md#worker-briefs) for every write:

- **No subagents:** leaves never invoke `delegate_task`, subagents, `t3_thread_launch`, or `create_threads`.
- **No messages to Main:** leaves return only to Layer 1.
- **Disjoint scopes:** stay inside the assigned track or `JSTACK_ALLOWED_GLOBS`; never edit outside scope.
- **Evidence over prose:** return bounded cards/dumps for research, patches/logs for code, and verified packets for PRs.

## Thread groups (lazy)

Use `delegate_task` for same-project and linked remote workers. If a delegate hits a [top-level dispatch](../../t3-launch-worktrees/SKILL.md#dispatch), return `blocked` before launching. Top-level Orchestrators launch local workers with `t3_thread_launch` (`notifyOnCompletion: true`), reusing Main's group or creating one (up to 80 chars). Follow [t3-launch-worktrees](../../t3-launch-worktrees/SKILL.md); never settle or archive Main.

## Autonomy and wake reasons

Log reversible choices; pause only on the 4 [full-send](../../full-send/SKILL.md) user gates (`needs_user`). On **`pause safely`**, finish the atomic step without cancelling workers, commit `wip:`, and report state. On **`hard abort`**, `task_cancel` active children with zero writes.

Wake Main once, starting with one of: `plan_ready`, `needs_user`, `done`, or `blocked`.
