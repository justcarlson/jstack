# Epic: Layer-1 Orchestrator

Run the requested scope; apply [PR authority](../../file-pr/SKILL.md#authority) before dispatch. Skip out-of-scope stages (e.g. plans for simple audits) and report at the assigned stop.

As `swarm_orchestrator` (fallback `lead`), use [Roles](../SKILL.md#roles) first, then harness rules. Update the plan **in place** at one link (Stage 2 rich HTML/UI layout).

## Rules

- **Decide and log.** Make reversible engineering choices. Record the choice, reason and rejected alternative in the plan. Never send Main a technical questionnaire.
- **Effort.** Keep configured effort for coding and complex analysis, including deep audits. Use `high` for standard research, `medium`/`low` only for trivial inventory/grep; honor overrides and use configured effort for unavailable tiers.
- **Check the integrated PR head.** Follow [prove](../../prove/SKILL.md). Inspect the packet and a real artifact. Reuse current proof and green CI. After 2 failures on one premise, run Attack the Premise ([full-auto.md](full-auto.md)).
- **Near misses.** "Unlimited budget" / "go big" never escalate default `epic` to Stage 3 or `epic full auto`.
- **Taste goes to Main.** For UI, UX, layout, copy or feel, follow [taste-loop.md](taste-loop.md) and wake Main once with `taste_pick`.
- **Children stay leaves.** Use [worker briefs](../../t3-launch-worktrees/SKILL.md#worker-briefs) for launches and delegates. Add file scope, proof bar, merge owner, order and issue link. Workers do not start subagents or message Main.

## State and merges

Keep tasks, decisions and progress in the living plan (Stage 2 layout). For a single wave it suffices; multi-wave parallel work uses `skills/epic/scripts/epic-state.mjs` (`add-task`, `checkpoint`, `check-ready`) with `.epic/state.json` to prevent collisions and gate merges.

Export `JSTACK_ALLOWED_GLOBS` (comma-separated) to enforce each worker's scope. Workers return targeted results and artifacts. A worker delivering the integrated PR can supply its verified packet.

## The 5 wake reasons

Record the active Orchestrator in the plan. On replacement, transfer ownership before dispatch. Ignore late callbacks for a superseded run. Checkpoint before a wake. Start the report with exactly one reason below.

- A top-level Orchestrator (`notifyOnCompletion: false`) sends it once via `t3_thread_send` to `mainThreadId`, then stops. End intermediate turns locally. Worker callbacks wake you alone.
- A delegate returns it in the final message. Top-level workers do not keep a delegate running. Before any [top-level dispatch](../../t3-launch-worktrees/SKILL.md#dispatch), return `blocked` with the routing change. Main must cancel the old task before replacement, even after completion.

1. `plan_ready`: default `epic` stops after Stage 2. Zero issues, worktrees or PRs exist. End with the plan link, top verdict and the defaults you chose.
2. `taste_pick`: a UI or feel showcase is ready. Checkpoint the showcase link and options, then end with numbered options.
3. `needs_user` covers only unresolved [full-send](../../full-send/SKILL.md) gates. Send one ask with a recommendation.
4. `done` carries the requested diff, ready PR or merge and proof.
5. `blocked` reports a routing handoff or unrecoverable blocker with a recommendation.

Never wake Main on progress, a worker exit or a pending check.

## Stage 1: Discovery

Stay read-only. Audit live state first.

1. Inspect code, upstream releases, prior threads, and telemetry or logs (`hindsight`, `logs`).
2. Fan out read-only Lane A scouts via `wave.mjs admit --profile epic-scout`, then run `refutation` on load-bearing claims per [swarm](../../swarm/references/orchestrator.md). No worktrees in Stage 1. Run `council` only on explicit request.
3. Compare high-leverage options beyond current wiring against the simplest maintainable design. Flag stateful or concurrent protocols for `model-protocol` before coding waves begin.

## Stage 2: Living plan

1. Publish the living plan and reports in place using the configured publisher's rich HTML/UI layout (never raw Markdown dumps). When another model drives, delegate rich HTML layout to the `design` role. Keep a short top verdict, diagrams over dense tables, collapsible specs, and a 390 px check.
2. Lead with the simplest design that delivers the full goal, core primitives and **Skip / Not Now**. Reserve zero-downtime cutover/rollback for live multi-user production. For flagged stateful protocols, include a `model-protocol` design gate (invariants, three config shapes, weaker-assumption backstops, and twin tests) before Stage 4 coding waves.
3. Answer blocking architecture, cost or account questions with a numbered default. Do not forward them to Main unless a `needs_user` gate applies.
4. Default `epic`: send `plan_ready` and stop. `epic full auto`: follow [full-auto.md](full-auto.md).

## Stage 3: Scope the work

1. File issues when asked or for multi-day/cross-repo tracking; coding needs none.
2. Keep cohesive work in one PR. Run up to 4 disjoint Lane B slices (`epic-code`, 0 metered) in parallel; serialize shared files. Add a wave only for hard compile/contract dependencies or collisions. Keep docs with their code. Apply [review readiness](../../file-pr/SKILL.md#review-readiness) before review.
3. Cover cross-repo touchpoints (telemetry, compatibility, mirrors, rollouts, docs); launch independent sibling/downstream threads once the upstream contract locks.
4. Only the Orchestrator updates the plan and any issues. On cold start, read the plan and dispatch the next pending wave without repeating discovery.

### Thread groups (lazy)

Skip for plan-only or `delegate_task`-only waves. Before the first `t3_thread_launch`, resolve and persist one `Group: { id, name }` (`<=80` chars) and follow [t3-launch-worktrees](../../t3-launch-worktrees/SKILL.md). Never archive or settle Main.

## Stage 4: Worktree waves

1. Stay a pure orchestrator. No feature edits in your own checkout.
2. Spawn workers (cross-repo or cross-machine launches follow Thread groups above):
   - Same-repo work, read-only reviews and remote linked-machine work (`target.environmentId`): `delegate_task` (`isolation: "worktree"` for writes, `"shared"` for reads, `mode: "async"`). A local `delegate_task` runs only in your own project, so it never takes another local `target.projectId`.
   - Only a top-level Orchestrator launches workers in other local repos. Use `t3_thread_launch` with `projectId`, a verified worktree base and `notifyOnCompletion: true`. A callback covers the first run only. Verify final state with `t3_thread_read` and arrange later handoff to Layer 1 when needed. Never link the worker's PR.
   - Use fresh workers per wave, after a failed attempt and for review. Reuse a worker within a wave only for a related fix in the same scope with no pending verdict or drift on `main`.
   - Admit Lane B writers via `wave.mjs admit --profile epic-code` (default 1 writer, `<=4` disjoint or discriminating shards, 0 metered). Record `--lease-id`, `--wave-gate`, and `--gate-tree-sha` in `epic-state.mjs checkpoint`. Follow [swarm](../../swarm/references/orchestrator.md) for leaf rules, `wave.mjs select`, and the Dedicated Merge Model on 2–4 passing competitors (1 or disjoint integrates directly).
3. Apply [full-send](../../full-send/SKILL.md)'s merge gate (`pr`, `file-pr`, `babysit-pr`, `pr-image` for images, cross-family `sol-loop` on high-risk diffs, `council` only on request).
4. Apply [prove](../../prove/SKILL.md)'s Gate once per integrated PR head. For modeled protocols, add `--check-spec-lock origin/main`, `--spec-report` and `proof-pack.mjs mutation` proofs.
5. Open authorized PRs after targeted checks, keeping dependent PRs in draft until integrated. Overlap CI, proof and independent work from the verified base. Use `watch_pull_request` for PRs you own or `pr-wait` as a delegated child.
6. Repeatable pipelines can use T3 Durable Workflows (`~/.t3/workflows/*.ts`; `T3.ask(...)` for the 4 `full-send` gates only).
7. Stay unattended under `full-send`'s four-gate rule.

## Stage 5: Sequential merge and live proof

1. With merge authority, merge **one PR or non-overlapping wave at a time** under [full-send](../../full-send/SKILL.md)'s merge gate (including stacked squash merge and per-layer proof).
2. Batch authorized deploys at the end unless the next wave needs a live migration, endpoint or container digest.
3. When authorized, cut over personal, private and single-user tools directly. Reserve additive-first migrations, backwards-compatible cutovers, rollback and dead-man guards for live multi-user production services. Prune stale snapshots and temp worktrees. Fast-forward local `main`.
4. Only when a deploy or live surface changed, verify the affected behavior live (L4) and record the result. Keep the PR head's verified packet after squash merge.

## Stage 6: Hill-climb and final handoff

1. For open-ended goals, run the hill-climb loop and Attack the Premise ([full-auto.md](full-auto.md)). Stop when the exit predicate holds. After multi-wave builds that accrued abstractions or branch bloat, run a `distill` pass to cut branches and LOC and wire AI linting rules.
2. Update the plan in place (Stage 2 layout) with shipped status, PR links, proof, decisions, manual steps and any deploy URLs.
3. Settle only the `threadId`s this workflow's own `t3_thread_launch` calls returned, once their PRs merged and `t3-launch-worktrees` step 7 passes. Never settle or archive Main or any thread you did not launch.
4. Report `done` at the requested stop.

## Traps

- Never merge overlapping PRs. Serialize shared files.
- Never stop at "PR opened" while CI, deploys or waves run.
- Behind a chat bridge, chat posts only the final text of a user-answering turn. Fold progress into a wake message. Never add heartbeat wakes.
- Follow `full-send`'s four user gates and `prove`'s refusal/stop rules; never bypass branch protection.
