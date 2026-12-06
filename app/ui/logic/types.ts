import { Schema } from "effect"

/**
 * The view types both hosts share. They carry no `apps` runtime, so the
 * browser and the terminal import them at no cost. `ExecutorAppClient` maps
 * the server's results onto them.
 */

export const ThemeMode = Schema.Literals(["auto", "light", "dark"])
export type ThemeMode = typeof ThemeMode.Type

export const TabId = Schema.Literals(["inbox", "taste", "waves", "rig"])
export type TabId = typeof TabId.Type

/** A steer note a human left on an epic. Newest first. */
export const SteerNote = Schema.Struct({ id: Schema.String, note: Schema.String, createdAt: Schema.String })
export type SteerNote = typeof SteerNote.Type

/** One epic a page can target. */
export const EpicOption = Schema.Struct({
  epicId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  stage: Schema.String,
})
export type EpicOption = typeof EpicOption.Type

/**
 * The epic a page targets: the one the user chose, else the newest that is not
 * done, else the newest left. `prefer` ranks a stage first, such as `taste_pick`.
 */
export const targetEpic = (
  epics: ReadonlyArray<EpicOption>,
  chosen: string | null,
  prefer?: string,
): EpicOption | undefined =>
  epics.find((e) => e.epicId === chosen) ??
  epics.find((e) => prefer !== undefined && e.stage === prefer) ??
  epics.find((e) => e.status !== "done") ??
  epics[0]

export const EpicSummary = Schema.Struct({
  epicId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  stage: Schema.String,
  mode: Schema.String,
  rev: Schema.Number,
  tasksDone: Schema.Number,
  tasksTotal: Schema.Number,
  pendingDecisions: Schema.Number,
  notes: Schema.Array(SteerNote),
})
export type EpicSummary = typeof EpicSummary.Type

/** One decision that waits for a human. */
export const GateItem = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  epicId: Schema.String,
  taskId: Schema.NullOr(Schema.String),
  title: Schema.String,
  note: Schema.String,
})
export type GateItem = typeof GateItem.Type

/** A taste variant. `family` stays null until the round is picked. */
export const TasteCard = Schema.Struct({
  key: Schema.String,
  direction: Schema.String,
  verified: Schema.Boolean,
  chosen: Schema.Boolean,
  family: Schema.NullOr(Schema.String),
  preview: Schema.String,
})
export type TasteCard = typeof TasteCard.Type

export const TasteRoundView = Schema.Struct({
  roundId: Schema.String,
  epicId: Schema.String,
  round: Schema.Number,
  status: Schema.String,
  brief: Schema.String,
  pickedKey: Schema.NullOr(Schema.String),
  cards: Schema.Array(TasteCard),
})
export type TasteRoundView = typeof TasteRoundView.Type

export const WaveTask = Schema.Struct({ id: Schema.String, title: Schema.String, status: Schema.String })

export const LedgerRow = Schema.Struct({
  id: Schema.String,
  reviewer: Schema.String,
  round: Schema.Number,
  severity: Schema.String,
  decision: Schema.String,
  text: Schema.String,
})

export const ProofLock = Schema.Struct({
  state: Schema.Literals(["verified", "blocked"]),
  /** The SHA the proof was made on. Null when the server holds none. */
  proven: Schema.NullOr(Schema.String),
  /** The SHA the PR head has now. */
  head: Schema.NullOr(Schema.String),
})

export const WaveView = Schema.Struct({
  waveId: Schema.String,
  ordinal: Schema.Number,
  status: Schema.String,
  tasks: Schema.Array(WaveTask),
  council: Schema.NullOr(Schema.Struct({ approved: Schema.Number, total: Schema.Number })),
  ledger: Schema.Array(LedgerRow),
  proof: Schema.NullOr(ProofLock),
})
export type WaveView = typeof WaveView.Type

export const LeaseView = Schema.Struct({
  leaseId: Schema.String,
  runnerId: Schema.String,
  harness: Schema.String,
  taskId: Schema.String,
  status: Schema.String,
  expiresAt: Schema.String,
  expired: Schema.Boolean,
  note: Schema.String,
})
export type LeaseView = typeof LeaseView.Type

export const HindsightView = Schema.Struct({
  digestId: Schema.String,
  createdAt: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  categories: Schema.Array(Schema.Struct({ category: Schema.String, count: Schema.Number })),
})
export type HindsightView = typeof HindsightView.Type

export const ClimbLaneStat = Schema.Struct({
  lane: Schema.String,
  total: Schema.Number,
  kept: Schema.Number,
  reverted: Schema.Number,
  infraError: Schema.Number,
  keepRate: Schema.Number,
})
export type ClimbLaneStat = typeof ClimbLaneStat.Type

export const ClimbRungView = Schema.Struct({
  rungId: Schema.String,
  rungIndex: Schema.Number,
  lane: Schema.String,
  hypothesis: Schema.String,
  devScore: Schema.Number,
  outcome: Schema.String,
})
export type ClimbRungView = typeof ClimbRungView.Type

/** One hill climb: the score trail, the budget and the search signals. */
export const ClimbStatusView = Schema.Struct({
  climbId: Schema.String,
  title: Schema.String,
  mode: Schema.String,
  status: Schema.String,
  metricName: Schema.String,
  metricDirection: Schema.String,
  budgetRungs: Schema.Number,
  rungsUsed: Schema.Number,
  baselineScore: Schema.NullOr(Schema.Number),
  bestScore: Schema.NullOr(Schema.Number),
  stallCount: Schema.Number,
  stallLevel: Schema.NullOr(Schema.String),
  holdoutDue: Schema.Boolean,
  simplifyDue: Schema.Boolean,
  frontierSize: Schema.Number,
  /** Dev scores of the rungs that counted, oldest first. */
  scores: Schema.Array(Schema.Number),
  lanes: Schema.Array(ClimbLaneStat),
  recent: Schema.Array(ClimbRungView),
})
export type ClimbStatusView = typeof ClimbStatusView.Type

export const GateOutcome = Schema.Literals(["cleared", "denied"])
export type GateOutcome = typeof GateOutcome.Type

/** Cycle auto -> light -> dark -> auto. */
export const nextTheme = (mode: ThemeMode): ThemeMode =>
  mode === "auto" ? "light" : mode === "light" ? "dark" : "auto"

export const TAB_ORDER: ReadonlyArray<TabId> = ["inbox", "taste", "waves", "rig"]
