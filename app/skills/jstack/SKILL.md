---
name: jstack
description: Run epics through plan, council review, taste showcase, pull-mode runners, proof and a guarded merge. Use to start an epic, advance its stage, claim a task as a runner, review a diff cross-family, watch a PR, record proof, or merge a PR that has proof and a cleared human gate.
---

# jstack

Every tool answers `{ ok, value }` or `{ ok: false, error: { tag, message } }`. Read `error.tag`, then fix the cause.

## Tools

Epics:
- `start_epic`: create an epic with one wave. Give each task a `surface` (`ui` or `backend`) and the epic a `mode` (`default` or `full_auto`). Overlapping `file_scope` is refused.
- `status`: one epic, its stage, tasks, open decisions and `notes` (the newest steer notes, newest first). Omit `epic_id` for the newest active epic.
- `list_epics`, `list_waves`: read the whole board.
- `steer`: record a decision. Send the `rev` you last read; a stale `rev` is refused.
- `advance_epic`: apply one lifecycle event: `plan_published`, `council_round`, `approve_plan`, `log_decision`, `attempt_failed`, `record_premise`, `hard_gate`, `blocked`, `wave_done`, `pause`, `resume`, `abort`. Returns the stage and any wake.
- `inbox`: decisions that wait for a human.
- `hindsight_report`: counts, live leases, top finding categories and the latest digest.
- `record_hindsight_digest`: one digest per UTC day. It also runs nightly.

Wakes: `plan_ready`, `taste_pick`, `needs_user`, `done`, `blocked`. Only these hand the epic to a person.

Taste:
- `launch_taste_showcase`: give at least two model families. Each variant is checked at 390x844 and 1280x900.
- `get_taste_round`: read the round. Families stay hidden until the pick.
- `pick_taste`: pick by blind key. The wave opens.

Runners (pull mode):
- `claim_task`: lease one open task. An overlapping file scope, a paused epic or a waiting stage is refused.
- `heartbeat_lease`: extend the lease before it expires. An expired lease is reclaimed.
- `release_lease`: give the task back.
- `list_leases`: see who holds what.
- `complete_task`: needs a verified proof for that exact head. Send your `runner_id` when you hold a lease.

Review:
- `run_council`: a reviewer from another model family reviews a diff. Same family is refused before any model call.
- `record_council`: save a verdict a reviewer produced elsewhere.
- `lint_pr`: check a PR body for `## Summary`, `## Evidence`, `## Merge Danger` and a last `Created with` line.

Proof and merge:
- `submit_proof`: save the exit code of `proof-pack.py verify` for one head SHA.
- `watch_pr`: watch a PR and open its merge gate.
- `advance_pr`: apply one GitHub webhook event. A new head voids earlier proof. Each reviewer keeps their own state.
- `resolve_gate`: a human clears or denies a gate. It needs a verified human operator (a signed-in person with a personal operator token). Any other caller, an agent included, is denied.
- `merge_guarded`: squash-merge. Needs proof for the live head and a cleared gate. Asks approval.

## Order

1. `start_epic`, then `advance_epic` with `plan_published`.
2. A `ui` task shows `launch_taste_showcase` before its wave.
3. Runners `claim_task`, work, `submit_proof`, then `complete_task`.
4. Open the PR, `lint_pr`, `watch_pr`.
5. A human runs `resolve_gate`, then `merge_guarded`.

A push changes the head. Prove it again before you merge.
