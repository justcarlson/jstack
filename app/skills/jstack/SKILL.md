---
name: jstack
description: Run epics through council review, proof and a guarded merge. Use to start an epic, review a diff cross-family, watch a PR, record proof, or merge a PR that has proof and a cleared human gate.
---

# jstack

Every tool answers `{ ok, value }` or `{ ok: false, error: { tag, message } }`. Read `error.tag`, then fix the cause.

## Tools

Epics:
- `start_epic`: create an epic with one wave of tasks. Overlapping `file_scope` is refused.
- `steer`: record a decision. Send the `rev` you last read; a stale `rev` is refused.
- `epic_status`: one epic, its tasks, open decisions.
- `inbox`: decisions that wait for a human.
- `report`: counts of epics, tasks, findings and verified proofs.

Review:
- `run_council`: a reviewer from another model family reviews a diff. Same family is refused before any model call. Findings go to the ledger.
- `record_council`: save a verdict a reviewer produced elsewhere.
- `lint_pr`: check a PR body for `## Summary`, `## Evidence`, `## Merge Danger` and a last `Created with` line.

Proof and merge:
- `submit_proof`: save the exit code of `proof-pack.py verify` for one head SHA.
- `complete_task`: mark a task done. Needs a verified proof for that exact head.
- `watch_pr`: watch a PR and open its merge gate.
- `advance_pr`: apply one GitHub webhook event. A new head voids earlier proof.
- `resolve_gate`: a human clears or denies a gate. Asks approval.
- `merge_guarded`: squash-merge. Needs proof for the live head and a cleared gate for this task. Asks approval.

## Order

1. `start_epic`, then work each task.
2. `run_council` on the diff; fix findings.
3. Prove the head, then `submit_proof`.
4. Open the PR, `lint_pr`, `watch_pr`.
5. A human runs `resolve_gate`, then `merge_guarded`.

A push changes the head. Prove it again before you merge.
