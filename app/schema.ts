import { array, boolean, json, number, object, record, string } from "apps"
import { Schema } from "effect"

/** Tool input schemas, in the `apps` author vocabulary. */
export const StartEpicInput = object({
  title: string({ description: "Short epic title." }),
  goal: string({ description: "What done looks like for the whole epic." }),
  tasks: array(
    object({
      title: string({ description: "Task title." }),
      file_scope: array(string()).default([]),
      surface: string({ description: "ui or backend. A ui task needs a taste showcase before its wave." }).default("backend"),
    }),
  ),
  mode: string({ description: "default (plan only) or full_auto (council gate, then waves)." }).default("default"),
  orchestrator_thread_id: string({ description: "T3 thread that orchestrates this epic." }).optional(),
  main_thread_id: string({ description: "T3 thread of the human the epic reports to." }).optional(),
  environment_id: string({ description: "T3 environment that hosts those threads." }).optional(),
})

export const SteerInput = object({
  epic_id: string(),
  expected_rev: number({ description: "The epic rev you last read. A stale rev is refused." }),
  note: string({ description: "The steering decision, in one or two sentences." }),
})

export const LintPrInput = object({ body: string({ description: "The full PR body." }) })

/** All fields are optional, so `status({})` and `status({ epic_id })` keep working. */
export const StatusInput = object({
  epic_id: string({ description: "Epic id. Omit it to use the newest active epic." }).optional(),
  view: string({
    description:
      "epic (default), all, epics, waves, inbox, taste or pr. A view fills its own part of the answer; all fills every part it can.",
  }).optional(),
  round_id: string({ description: "Taste round id. Omit it for the epic's newest round." }).optional(),
  repo: string({ description: "owner/name, for the pr view." }).optional(),
  pr_number: number({ description: "PR number, for the pr view." }).optional(),
  head_sha: string({ description: "Expected head SHA, for the pr view. A different live head is reported, not hidden." }).optional(),
})

export const ProofArtifact = object({
  path: string({ description: "The packet's own path for this file (a step log or an artifact path)." }),
  encoding: string({ description: "utf8 (default) or base64." }).optional(),
  content: string({ description: "Inline bytes. Send either content or url." }).optional(),
  url: string({ description: "Or a commit-pinned pr-assets link in this repo." }).optional(),
})

export const SubmitProofInput = object({
  repo: string({ description: "owner/name." }),
  pr_number: number(),
  head_sha: string({ description: "The head SHA the packet proves. It must be the live head." }),
  task_id: string({ description: "The epic task this PR delivers, when there is one." }).optional(),
  pack_json: string({ description: "The proof packet (packet.json), as text." }),
  artifacts: array(ProofArtifact).default([]),
})

export const ResolveGateInput = object({
  decision_id: string(),
  outcome: string({ description: "cleared or denied." }),
  note: string().default(""),
  allow_without_proof: boolean({
    description: "Clear a head that has no proof pack (Dependabot, a hotfix). The override is audited and bound to this head.",
  }).default(false),
})

export const MergeGuardedInput = object({
  repo: string(),
  pr_number: number(),
  task_id: string({ description: "The epic task this PR delivers, when there is one." }).optional(),
  decision_id: string({ description: "A gate you already hold for this head." }).optional(),
})

export const AdvanceEpicInput = object({
  epic_id: string(),
  event: json(),
  orchestrator_thread_id: string().optional(),
  main_thread_id: string().optional(),
  environment_id: string().optional(),
})
export const LaunchTasteInput = object({
  epic_id: string(),
  brief: string({ description: "What the screen must feel like." }),
  models: array(string({ description: "Model id. Give at least two families." })),
  count: number({ description: "Variants to ask for in total." }).default(12),
})
export const PickTasteInput = object({
  epic_id: string(),
  round_id: string(),
  variant_key: string({ description: "The blind key of the variant you picked." }),
  steer: string({ description: "What to keep or change in the wave." }).default(""),
})

