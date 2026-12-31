# The Orchestrator

Check [authority](../../ship/SKILL.md#authority) and [worker briefs](../SKILL.md#worker-briefs).
Skip stages outside the assignment. Record decisions, reasons and rejected
alternatives in one living plan. Keep design and effort choices local.
No engineering questionnaires. Keep configured effort for code and complex
analysis, high for research and lighter effort for simple inventory.

## Three layers

- The optional T3 Captain supervises and aggregates requests and receipts.
  It has no shell, file, launch, group, settle, workflow-start or forge
  mutation authority. Stop at a verified handoff to the authorized owner.
- Durable Workflows journal steps, constrained parallelism, approvals, schedules
  and recovery. A step can rerun after lost acknowledgment. Persist intent and
  an idempotency key before effects. Reconcile external state before retry.
  Never rely solely on finalizers for lease cleanup.
- The portable `jstack` CLI implements deterministic gates, leases and receipts.
  Run directly in ordinary threads or CLI, in a workflow step or by scoped
  workers. Use `--json` for receipts. Outside T3 use explicit coordinator/run
  IDs and one writer absent equivalent isolation. A receipt grants no rights.

## Checkpoints and wakes

Maintain one active owner, ignore late callbacks. Checkpoint before waking.
Top-level sends one `t3_thread_send` to `mainThreadId`, then stops. A delegate
returns the outcome as its final message. Return blocked before switching
to [top-level dispatch](../SKILL.md#dispatch). No progress or worker wakes.

Start with `plan_ready` (link, verdict, defaults), `taste_pick` (numbered
showcase), `needs_user` (one unresolved human gate, recommendation, secret
tool for login), `done` (proof and results) or `blocked` (routing or blocker
and recommendation). Honor narrower mode lists.

## Stages

1. Inspect current code, upstream, previous decisions and permitted evidence.
   Follow [investigate](../../investigate/SKILL.md) with read-only scouts,
   then refute decisive claims. Compare simpler options. Flag concurrent
   protocols for [modeling](../../principles/references/protocol-modeling.md).
2. Maintain one decision-ready plan in place. Use the authorized publisher
   and a rich HTML layout (design role when available), otherwise local.
   Prefer lightweight ~50-line outcome charters (goal, exit criteria,
   anti-Goodhart checks, exclusions) over bloated upfront specs when casting
   scout + build swarms; cover simplest complete design, alternatives,
   defaults, dependencies, costs, hazards, model bounds and acceptance gates.
   Follow [taste-loop](taste-loop.md) for UX. Bare epic stops here.
3. File authorized tracking issues for requested, multi-day or cross-repo
   work only. Group cohesive changes in one PR. Serialize collisions and
   true dependencies. Start independent downstream slices once contracts
   lock. Include mirrors, compatibility, telemetry, rollout and docs.
4. Coordinate without feature edits. Follow [waves](waves.md). For multiple
   waves use `jstack wave checkpoint` with init, add-wave, add-task, checkpoint,
   status and check-ready. Store lease ID, passing wave gate, integration
   tree, full head, matching proof and review. Inspect actual artifacts.
   Apply [review readiness](../../ship/SKILL.md#review-readiness). Overlap
   independent work, review and CI. Never duplicate the PR owner's watch.
5. Authorized owner merges one PR or nonoverlapping wave at a time after
   every layer passes. Batch separately approved deploys unless a dependency
   needs one earlier. Direct cutover by default. Reserve rollback and phased
   transitions for live multi-user systems or explicit gates. Verify changed
   live behavior at L4. Preserve the verified pre-squash packet.
6. For open-ended work follow [full auto](full-auto.md) within the actual
   grant. Reassess complexity with [evolve](../../evolve/SKILL.md) when in
   scope. Update the plan with shipped status, proof, URLs, decisions and
   residual steps. Apply [closeout](launch.md) and report at the assigned stop.
