---
name: orchestrate
description: Route epic, ship epic, epic full auto, swarm, hill-climb and T3 worktree launches. Use proactively for non-trivial research, audits, multi-track builds, multi-hypothesis debugging or multi-repo work. Preserve plan and handoff stops.
---

# Coordinate one goal

## Routing

Apply [authority](../ship/SKILL.md#authority) and Full stop across every stage.
Resolve `ship epic` before generic ship. Cost, effort and fan-out never expand grants.

- Bare `epic GOAL` runs discovery and planning only. Stop at `plan_ready`.
  No issues, worktrees, feature edits or PRs.
- `ship epic [PLAN]` or approval of the active plan resumes stages 3–6 within scope.
- `epic full auto`, `full-auto epic` or explicit unattended delivery self-checks
  the plan and proceeds through authorized delivery without a plan pause.
  Read [full auto](references/full-auto.md). Full send alone stays single-PR.
- Bare `swarm`, `/swarm`, swarm mode or run a swarm runs through synthesis,
  proof and handoff. `swarm plan` stops at `plan_ready` for approval.
- `hill-climb` locks a measurable charter. See [climb](#hill-climb).
- Without a keyword proactively route non-trivial research, multi-file audits,
  multi-angle exploration, multi-track implementation, multi-hypothesis
  debugging, hill-climbs, multi-repo work, 3+ parallel threads or 2+ waves into
  swarms, preserving the user's requested outcome. Council requires explicit
  request.

## Dispatch

Main owns user intent and taste. Brief one async Orchestrator, no history dump.
Pass mode, goal, scope, rights, links, plan, steer and rendered roles.
Use `swarm_orchestrator`, then `lead`, then inherit. For execution, writes or
unattended runs, read Main's id, group and pin from `t3_thread_list`. Pin
unpinned Main except in `t3-slack-inbox`. Track who pinned it.

Plan or same-project nested work uses `delegate_task`. Linked-machine work
uses its `environmentId`. Unless new threads are explicitly banned, top-level
callers launch cross-repo or top-level waves directly via `t3_thread_launch`
in the target/hub project: root strategy, `notifyOnCompletion: false`,
explicit wakes to `mainThreadId`. See [T3 launch](references/launch.md) for
verified `baseRef`, lazy `t3_thread_group`, uncertain launches and closeout.

Main ends the turn after dispatch. No polling, discovery, editing, synthesis,
grouping, watching, heartbeats or PR/issue writes. Answer side questions from
known state. Read the plan quietly for status. Resume a launched Orchestrator
in place. Before replacing a delegate, `task_cancel` even after completion and
confirm stopped. Pass checkpoint and user steer. Never run two for one goal.

## Worker briefs

Start write briefs with `User=merge Stop=pr Limits=no deploys` adjusted to actual
rights. Use diff for local work, pr for feature push and PR, merge only for
an authorized top-level owner after gates. Include explicit exceptions, verified
base, scope, exclusions, proof bar, issue, order and owner. Return conflicts.
Leaves stay in scope, no subagents, messages to Main, merge, watch tool or
settlement. Return evidence cards or patches, test logs and full head receipts.

## Orchestrator

Follow [stages and wakes](references/orchestrator.md) and [wave gates](references/waves.md).
Lane A read-only scour defaults to metered DeepSeek scouts (<=40); Lane B <=12
isolated worktree writers (metered DeepSeek primary, flat-rate `@helium`
overflow). Burst on green pace (<=1.00x), throttle to 12 seats + spill to
`@helium` on yellow (1.00–1.10x), and route to `@helium` on red (>1.10x) or
daily cap. Use separate cross-family merge judgment for competitors. For visible
work run the [taste-loop](references/taste-loop.md). Apply
[review readiness](../ship/SKILL.md#review-readiness) and
[project goals](../project-goals/SKILL.md) on the integrated head.

Epic wakes only on plan_ready, taste_pick, needs_user, done or blocked.
Swarm omits taste_pick. Relay decisions once. Unpin only Main you pinned on
terminal closeout. Never settle Main. Forward pause or abort immediately.

## Hill-climb

Read [charter](references/charter.md), [search](references/search-topologies.md),
[statistics](references/eval-statistics.md) and [integrity](references/anti-goodhart.md).
Main pins unattended runs. Wake only for charter_ready (skip in full auto),
goodhart_alert, budget_cap, done or blocked. No per-rung wakes.

Orchestrator locks `climb.toml` with `jstack wave climb init` before rung zero.
Keep `.climb/` and sealed holdout untracked and away from workers. Never edit
locked charter, evaluator or pins. Run preflight, scout/refute, fresh isolated
rungs with a bounded digest, pre-critic for medium/expensive work, gate0,
smoke, noninferiority SPRT, select, sealed holdout and separate cross-family
critic. Record kept, reverted or infra_error. Infrastructure failures never
count as stalls. Stop on budget or gaming. Prove graduation under ship gates.

## Roles

<!-- jstack:slot:roles -->
Stock defaults, no local roles. Use the harness model catalog and honor configured effort.
<!-- /jstack:slot:roles -->

`npx skills add` installs judgment only. Missing `node bin/jstack.mjs doctor`?
Report missing runtime and use `./install.sh` or the full Claude/Codex plugin.