export const StartClimbInput = object({
  title: string({ description: "Short climb title." }),
  charter_hash: string({ description: "Hash of the locked charter." }),
  goal: string({ description: "What the climb optimizes." }),
  metric_name: string({ description: "Name of the primary dev metric." }),
  metric_direction: string({ description: "maximize or minimize." }),
  mode: string({ description: "ratchet, pareto_island or two_timescale." }).default("pareto_island"),
  budget_rungs: number({ description: "Positive integer. Reverted and kept rungs count; infra_error does not." }),
  holdout_cadence: number({ description: "Kept rungs between holdout checks." }).default(5),
  epic_id: string({ description: "Owning epic, when there is one." }).optional(),
})
export const RecordRungInput = object({
  climb_id: string(),
  lane: string({ description: "structural, systems, simplification or crossover." }),
  hypothesis: string(),
  dev_score: number(),
  dev_delta: number({ description: "Change of the dev score against the parent." }),
  outcome: string({ description: "kept, reverted or infra_error." }),
  parent_rung_id: string().optional(),
  commit_sha: string().optional(),
  secondary_metrics: record(number()).default({}),
  complexity_delta: number({ description: "Net complexity added; negative means simpler." }).default(0),
  reason: string().default(""),
})
export const SelectFrontierInput = object({
  climb_id: string(),
  count: number({ description: "Parents to pick." }).default(3),
  exploration: number({ description: "0..1 weight of under-explored parents." }).default(0.5),
})
export const TriggerHoldoutInput = object({
  climb_id: string(),
  rung_id: string(),
  dev_delta: number({ description: "Signed dev score delta, new minus baseline. The climb's metric_direction says which sign improves." }),
  holdout_delta: number({ description: "Signed holdout score delta, new minus baseline. The climb's metric_direction says which sign improves." }),
  goodhart_threshold: number({ description: "Largest tolerated relative gap." }).default(0.5),
  critic_verdict: string({ description: "pass or fail." }).default("pass"),
  notes: string().default(""),
})
export const ClimbStatusInput = object({
  climb_id: string({ description: "Climb id. Omit it to use the newest active climb." }).optional(),
})

/** Every tool answers with this plain-JSON envelope. No Effect type crosses the boundary. */
export const Envelope = object({
  ok: boolean(),
  value: json().optional(),
  error: object({ tag: string(), message: string() }).optional(),
})

/** Effect codecs for results. `runJson` encodes through them. */
export const StartEpicResult = Schema.Struct({
  epicId: Schema.String,
  waveId: Schema.String,
  taskIds: Schema.Array(Schema.String),
})

export const SteerResult = Schema.Struct({ epicId: Schema.String, rev: Schema.Number })

export const TaskView = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  prUrl: Schema.NullOr(Schema.String),
})

export const SteerNote = Schema.Struct({ id: Schema.String, note: Schema.String, createdAt: Schema.String })

const Strings = Schema.Record(Schema.String, Schema.String)

export const StageView = Schema.Struct({
  epicId: Schema.String,
  stage: Schema.String,
  status: Schema.String,
  paused: Schema.Boolean,
  aborted: Schema.Boolean,
  attemptCount: Schema.Number,
  councilRounds: Schema.Number,
  wakeReason: Schema.NullOr(Schema.String),
  wakePayload: Strings,
})
export type StageView = typeof StageView.Type

export const EpicSummary = Schema.Struct({
  epicId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  mode: Schema.String,
  stage: Schema.String,
  tasksDone: Schema.Number,
  tasksTotal: Schema.Number,
})
export const EpicListResult = Schema.Struct({ epics: Schema.Array(EpicSummary) })

export const WaveView = Schema.Struct({
  waveId: Schema.String,
  ordinal: Schema.Number,
  status: Schema.String,
  tasks: Schema.Array(TaskView),
})
export const WaveListResult = Schema.Struct({ epicId: Schema.String, waves: Schema.Array(WaveView) })

export const TasteVariantView = Schema.Struct({
  key: Schema.String,
  direction: Schema.String,
  htmlPreview: Schema.String,
  verifiedMobile: Schema.Boolean,
  verifiedDesktop: Schema.Boolean,
  chosen: Schema.Boolean,
  /** Hidden until the round is picked. */
  family: Schema.NullOr(Schema.String),
})
export const TasteRoundView = Schema.Struct({
  roundId: Schema.String,
  epicId: Schema.String,
  round: Schema.Number,
  status: Schema.String,
  brief: Schema.String,
  pickedKey: Schema.NullOr(Schema.String),
  variants: Schema.Array(TasteVariantView),
})

