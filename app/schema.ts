import { array, boolean, json, number, object, string } from "apps"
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
})

export const SteerInput = object({
  epic_id: string(),
  expected_rev: number({ description: "The epic rev you last read. A stale rev is refused." }),
  note: string({ description: "The steering decision, in one or two sentences." }),
})

export const EpicIdInput = object({ epic_id: string() })
export const OptionalEpicInput = object({
  epic_id: string({ description: "Epic id. Omit it to use the newest active epic." }).optional(),
})
export const EmptyInput = object({})
export const LintPrInput = object({ body: string({ description: "The full PR body." }) })

export const RunCouncilInput = object({
  task_id: string(),
  author_model: string({ description: "Model id that wrote the change." }),
  reviewer_model: string({ description: "Model id asked to review it." }),
  round: number().default(1),
  diff: string({ description: "The diff or summary the reviewer sees." }),
})

export const RecordCouncilInput = object({
  task_id: string(),
  reviewer: string(),
  round: number(),
  verdict: json(),
})

export const WatchPrInput = object({
  repo: string({ description: "owner/name." }),
  pr_number: number(),
  task_id: string(),
  head_sha: string({ description: "The head SHA you proved." }),
})

export const SubmitProofInput = object({
  task_id: string(),
  head_sha: string(),
  verify_exit_code: number({ description: "Exit code of `proof-pack.py verify`. Zero means verified." }),
  level: string().default("L1"),
  summary: string().default(""),
})

export const TaskIdInput = object({ task_id: string(), head_sha: string() })

export const ResolveGateInput = object({
  decision_id: string(),
  outcome: string({ description: "cleared or denied." }),
  note: string().default(""),
})

export const MergeGuardedInput = object({
  repo: string(),
  pr_number: number(),
  task_id: string(),
  decision_id: string(),
})

export const AdvancePrInput = object({
  event: string({ description: "GitHub event name, such as pull_request or check_suite." }),
  body: string({ description: "The raw webhook body, exactly as GitHub sent it." }),
  signature: string({ description: "The X-Hub-Signature-256 header." }).optional(),
})

export const AdvanceEpicInput = object({
  epic_id: string(),
  event: json(),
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
export const RoundInput = object({ epic_id: string(), round_id: string().optional() })
export const ClaimTaskInput = object({
  task_id: string(),
  runner_id: string({ description: "Stable id of the runner that pulls the task." }),
  harness: string({ description: "The agent harness the runner drives." }).default("generic"),
  ttl_seconds: number({ description: "Lease length. Heartbeat to extend it." }).default(900),
})
export const HeartbeatInput = object({
  lease_id: string(),
  runner_id: string(),
  ttl_seconds: number().default(900),
})
export const ReleaseInput = object({ lease_id: string(), runner_id: string() })
export const ListLeasesInput = object({ epic_id: string().optional() })
export const DigestInput = object({ window_days: number().default(7) })
export const CompleteInput = object({
  task_id: string(),
  head_sha: string(),
  runner_id: string({ description: "The runner that holds the lease, when the task was claimed." }).optional(),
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
})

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

export const LeaseView = Schema.Struct({
  leaseId: Schema.String,
  taskId: Schema.String,
  epicId: Schema.String,
  runnerId: Schema.String,
  harness: Schema.String,
  fileScope: Schema.Array(Schema.String),
  status: Schema.String,
  expiresAt: Schema.String,
  expired: Schema.Boolean,
})
export const ClaimView = Schema.Struct({ ...LeaseView.fields, title: Schema.String })
export const LeaseListResult = Schema.Struct({ leases: Schema.Array(LeaseView) })
export const ReleaseResult = Schema.Struct({ leaseId: Schema.String, status: Schema.String })

export const DigestView = Schema.Struct({
  digestId: Schema.String,
  windowDays: Schema.Number,
  epics: Schema.Number,
  tasksDone: Schema.Number,
  tasksTotal: Schema.Number,
  findings: Schema.Number,
  verifiedProofs: Schema.Number,
  activeLeases: Schema.Number,
  topCategories: Schema.Array(Schema.Struct({ category: Schema.String, count: Schema.Number })),
  summary: Schema.String,
  createdAt: Schema.String,
  created: Schema.Boolean,
})

export const InboxItem = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  epicId: Schema.String,
  taskId: Schema.NullOr(Schema.String),
  note: Schema.String,
})
export const InboxResult = Schema.Struct({ items: Schema.Array(InboxItem) })

export const ProofResult = Schema.Struct({
  packetId: Schema.String,
  verified: Schema.Boolean,
})

export const CompleteTaskResult = Schema.Struct({ taskId: Schema.String, status: Schema.String })

export const WatchResult = Schema.Struct({ watchId: Schema.String, decisionId: Schema.String })

export const GateResult = Schema.Struct({ decisionId: Schema.String, status: Schema.String })

export const MergeResult = Schema.Struct({
  merged: Schema.Boolean,
  sha: Schema.String,
  mergedAt: Schema.String,
})

export const LintResult = Schema.Struct({
  ok: Schema.Boolean,
  problems: Schema.Array(Schema.String),
})

export const Severity = Schema.Literals(["blocker", "major", "should", "minor", "nit"])

export const Finding = Schema.Struct({
  id: Schema.String,
  severity: Severity,
  text: Schema.String,
  category: Schema.optional(Schema.String),
})

export const CouncilVerdict = Schema.Struct({
  summary: Schema.String,
  findings: Schema.Array(Finding),
})
export type CouncilVerdict = typeof CouncilVerdict.Type

export const CouncilResult = Schema.Struct({
  verdict: CouncilVerdict,
  recorded: Schema.Number,
})

export const ReportResult = Schema.Struct({
  epics: Schema.Number,
  tasksDone: Schema.Number,
  tasksTotal: Schema.Number,
  findings: Schema.Number,
  accepted: Schema.Number,
  declined: Schema.Number,
  deferred: Schema.Number,
  verifiedProofs: Schema.Number,
  activeLeases: Schema.Number,
  topCategories: Schema.Array(Schema.Struct({ category: Schema.String, count: Schema.Number })),
  latestDigest: Schema.NullOr(
    Schema.Struct({ digestId: Schema.String, createdAt: Schema.String, summary: Schema.String }),
  ),
})

export const BabysitResult = Schema.Struct({
  state: Schema.String,
  nextAction: Schema.String,
})
