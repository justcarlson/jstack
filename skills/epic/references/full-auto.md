# Epic: FULL AUTO mode

FULL AUTO activates when the user says `epic full auto <goal>`, `full-auto epic`, or gives an explicit full-autonomy directive at kickoff (or paired with an epic request) such as `"fully autonomous"`, `"keep going"`, `"don't stop"`, or `"run until done"`. A bare cost answer like `"unlimited budget"` while replying to Stage 2 questions answers those questions without switching a default `epic` thread into FULL AUTO.

Default `epic` stops at Stage 2 for human sign-off. FULL AUTO keeps every other rule in [SKILL.md](../SKILL.md) and changes five things:

1. **No Stage 2 human pause:** mandatory multi-model `council` plan review replaces human sign-off.
2. **Continuous vertical slices:** ship usable end-to-end value wave by wave instead of holding for a big-bang cutover.
3. **Hill-climb loop:** run open-ended or multi-day goals rung by rung against a checkable exit predicate.
4. **Multi-day resilience:** use fresh workers per wave and fix round, durable checkpoints, and side-effect audits.
5. **Strict autonomy boundary:** decide and log reversible calls; hard-pause only on irreversible or external human gates.

## Council self-approval (Stage 2 gate)

1. Run Stage 1 discovery and publish the living Stage 2 plan artifact.
2. Convene multi-model `council` to review the plan with candor. Ask reviewers to challenge assumptions, stress-test scope, and cut weak or unnecessary pieces.
3. If `council` flags architectural flaws or scope bloat, revise the plan in place and re-run `council` once (cap: 2 rounds).
4. Record every assumption, chosen default, and `council` verdict in the plan.
5. Transition directly into Stage 3 without waiting for human sign-off.

Never start Stage 3 before the plan passes `council` review.

## Vertical slices and milestone updates

1. Decompose the goal into shippable vertical slices. Each wave must land real, working user value end to end rather than banking unverified scaffolding.
2. Verify each slice live before starting dependent slices. A slice is done when user-visible behavior passes live proof, not when its PR merges.
3. Behind a chat bridge, plain final text posts only in a turn answering a user message; background wake turns (CI, watches, merges) do not reach chat on their own. When a wave ships, send a short milestone update (what is live, links to the plan or PRs, and what runs next) via an explicit chat or progress hook if available, or fold it into the next user-answering turn. Stay quiet when idle, and never stall the loop waiting for replies.

## Hill-climb loop

Use this loop for open-ended or multi-day ambitious goals such as optimization, quality pushes, or iterative product builds.

1. State a **checkable exit predicate** and a **regression gate** upfront in the living plan (for example: benchmark target, passing live scenarios, zero open issues). Never relax the predicate to declare victory.
2. Progress rung by rung:
   `research/design -> implement -> prove -> merge -> live verify -> update living plan -> reassess next rung`
3. Maintain a durable **decision ledger** in the living plan with one row per rung: rung ID, hypothesis, change, before/after evidence, and verdict (`kept` or `reverted`).
4. Make one focused change per rung. Keep a change only when it advances the predicate and the regression gate stays green; revert tweaks that do not help or regress behavior.
5. Push past the first plateau by pivoting category, re-reading source, or convening `council`. Stop when the predicate is met or only marginal ideas remain. Surface a genuine dead end rather than spinning.

## Multi-day resilience

### Fresh workers by default

Launch a fresh isolated worktree worker for each wave, fix round, retry, or rung. Pass the original brief, later directives, the prior worker's report, and the branch or head SHA. Resume an existing worker only when costly uncommitted state or a live process cannot be moved safely.

### Durable checkpoints

Assume any worker or orchestrator session can die.

- Push branches early and after each finished unit.
- Store operational state in the living plan and GitHub issues: wave dependency graph, exit predicate, active worker IDs and branches, merged SHAs, decisions made, and open rungs.
- Keep zero critical state only in chat memory.

### Heartbeat audit and side-effect checks

Watch concrete events (CI completion, merges, worker exits) and pair them with a periodic heartbeat fallback. Judge active workers by side effects (commits, pushes, PR updates, proof artifacts), ignoring reassuring status text. Replace silently stuck or errored workers immediately.

### Smart merge-prep rebase

Avoid endless rebase loops on busy repositories. Before merging, rebase and re-verify when `main` conflicts, changes shared files, callers, or dependencies, or alters which checks run. If trunk forces repeated rebase thrash, hold and serialize the colliding work.

### Mid-run discoveries

Supporting blockers found mid-run (broken scripts, flaky verifiers, drift, related bugs) belong to the orchestrator. Fix reversible ones in their own small PRs rather than parking them for the human, then return to the main predicate.

## Attack the Premise circuit breaker

If 2 attempts sharing the same premise fail the same gate (test, CI, live probe, or review), stop patching symptoms.

1. Write down the hidden premise both attempts assumed.
2. Test that premise directly on the real system, or convene `council` to challenge it.
3. Write a third fix only after the premise is proven or replaced.

## Strict autonomy boundary

Never block on reversible engineering, design, or sequencing calls. Choose the strongest option, log the decision in the plan, ship, and let the user course-correct.

Hard-pause only on irreversible or external human gates (`full-send`'s four-gate rule):

- Deleting data that cannot be regenerated.
- Money, billing, accounts, signing, or unapproved external communications.
- Touching production or a host outside the repository's sanctioned path.
- Missing secrets, logins, or approvals only the user can supply.

Never bypass a `full-send` gate, CAPTCHA, anti-bot or 2FA check, branch protection, or access denial. If the user sends a stop command, halt all feature, PR, and deploy writes immediately and follow **Pause safely** below (or take zero writes at all if the user asks for a hard abort).

## Mandatory proof gate

Enforce [prove](../../prove/SKILL.md) (`proof-pack.py verify`) on every merged slice and inspect attached artifacts. Worker output is a claim and never authorizes a merge on its own. Never disable a check or loosen a budget or gate without fresh independent verification and a logged justification in the plan.

## Pause safely and session pickup

### Pause safely

Pause only on an explicit user stop or a hard gate. Never pause on `"keep going"` or `"don't stop"`.

1. Stop at a safe boundary: finish or back out the current atomic step and cancel nested workers.
2. Make no feature, PR, push, or deploy writes (on an explicit hard abort, skip steps 3–4 as well and make zero writes).
3. Save uncommitted work in a clear `wip:` commit on its local branch, noting in the commit body if the tree is broken.
4. Update the living plan and GitHub issues with a concise resume note: current wave or rung, verified vs pending items, active branches and PRs, and the exact first action on resume.
5. Do not settle the orchestrator thread; unpin only if Stage 4 added the pin.

### Session pickup

When resuming a paused or multi-day run:

1. Read the living plan, GitHub issues, `git log`, branches, and open PRs first.
2. Reconstruct state and diff done vs pending. Treat the prior durable trail as authoritative input instead of redoing completed work.
3. Verify inherited claims against the real artifact before building on them.
4. Resume from the exact next wave or rung.