/**
 * One thing a human must decide. A merge gate carries its PR, head, risk tier, protected paths and
 * the proof state for that exact head, so the Approve view needs no second call.
 */
export const InboxItem = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  epicId: Schema.NullOr(Schema.String),
  taskId: Schema.NullOr(Schema.String),
  note: Schema.String,
  repo: Schema.NullOr(Schema.String),
  prNumber: Schema.NullOr(Schema.Number),
  headSha: Schema.NullOr(Schema.String),
  riskTier: Schema.Number,
  protectedPaths: Schema.Array(Schema.String),
  /** verified, missing or n/a (not a merge gate). */
  proofStatus: Schema.String,
})
export type InboxItem = typeof InboxItem.Type

export const PrWatchView = Schema.Struct({
  repo: Schema.String,
  prNumber: Schema.Number,
  watchId: Schema.String,
  headSha: Schema.String,
  state: Schema.String,
  checks: Schema.String,
  review: Schema.String,
  threadsUnresolved: Schema.Number,
  mergeableState: Schema.NullOr(Schema.String),
  hydrated: Schema.Boolean,
  taskId: Schema.NullOr(Schema.String),
  riskTier: Schema.Number,
  protectedPaths: Schema.Array(Schema.String),
  gateId: Schema.NullOr(Schema.String),
  gateStatus: Schema.NullOr(Schema.String),
  autoMergePending: Schema.Boolean,
  proofStatus: Schema.String,
  /** The head you asked about is no longer the newest one this app knows. */
  stale: Schema.Boolean,
})

/**
 * `status` answer. The epic fields keep their old shape. A view other than `epic` may name no epic
 * (`epicId` is then empty and `status` is `none`); the parts it asked for are still filled.
 */
export const StatusResult = Schema.Struct({
  epicId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  rev: Schema.Number,
  tasks: Schema.Array(TaskView),
  pendingDecisions: Schema.Number,
  mode: Schema.String,
  stage: Schema.String,
  paused: Schema.Boolean,
  aborted: Schema.Boolean,
  wakeReason: Schema.NullOr(Schema.String),
  /** The newest steer notes, newest first. */
  notes: Schema.Array(SteerNote),
  epics: Schema.Array(EpicSummary),
  waves: Schema.Array(WaveView),
  inbox: Schema.Array(InboxItem),
  tasteRound: Schema.NullOr(TasteRoundView),
  prWatch: Schema.NullOr(PrWatchView),
})
export type StatusResult = typeof StatusResult.Type

export const ProofResult = Schema.Struct({
  packetId: Schema.String,
  verified: Schema.Boolean,
  level: Schema.String,
  headSha: Schema.String,
  failures: Schema.Array(Schema.String),
  summary: Schema.String,
  /** The merge gate state after the proof landed: the tier, the gate and what the PR still needs. */
  state: Schema.String,
  nextAction: Schema.String,
  riskTier: Schema.Number,
  decisionId: Schema.NullOr(Schema.String),
  checkPosted: Schema.Boolean,
})

export const MergeThread = Schema.Struct({
  id: Schema.String,
  path: Schema.NullOr(Schema.String),
  line: Schema.NullOr(Schema.Number),
  body: Schema.String,
})

export const MergeOutcome = Schema.Struct({
  status: Schema.Literals(["merged", "pending_gate", "waiting", "blocked", "updating_branch"]),
  merged: Schema.Boolean,
  repo: Schema.String,
  prNumber: Schema.Number,
  headSha: Schema.String,
  tier: Schema.Number,
  decisionId: Schema.NullOr(Schema.String),
  sha: Schema.NullOr(Schema.String),
  mergedAt: Schema.NullOr(Schema.String),
  reasons: Schema.Array(Schema.String),
  nextAction: Schema.String,
  threads: Schema.Array(MergeThread),
})
export type MergeOutcome = typeof MergeOutcome.Type

