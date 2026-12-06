import { Schema } from "effect"
import type { EpicOption, EpicSummary, GateItem, TasteRoundView } from "./logic/types"

/**
 * What the server's tools answer, and how it maps onto the view types. The
 * browser client and the terminal client share it, so they cannot drift.
 */

export const ServerTask = Schema.Struct({ id: Schema.String, title: Schema.String, status: Schema.String })
const ServerNote = Schema.Struct({ id: Schema.String, note: Schema.String, createdAt: Schema.String })
export const ServerStatus = Schema.Struct({
  epicId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  stage: Schema.String,
  mode: Schema.String,
  rev: Schema.Number,
  tasks: Schema.Array(ServerTask),
  pendingDecisions: Schema.Number,
  // An older server sends no notes.
  notes: Schema.optionalKey(Schema.Array(ServerNote)),
})
export const ServerEpics = Schema.Struct({
  epics: Schema.Array(
    Schema.Struct({ epicId: Schema.String, title: Schema.String, status: Schema.String, stage: Schema.String }),
  ),
})
/** `status` with `view: "inbox"`: the open decisions. A merge gate carries its PR, risk tier and proof state. */
export const ServerInbox = Schema.Struct({
  inbox: Schema.Array(
    Schema.Struct({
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
      proofStatus: Schema.String,
    }),
  ),
})
export const ServerRound = Schema.Struct({
  roundId: Schema.String,
  epicId: Schema.String,
  round: Schema.Number,
  status: Schema.String,
  brief: Schema.String,
  pickedKey: Schema.NullOr(Schema.String),
  variants: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      direction: Schema.String,
      htmlPreview: Schema.String,
      verifiedMobile: Schema.Boolean,
      verifiedDesktop: Schema.Boolean,
      chosen: Schema.Boolean,
      family: Schema.NullOr(Schema.String),
    }),
  ),
})
/** `status` with `view: "taste"`: the round, or null when the epic has none. */
export const ServerTaste = Schema.Struct({ tasteRound: Schema.NullOr(ServerRound) })
/** A steer answers the epic and its new rev. */
export const ServerSteer = Schema.Struct({ epicId: Schema.String, rev: Schema.Number })

/** A merged task counts as done: the server moves `done` to `merged` after the PR lands. */
export const isDone = (t: { readonly status: string }): boolean => t.status === "done" || t.status === "merged"

export const toSummary = (s: typeof ServerStatus.Type): EpicSummary => ({
  epicId: s.epicId,
  title: s.title,
  status: s.status,
  stage: s.stage,
  mode: s.mode,
  rev: s.rev,
  tasksDone: s.tasks.filter(isDone).length,
  tasksTotal: s.tasks.length,
  pendingDecisions: s.pendingDecisions,
  notes: s.notes ?? [],
})

type ServerGate = (typeof ServerInbox.Type)["inbox"][number]

/** An open decision as the Approve view shows it. A merge gate names its PR, tier and proof. */
export const toGate = (i: ServerGate): GateItem => ({
  id: i.id,
  kind: i.kind,
  epicId: i.epicId ?? "",
  taskId: i.taskId,
  title: i.note,
  note: i.kind,
  tier: i.riskTier,
  paths: i.protectedPaths,
  proof: i.proofStatus,
  pr: i.repo !== null && i.prNumber !== null ? `${i.repo}#${i.prNumber}` : null,
  headSha: i.headSha,
})

export const toRound =(round: typeof ServerRound.Type): TasteRoundView => ({
  roundId: round.roundId,
  epicId: round.epicId,
  round: round.round,
  status: round.status,
  brief: round.brief,
  pickedKey: round.pickedKey,
  cards: round.variants.map((v) => ({
    key: v.key,
    direction: v.direction,
    verified: v.verifiedMobile && v.verifiedDesktop,
    chosen: v.chosen,
    family: v.family,
    preview: v.htmlPreview,
  })),
})

type ListedEpic = (typeof ServerEpics.Type)["epics"][number]

/**
 * The epics a human can act on, newest first: never an aborted one, and a done
 * one only while a gate still waits on it (`wave_done` leaves the merge gate behind).
 */
export const actionable = (epics: ReadonlyArray<ListedEpic>, gated: ReadonlySet<string>): ReadonlyArray<ListedEpic> =>
  epics.filter((e) => e.status !== "aborted" && (e.status !== "done" || gated.has(e.epicId)))

/** The epic a page shows by default: the newest that is not done, else the newest left. */
export const pickDefault = (epics: ReadonlyArray<ListedEpic>): ListedEpic | undefined =>
  epics.find((e) => e.status !== "done") ?? epics[0]

export const toOption = (e: ListedEpic): EpicOption => ({ epicId: e.epicId, title: e.title, status: e.status, stage: e.stage })
