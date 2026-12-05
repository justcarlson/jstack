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
    }),
  ),
})

export const SteerInput = object({
  epic_id: string(),
  expected_rev: number({ description: "The epic rev you last read. A stale rev is refused." }),
  note: string({ description: "The steering decision, in one or two sentences." }),
})

export const EpicIdInput = object({ epic_id: string() })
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

export const StatusResult = Schema.Struct({
  epicId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  rev: Schema.Number,
  tasks: Schema.Array(TaskView),
  pendingDecisions: Schema.Number,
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
})

export const BabysitResult = Schema.Struct({
  state: Schema.String,
  nextAction: Schema.String,
})