export const GateResult = Schema.Struct({
  decisionId: Schema.String,
  status: Schema.String,
  merge: Schema.optional(MergeOutcome),
})

export const LintResult = Schema.Struct({
  ok: Schema.Boolean,
  problems: Schema.Array(Schema.String),
})
export const LaneStat = Schema.Struct({
  lane: Schema.String,
  total: Schema.Number,
  kept: Schema.Number,
  reverted: Schema.Number,
  infraError: Schema.Number,
  keepRate: Schema.Number,
})
export const StartClimbResult = Schema.Struct({
  climbId: Schema.String,
  status: Schema.String,
  mode: Schema.String,
  budgetRungs: Schema.Number,
  holdoutCadence: Schema.Number,
})
export const RecordRungResult = Schema.Struct({
  climbId: Schema.String,
  rungId: Schema.String,
  rungIndex: Schema.Number,
  outcome: Schema.String,
  status: Schema.String,
  rungsUsed: Schema.Number,
  stallCount: Schema.Number,
  stallLevel: Schema.NullOr(Schema.String),
  holdoutDue: Schema.Boolean,
  simplifyDue: Schema.Boolean,
  budgetExceeded: Schema.Boolean,
})
export const FrontierParent = Schema.Struct({
  rungId: Schema.String,
  rungIndex: Schema.Number,
  lane: Schema.String,
  devScore: Schema.Number,
  onFrontier: Schema.Boolean,
  childrenSpawned: Schema.Number,
  score: Schema.Number,
})
export const SelectFrontierResult = Schema.Struct({
  climbId: Schema.String,
  parents: Schema.Array(FrontierParent),
  frontierSize: Schema.Number,
  recommendedLane: Schema.String,
  stallCount: Schema.Number,
  stallLevel: Schema.NullOr(Schema.String),
  holdoutDue: Schema.Boolean,
  simplifyDue: Schema.Boolean,
})
export const HoldoutResult = Schema.Struct({
  climbId: Schema.String,
  holdoutId: Schema.String,
  rungId: Schema.String,
  goodhartGap: Schema.Number,
  goodhartAlert: Schema.Boolean,
  status: Schema.String,
})
export const RecentRung = Schema.Struct({
  rungId: Schema.String,
  rungIndex: Schema.Number,
  lane: Schema.String,
  hypothesis: Schema.String,
  devScore: Schema.Number,
  devDelta: Schema.Number,
  outcome: Schema.String,
  reason: Schema.String,
})
export const LatestHoldout = Schema.Struct({
  rungId: Schema.String,
  devDelta: Schema.Number,
  holdoutDelta: Schema.Number,
  goodhartGap: Schema.Number,
  goodhartAlert: Schema.Boolean,
  criticVerdict: Schema.String,
  notes: Schema.String,
  createdAt: Schema.String,
})
export const ClimbStatusResult = Schema.Struct({
  climbId: Schema.String,
  epicId: Schema.NullOr(Schema.String),
  title: Schema.String,
  mode: Schema.String,
  status: Schema.String,
  metricName: Schema.String,
  metricDirection: Schema.String,
  budgetRungs: Schema.Number,
  rungsUsed: Schema.Number,
  keptCount: Schema.Number,
  revertedCount: Schema.Number,
  infraErrorCount: Schema.Number,
  baselineScore: Schema.NullOr(Schema.Number),
  bestScore: Schema.NullOr(Schema.Number),
  stallCount: Schema.Number,
  stallLevel: Schema.NullOr(Schema.String),
  holdoutDue: Schema.Boolean,
  simplifyDue: Schema.Boolean,
  frontierSize: Schema.Number,
  laneStats: Schema.Array(LaneStat),
  scores: Schema.Array(Schema.Number),
  recentRungs: Schema.Array(RecentRung),
  latestHoldout: Schema.NullOr(LatestHoldout),
})

/** What the GitHub webhook handler reports back to its own log. GitHub reads only the status code. */
export const WebhookResult = Schema.Struct({
  state: Schema.String,
  nextAction: Schema.String,
  repo: Schema.String,
  prNumber: Schema.NullOr(Schema.Number),
  headSha: Schema.NullOr(Schema.String),
  merge: Schema.optional(MergeOutcome),
})
