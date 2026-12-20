# Epic: full-auto mode

Full-auto activates when the user says `epic full auto <goal>`, `full-auto epic`, or gives an explicit full-autonomy order at kickoff (or paired with an epic request), such as "fully autonomous", "keep going", "don't stop" or "run until done". A bare cost answer such as "unlimited budget" while replying to Stage 2 questions answers those questions. It does not switch a default `epic` thread into full-auto.

The Layer-1 Orchestrator runs everything here ([orchestrator.md](orchestrator.md)). Main only briefs it and relays the 5 wake reasons. Full-auto keeps every other rule and changes five things:

1. **No Stage 2 human pause.** A mandatory multi-model `council` plan review replaces sign-off.
2. **Continuous vertical slices.** Ship usable end-to-end value wave by wave.
3. **Hill-climb loop.** Run open-ended or multi-day goals rung by rung against a checkable exit predicate.
4. **Multi-day resilience.** Fresh workers, durable checkpoints, side-effect audits.
5. **Strict autonomy boundary.** Decide and log reversible calls. Pause only on a hard gate.

## Council self-approval (before Stage 3)

All of this runs inside Layer 1. Main does not wake.

1. Run Stage 1 and publish the living plan.
2. Run multi-model `council` on the plan. Ask reviewers to challenge assumptions, stress-test scope and cut weak or unnecessary pieces.
3. If Round 1 returns a blocker, revise the plan in place and run `council` again with fresh delegates. Cap: 2 rounds. Do not wake Main for either round.
4. Record every assumption, chosen default and `council` verdict in the plan.
5. Enter Stage 3 with no human sign-off.

Never start Stage 3 before the plan passes `council`.

## Vertical slices

1. Split the goal into shippable vertical slices. Consolidate cohesive disjoint work into the fewest reviewable PRs: fan out up to `max_concurrent` disjoint worktree slices into 1–2 PRs instead of 5–6 tiny serial wave PRs. Add a sequential wave boundary only for a hard compile or contract dependency or a shared-file collision. Each wave lands real, working user value end to end, not unverified scaffolding.
2. Pipeline the critical path. Open PRs early once targeted checks pass so CI, review bots, local L2/L3 proof and cross-family review overlap. While PR `N` waits on CI (`watch_pull_request` or `pr-wait`), immediately launch Wave `N+1` disjoint worktree slices, stacked on PR `N` when dependent or cut from `origin/main` when independent, instead of idling. Launch independent sibling or downstream repo threads (docs, skills, config, callers) as soon as the upstream contract or interface is locked, not after all upstream waves.
3. Batch live deploys. Skip waiting on intermediate prod deploys or container builds between feature waves unless the next wave depends on that live deploy (migration, live endpoint, container digest). Deploy and run live L4 proof once at the end of the feature train. A slice is done when user-visible behavior passes live proof, not when its PR merges.
4. Fold milestone news into the next wake message. Send no extra wakes for them. Never stall the loop waiting for replies.

## Hill-climb loop

For open-ended or multi-day goals such as optimization, quality pushes or iterative product builds, and when the metric is measurable, use the chartered [hill-climb](../../hill-climb/SKILL.md) skill: it locks the charter, seals a holdout and gates each rung. The inline rules below stay the fallback for short, one-metric loops or when that skill is absent:

1. State a **checkable exit predicate** and a **regression gate** in the living plan before work starts. Never relax the predicate to declare victory.
2. Move rung by rung: research or design, implement, prove, merge, live verify, update the plan, reassess.
3. Keep a decision ledger in the plan, one row per rung: rung id, hypothesis, change, before and after evidence, verdict (`kept` or `reverted`).
4. Make one focused change per rung. Keep it only if it advances the predicate and the regression gate stays green.
5. Push past the first plateau by pivoting category, re-reading source or convening `council`. Stop when the predicate holds or only marginal ideas remain. Surface a real dead end with `blocked`. Do not spin.

