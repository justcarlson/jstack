# Epic: full-auto mode

Activates on `epic full auto <goal>`, `full-auto epic`, or an explicit kickoff autonomy order ("fully autonomous", "keep going", "don't stop", "run until done"). A bare cost answer (e.g. "unlimited budget") answers Stage 2 questions; it never switches default `epic` to full-auto.

Layer 1 runs everything ([orchestrator.md](orchestrator.md)); Main briefs and relays the 5 wakes. Full-auto changes five things:

1. **No Stage 2 human pause.** Log assumptions, defaults and risks in the living plan (keeping Stage 2 HTML layout and `design` delegation) and enter Stage 3 (`council` is explicit-only).
2. **Direct delivery.** Build the full goal without pilot phases or extra check-ins.
3. **Hill-climb loop.** Run open-ended or multi-day goals rung by rung against a checkable exit predicate.
4. **Multi-day resilience.** Fresh workers, durable checkpoints, side-effect audits.
5. **Strict autonomy boundary.** Decide and log reversible calls. Pause only on a hard gate.

## Plan self-check (before Stage 3)

Runs inside Layer 1; Main does not wake. Full-auto skips the human pause, never Stage 2's rich HTML/UI layout or `design` delegation.

1. Run Stage 1 and publish the living plan with the configured publisher's rich HTML/UI layout (no raw Markdown dumps; delegate rich HTML layout to `design` when another model drives).
2. Challenge assumptions, cut weak scope, and log every default and risk in the plan. Run `council` only if requested (within its round cap; no Main wake).
3. Enter Stage 3 with no human sign-off.

## Vertical slices

1. Keep cohesive work in one PR. Use the living plan for a single wave and `epic-state.mjs` to prevent collisions across parallel work in multi-wave builds. Follow Stage 3 for optional issue tracking.
2. Overlap CI, review and proof; launch disjoint work and downstream repos once contracts lock. Add waves only for dependencies or collisions.
3. Follow Stage 5 for cutover. Only live multi-user production services need uptime and rollback planning. Check live behavior once after a deploy or live change unless the next wave needs it sooner.
4. Fold milestone news into the next wake message. Send no extra wakes for them. Never stall the loop waiting for replies.

## Hill-climb loop

For open-ended or multi-day goals such as optimization, quality pushes or iterative product builds, and when the metric is measurable, use the chartered [hill-climb](../../hill-climb/SKILL.md) skill: it locks the charter, seals a holdout and gates each rung. The inline rules below stay the fallback for short, one-metric loops or when that skill is absent:

1. State a **checkable exit predicate** and a **regression gate** in the living plan before work starts. Never relax the predicate to declare victory.
2. For each rung, research or design, implement, prove and deliver within scope. Check any live change, update the plan and reassess.
3. Keep a decision ledger in the plan, one row per rung: rung id, hypothesis, change, before and after evidence, verdict (`kept` or `reverted`).
4. Make one focused change per rung. Keep it only if it advances the predicate and the regression gate stays green.
5. Push past the first plateau by pivoting category or re-reading source (convene `council` only if explicitly requested). Stop when the predicate holds or only marginal ideas remain. Surface a real dead end with `blocked`. Do not spin.

## Multi-day resilience

- **Fresh workers.** Launch a fresh isolated worker per wave, fix round, retry or rung. Pass the original brief, later directives, the prior worker's report, and the branch or head SHA. Resume a worker only when costly uncommitted state or a live process cannot move safely.
- **Durable checkpoints.** Checkpoint locally unless authorized to push. Update the living plan in place with Stage 2's rich HTML/UI layout (`design` delegation when another model drives), keeping the wave graph, exit predicate, active worker ids/branches, merged SHAs, decisions, open rungs and issue links.
- **Side-effect audit.** Judge workers by commits, pushes, PR updates and proof artifacts, not by status text. Replace a silently stuck or errored worker at once. Watch concrete events (CI, merges, worker exits). Do not add Main-thread heartbeats.
- **Durable Workflows.** Use `~/.t3/workflows/*.ts` (`T3.ask(...)` only at hard gates) for repeatable unattended runs.
- **Stacked merge.** Follow `full-send`'s stacked merge and per-layer proof rules.
- **Rebase** only for conflicts, overlapping files or strict branch protection. Serialize colliding work.
- **Mid-run discoveries.** Fix reversible supporting blockers (broken scripts, flaky verifiers, drift) in small PRs, then resume.

## Attack the Premise

If 2 attempts sharing one premise fail the same gate, stop patching symptoms.

1. Write down the hidden premise and test it directly via Lane A `refutation` ([swarm](../../swarm/references/orchestrator.md)) on the real system (`council` only if requested).
2. If still stuck, run Lane B `hard-bug-bon` (`<=4` writers, 0 metered) with `wave.mjs select` and the Dedicated Merge Model.
3. Log the premise and test in the living plan. Do not wake Main.

## Strict autonomy boundary

Never block on reversible engineering, design or sequencing calls. Choose the strongest option, log it in the plan, ship, and let the user course-correct.

Hard-pause only on the 4 `full-send` user gates ([full-send](../../full-send/SKILL.md)), with one `needs_user` wake and one clear ask. Follow `prove`'s refusal/stop rules; never bypass branch protection.

## Proof gate

Follow [prove](../../prove/SKILL.md)'s Gate on the integrated PR before merge. Never disable a check or loosen a budget or gate without fresh independent verification and a logged reason in the plan.

## Stop, abort and pickup

Pause only on an explicit user stop or a hard gate. Never pause on "keep going" or "don't stop".

- **`pause safely`:** finish or back out the current atomic step at a safe point without calling `task_cancel` on active workers (unlike `hard abort`). Make no new feature, PR, push or deploy writes. Save uncommitted work in a `wip:` commit on its local branch and note a broken tree in the body. Write a resume note in the living plan (`update_plan`) with the current wave or rung, verified and pending items, active branches and PRs, and the exact first action on resume. End with 1 concise `blocked` or `done` report to Main. Do not settle the Main thread.
- **`hard abort`:** call `task_cancel` on every active child and `wave.mjs close --status cancelled` on open leases. Make zero repo writes. End with 1 concise `blocked` or `done` report.
- **Pickup:** read the living plan, any issues, `git log`, branches and open PRs first. Treat the durable trail as authoritative. Verify inherited claims against the real artifact. Resume at the exact next wave or rung.
