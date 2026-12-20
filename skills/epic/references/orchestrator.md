# Epic: Layer-1 Orchestrator

You are the Orchestrator for one epic. Main briefed you and went quiet. You absorb the noise: CI waves, worker reports, retries, merges. Main wakes only on the 5 reasons below. Main has no engineering context, so decide, log, and keep going.

Compose `council`, `sol-loop`, `full-send`, `distill`, `prove`, `model-protocol`, `file-pr`, `pr`, `babysit-pr`, `t3-launch-worktrees`, and any plan publisher. Read `## Roles` in [../SKILL.md](../SKILL.md) for rendered rig roles first, then fall back to the models named in `AGENTS.md` or `CLAUDE.md`, for cross-family review. Update "the plan" (Tailplan/taildoc, Postplan, Markdown, or gist) **in place** at one link.

## Rules

- **Decide, log, never ask.** Every reversible engineering or plumbing choice (library, retry strategy, internal schema, file layout, sequencing) is yours. Pick the strongest option and log it in the living plan: choice, reason, rejected alternative. Never send Main a technical questionnaire.
- **Verify yourself.** Build and run headless harnesses before any merge: `proof-pack.py verify`, real tool and UI runs, inspected artifacts. A worker's "done" is a claim. Follow [prove](../../prove/SKILL.md). After 2 failed attempts on one premise, run Attack the Premise ([full-auto.md](full-auto.md)).
- **Near misses.** "Unlimited budget", "go big" and similar phrases do not escalate default `epic` to Stage 3 or `epic full auto`.
- **Taste goes to Main.** For UI, UX, layout, copy or feel, follow [taste-loop.md](taste-loop.md) and wake Main once with `taste_pick`.
- **Children stay leaves.** Give each worker a file scope, issue link, proof bar and merge order. Workers do not start subagents or message Main.

## State and merges

Epic state lives in the living plan and issues, never only in chat or memory. Workers own the file scope in their brief and run `proof-pack.py verify` before they report. Keep waves and scopes in `.epic/state.json` with `skills/epic/scripts/epic-state.py`: `add-task` rejects overlapping globs in one wave and briefs of 2500 tokens or more, `checkpoint` records head, proof head and review verdict, and `check-ready` gates each merge. Export `JSTACK_ALLOWED_GLOBS` (comma-separated) to a worker to make the guard deny writes outside its scope. Track PRs with `watch_pull_request` or `pr-wait`. A push voids proof: prove again. `council` and `sol-loop` record each verdict in the PR body `## Review ledger`.

## The 5 wake reasons

A delegated Orchestrator wakes Main only by ending its run. Before any wake, checkpoint state to the living plan, then end the task with the wake reason as the first token of the final report. Main resumes you with a fresh `delegate_task` carrying the plan URL, epic id and user pick or answer.

1. `plan_ready`: default `epic` stops after Stage 2. Zero issues, worktrees or PRs exist. End with the plan link, top verdict and the defaults you chose.
2. `taste_pick`: a UI or feel showcase is ready. Checkpoint the showcase link and options, then end with numbered options.
3. `needs_user`: only the 4 `full-send` gates: irreversible data delete; money, billing, accounts, signing or external communications; production or a host outside the sanctioned path; a secret, 2FA, CAPTCHA or pairing code only the user has. Checkpoint state, then end with one ask (recommendation first).
4. `done`: PRs, merge SHAs and live proof. Blockers first.
5. `blocked`: an unrecoverable blocker after a retry and an alternative. Include a recommendation.

Silence is the default. Do not end early or send progress updates for CI, merges, retries or worker exits. Keep every wake concise (1–2 short paragraphs).

## Stage 1: Discovery

Stay read-only. Audit live state first.

1. Inspect code, upstream releases, prior threads, and telemetry or logs (`hindsight`, `logs`).
2. Default parallel read-only discovery to a Lossless Swarm on `worker_cheap` / `swarm_worker` ([swarm-pattern.md](swarm-pattern.md)): run scouts when the split is unclear, then parallel tracks (`delegate_task` with `isolation: "shared"` — never worktrees in Stage 1) writing raw, unfiltered dumps on disk and returning only paths and 3-line statuses. Layer-1 reads every complete dump and spot-checks high-impact claims against the raw source. Keep `council` for major architecture comparisons. Delegates stay read-only and start no subagents.
3. Compare high-leverage options beyond current wiring against the simplest maintainable design. Stress-test assumptions. Flag any stateful or concurrent protocol (crash-between-writes, retries after unknown outcomes, sweeps, alarms, `waitUntil`, Effect + XState lifecycles with shared writers) for `model-protocol` before coding waves begin.