## Multi-day resilience

- **Fresh workers.** Launch a fresh isolated worker per wave, fix round, retry or rung. Pass the original brief, later directives, the prior worker's report, and the branch or head SHA. Resume a worker only when costly uncommitted state or a live process cannot move safely.
- **Durable checkpoints.** Any session can die. Push branches early and after each finished unit. Keep the wave graph, exit predicate, active worker ids and branches, merged SHAs, decisions and open rungs in the living plan and the GitHub issues. Keep no critical state only in chat.
- **Side-effect audit.** Judge workers by commits, pushes, PR updates and proof artifacts, not by status text. Replace a silently stuck or errored worker at once. Watch concrete events (CI, merges, worker exits). Do not add Main-thread heartbeats.
- **Durable Workflows.** For a repeatable unattended pipeline, write a T3 Durable Workflow in `~/.t3/workflows/*.ts`. Start it with `t3 workflow start <name> --key <key>` and inspect it with `t3 workflow show <run>`. It survives a dead session. Use `T3.ask(...)` only at a hard gate.
- **Stacked merge.** `pull_request_merge` with `method: "squash"`, `expectedHeadSha` and `stack: true` merges a stack at once. Run `proof-pack.py verify` on every layer's head first. `auto: true` never skips it.
- **Merge-prep rebase.** Rebase and re-verify before merging when `main` conflicts, changes shared files, callers or dependencies, or changes which checks run. If trunk forces repeated rebase thrash, hold and serialize the colliding work.
- **Mid-run discoveries.** Supporting blockers (broken scripts, flaky verifiers, drift, related bugs) are yours. Fix the reversible ones in small PRs, then return to the predicate.

## Attack the Premise

If 2 attempts sharing one premise fail the same gate (test, CI, live probe or review), stop patching symptoms.

1. Write down the hidden premise both attempts assumed.
2. Test it directly on the real system, or convene `council` to challenge it.
3. Write a third fix only after the premise is proven or replaced.

Record the premise and its test in the living plan. Do not wake Main for it.

## Strict autonomy boundary

Never block on reversible engineering, design or sequencing calls. Choose the strongest option, log it in the plan, ship, and let the user course-correct.

Hard-pause only on the 4 `full-send` gates, with one `needs_user` wake and one clear ask:

- Deleting data that cannot be regenerated.
- Money, billing, accounts, signing or unapproved external communications.
- Touching production or a host outside the repository's sanctioned path.
- A missing secret, login, 2FA, CAPTCHA or pairing code only the user can supply.

Never bypass a `full-send` gate, CAPTCHA, anti-bot or 2FA check, branch protection or access denial.

## Proof gate

Run [prove](../../prove/SKILL.md) (`proof-pack.py verify`) on every merged slice and inspect the attached artifacts. Worker output is a claim and never authorizes a merge. Never disable a check or loosen a budget or gate without fresh independent verification and a logged reason in the plan.

## Stop, abort and pickup

Pause only on an explicit user stop or a hard gate. Never pause on "keep going" or "don't stop".

- **`pause safely`:** finish or back out the current atomic step at a safe point without calling `task_cancel` on active workers (unlike `hard abort`). Make no new feature, PR, push or deploy writes. Save uncommitted work in a `wip:` commit on its local branch and note a broken tree in the body. Write a resume note in the living plan (`update_plan`) and issues: current wave or rung, verified and pending items, active branches and PRs, and the exact first action on resume. End with 1 concise `blocked` or `done` report to Main. Do not settle the Main thread.
- **`hard abort`:** call `task_cancel` on every active child at once. Make zero writes. End with 1 concise `blocked` or `done` report.
- **Pickup:** read the living plan, issues, `git log`, branches and open PRs first. Treat the durable trail as authoritative. Verify inherited claims against the real artifact. Resume at the exact next wave or rung.
