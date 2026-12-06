---
name: jstack
description: Run epics through plan, taste showcase, server-verified proof and a risk-tiered guarded merge, and keep hill-climb state. Use to start an epic, advance its stage, steer it, lint a PR body, submit a proof pack, clear a Tier-2 gate, merge a PR, or record a climb.
---

# jstack

Every tool answers `{ ok, value }` or `{ ok: false, error: { tag, message } }`. Read `error.tag`, then fix the cause.

## Tools

Epics:
- `start_epic`: create an epic with one wave. Give each task a `surface` (`ui` or `backend`) and the epic a `mode` (`default` or `full_auto`). Overlapping `file_scope` is refused. Optional `orchestrator_thread_id`, `main_thread_id` and `environment_id` tell jstack which T3 threads to wake.
- `status`: read the board. The `view` input picks the part: `epic` (default; stage, tasks, open decisions, newest steer `notes`), `all`, `epics`, `waves`, `inbox` (decisions that wait for a human), `taste` (the round; families stay hidden until the pick) or `pr` (`repo`, `pr_number`: tier, proof, checks, threads). Omit `epic_id` for the newest active epic.
- `steer`: record a decision. Send the `rev` you last read; a stale `rev` is refused.
- `advance_epic`: apply one lifecycle event: `plan_published`, `council_round`, `approve_plan`, `log_decision`, `attempt_failed`, `record_premise`, `hard_gate`, `blocked`, `wave_done`, `pause`, `resume`, `abort`. Returns the stage and any wake. It takes the same optional thread ids as `start_epic`.

Wakes: `plan_ready`, `taste_pick`, `needs_user`, `done`, `blocked`. Only these hand the epic to a person.

Taste:
- `launch_taste_showcase`: give at least two model families. Each variant is checked at 390x844 and 1280x900.
- `pick_taste`: pick by blind key. The wave opens. Read the round with `status` and `view: "taste"`.

Proof and merge:
- `lint_pr`: check a PR body for `## Summary`, `## Evidence`, `## Merge Danger` and a last `Created with` line.
- `submit_proof`: send the whole proof packet (`pack_json`) and its step logs (`artifacts`) for the live head. The server recomputes every SHA-256, the step heads and the level. A packet for any other head is refused.
- `merge_guarded`: squash-merge. The server classifies the PR into a risk tier. Tier 0 and 1 merge on a verified proof for the live head and green required checks. Tier 2 (protected paths, an unknown repo, a failed lint) opens a gate and waits for a human. A strict repo that is behind its base is updated first. Open review threads block where the repo asks for it.
- `resolve_gate`: a human clears or denies a gate. It is bound to one PR and head. It needs a verified human operator (a signed-in person with a personal operator token). Any other caller, an agent included, is denied. `allow_without_proof` clears a head that has no proof pack; the override is audited.

Hill climb (state for the `hill-climb` skill; the engine stays in `climb.py`):
- `start_climb`: open a climb with a charter hash, a goal, a locked metric (`metric_direction` `maximize` or `minimize`), a `mode` (`ratchet`, `pareto_island`, `two_timescale`) and a `budget_rungs` cap.
- `record_rung`: save one rung (`lane` `structural`, `systems`, `simplification` or `crossover`; `outcome` `kept`, `reverted` or `infra_error`). `infra_error` never counts. The answer carries the stall level and whether a holdout or a simplify rung is due. The rung that reaches the budget stops the climb (`budget_cap`); later rungs are refused.
- `select_frontier`: pick parent rungs from the Pareto frontier. Also names the lane to try next. Read only.
- `trigger_holdout`: record a sealed holdout check for one rung. A dev gain with a holdout loss beyond `goodhart_threshold` raises a Goodhart alert.
- `climb_status`: one climb with its score trail, budget, stall level, lane keep rates and latest holdout. Omit `climb_id` for the newest active climb.

## Order

1. `start_epic`, then `advance_epic` with `plan_published`.
2. A `ui` task shows `launch_taste_showcase` before its wave.
3. Open the PR, then `lint_pr`.
4. Run `proof-pack.py verify` and send the packet with `submit_proof`.
5. `merge_guarded`. On Tier 2 a human runs `resolve_gate`, and the merge follows.

A push changes the head. Prove it again before you merge.