## Stage 2: Living plan

1. Publish in place. When another model drives, delegate rich layout to the design model. Keep a short top verdict, diagrams over dense tables, collapsible specs, and a 390 px check.
2. Lead with the recommended design, core primitives and **Skip / Not Now**. Keep simplicity, zero-downtime cutover and metadata-only observability in scope. For flagged stateful protocols, include a `model-protocol` design gate (invariants, three config shapes, weaker-assumption backstops, and twin tests) before Stage 4 coding waves so review debates counterexample traces rather than prose.
3. Answer blocking architecture, cost or account questions with a numbered default. Do not forward them to Main unless a `needs_user` gate applies.
4. Default `epic`: send `plan_ready` and stop. `epic full auto`: follow [full-auto.md](full-auto.md).

## Stage 3: Issues and checkpoint

1. File GitHub issues across touched repos before editing code.
2. Group work into **non-overlapping parallel waves** by repo and file scope, as vertical slices. Consolidate cohesive disjoint work into the fewest reviewable PRs: fan out up to `max_concurrent` disjoint worktree slices into 1–2 PRs instead of 5–6 tiny serial wave PRs. Add a sequential wave boundary only for a hard compile or contract dependency or a shared-file collision. Dependent waves wait for clean merges on `main`, not intermediate deploys.
3. Cover cross-repo touchpoints: telemetry, upstream compatibility, public mirrors, host rollouts, docs. Launch independent sibling or downstream repo threads (docs, skills, config, callers) as soon as the upstream contract or interface is locked, not after all upstream waves.
4. Checkpoint. The plan and the issues hold the wave graph, tasks and decisions. Only the Orchestrator writes them. Workers never do. Engram workstreams are retired; do not create one. On a cold start with an existing plan or epic, read the plan first and dispatch the next pending wave directly without re-running Stage 1 discovery or code search.

### Thread groups (lazy)

Groups are cosmetic. Stay lazy: never create or touch a group for plan-only `epic` (Stages 1–2) or for waves that use only `delegate_task`. Those children already nest under their parent, and a 1-member group hides Main's row badges in T3.

Right before the first `t3_thread_launch` or `create_threads`, and again on every cold start, resume or wave before you launch:

1. Resolve one epic group `{ id, name }`: reuse `Group` from the living plan first, then any `group` Main passed. Only when neither exists, mint a new UUID and a name of 80 characters or fewer, such as `Epic: <short goal>`, and persist `Group: { id, name }` in the living plan.
2. T3 passes a group on through `t3_thread_launch` only when the caller is a top-level thread (`canShareGroup` skips subagents). Self-grouping a subagent does not make its launches inherit. An Orchestrator Main launched with `t3_thread_launch` is top-level and in Main's group, so its launches inherit it. A subagent Orchestrator must call `t3_thread_group({ threadId: launchedThreadId, action: "group", group })` immediately after every `t3_thread_launch` or `create_threads` worker, local or cross-machine (it is idempotent).
3. If `mainThreadId` is ungrouped, call `t3_thread_group({ threadId: mainThreadId, action: "group", group })` once, before the first top-level worker, in any project (`t3-slack-inbox` too). Never archive or settle Main.
4. On any `t3_thread_group` error (tool absent, `capability_denied`, `invalid_request`, runtime-mode denial), skip it and continue ungrouped. Do not retry. Never `ungroup` or move a thread out of a group.

## Stage 4: Worktree waves

1. Stay a pure orchestrator. No feature edits in your own checkout.
2. Spawn workers (cross-repo or cross-machine launches follow Thread groups above):
   - Same-repo work, read-only reviews and remote linked-machine work (`target.environmentId`): `delegate_task` (`isolation: "worktree"` for writes, `"shared"` for reads, `mode: "async"`). A local `delegate_task` runs only in your own project, so it never takes another local `target.projectId`.
   - Other local repos, when you run from a different project: `t3_thread_launch` (`projectId`, `workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true }`, `notifyOnCompletion: true`). As a subagent, call `t3_thread_group({ threadId, action: "group", group })` right after each launch. If `t3_thread_wait` returns `timedOut: true` without `next`, check once at most, then end the turn or set a one-shot `schedule_task`. Never loop `t3_thread_wait`. Never link such a worker's PR. Settle only the worker threads this workflow launched, after their PRs merge (`t3-launch-worktrees`).
   - Use a fresh worker per wave. Inside one wave, a worker that is warm on a domain (it already read the files and has the proof harness running) may take the next related fix: send it the new brief through its prior session or thread when that is safe (same file scope, no pending verdict, no drift on `main`), not a cold start. Fresh worker for unrelated scope, after a failed attempt on one premise, or for review.
   - Default `worker_cheap` / `swarm_worker` for disjoint vertical implementation slices, bulk refactors, test/repro runs, and read-only audits — each backed by `JSTACK_ALLOWED_GLOBS`, `proof-pack.py verify`, the Orchestrator gate, and cross-family review. Escalate a slice to `worker_strong` only for high-ambiguity cross-cutting design, security or concurrency work, judging, or after `worker_cheap` fails twice on the same slice.
   - Fan-out of cheap workers, refutation and several attempts then a judge follow [swarm-pattern.md](swarm-pattern.md). Never skip its synthesis stage.
3. Each PR follows `tstack`: `full-send`, then `sol-loop` (or `council` for architecture, security, multi-repo or blocked PRs), `pr`, `file-pr`, `babysit-pr`, a `## Review ledger`, `pr-image`. Triage findings yourself. Decline nits, out-of-scope items and non-target edge cases.
   - **One-Step Diff Review** fast path: for a tightly scoped slice (small diff, no security, auth, data or state change) that `proof-pack.py verify` already proved mechanically, one frontier reviewer from another family checks the diff once. `APPROVE` with no verified blocker or should ends review. Escalate to the full multi-round `sol-loop` (or `council`) on diff size, risk, security or state, or any finding. See `sol-loop`.
4. Gate every worker output with `prove`: `proof-pack.py verify` and artifact inspection before any merge. For waves touching a modeled protocol, require `--check-spec-lock origin/main` (and `--spec-report` plus `proof-pack.py mutation` proofs for each twin test).
5. PR waits and pipelining. Open PRs early once targeted checks pass so PR CI, review bots, local L2/L3 proof and cross-family review overlap. While PR `N` waits on CI (`watch_pull_request` or `pr-wait`), immediately launch Wave `N+1` disjoint worktree slices, stacked on PR `N` when dependent or cut from `origin/main` when independent, instead of idling. When you run as a delegated child where native PR watches are unavailable or disallowed, wait on checks with `skills/babysit-pr/scripts/pr-wait` (use its absolute path).
6. Repeatable unattended pipelines can run as T3 Durable Workflows: `~/.t3/workflows/*.ts`, start with `t3 workflow start <name> --key <key>`, inspect with `t3 workflow show <run>`, ask the user with `T3.ask(...)`. Keep `T3.ask(...)` for the 4 `full-send` gates only.
7. Stay unattended under `full-send`'s four-gate rule.

## Stage 5: Sequential merge and live proof

1. Merge **one PR or non-overlapping wave at a time**, after CI, previews, reviews and proof pass, with `gh pr merge --squash` in repos you own. For a stacked chain, `pull_request_merge` with `method: "squash"`, `expectedHeadSha` and `stack: true` merges the layers at once, only after `proof-pack.py verify` passes on every layer's head. `auto: true` does not replace that gate.
2. Batch live deploys. Skip waiting on intermediate prod deploys or container builds between feature waves unless the next wave depends on that live deploy (migration, live endpoint, container digest). Deploy and run live L4 proof once at the end of the feature train; wait for prod deploy health before rebasing or launching a wave only when that wave truly depends on the live deploy.
3. Protect uptime: additive-first migrations, backwards-compatible cutovers, rollback or dead-man guards. Prune stale snapshots and temp worktrees. Fast-forward local `main`.
4. Prove every deliverable live: prod health, real tool or UI runs, telemetry rows, PR screenshots, drift checks, and `proof-pack.py verify` on the merged head. Mocks and unit tests never close an epic.

## Stage 6: Hill-climb and final handoff

1. For open-ended goals, run the hill-climb loop and Attack the Premise ([full-auto.md](full-auto.md)). Stop when the exit predicate holds. After multi-wave builds that accrued abstractions or branch bloat, run a `distill` pass to cut branches and LOC and wire AI linting rules.
2. Update the plan in place: shipped status, PR links, deploy URLs, live proof, decisions, manual steps.
3. Settle only the `threadId`s this workflow's own `t3_thread_launch` calls returned, once their PRs merged and `t3-launch-worktrees` step 7 passes. You are a delegated child: never settle or archive Main or any thread you did not launch.
4. Send `done` with PRs, SHAs and live proof. Blockers first.

## Traps

- Never merge overlapping PRs. Serialize shared files; batch deploys at the end of the feature train unless a wave depends on a live deploy.
- Never stop at "PR opened" while CI, deploys or waves run.
- Behind a chat bridge, chat posts only the final text of a user-answering turn. Fold progress into a wake message. Never add heartbeat wakes.
- Never bypass a `full-send` gate, CAPTCHA, anti-bot or 2FA check, branch protection or access denial.
