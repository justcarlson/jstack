import { Effect, Layer, Schedule, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { ExecutorAppClient } from "../ExecutorAppClient"
import { EpicOption, EpicSummary, GateItem, GateOutcome, TabId } from "./types"

/** `pending -> confirming -> inflight -> approved | rejected`. */
export const GatePhase = Schema.Literals(["pending", "confirming", "inflight", "approved", "rejected"])
export type GatePhase = typeof GatePhase.Type

export const GateChoice = Schema.Literals(["approve", "reject", "approve_without_proof"])
export type GateChoice = typeof GateChoice.Type

export const GateRow = Schema.Struct({
  item: GateItem,
  phase: GatePhase,
  choice: Schema.NullOr(GateChoice),
  error: Schema.NullOr(Schema.String),
})
export type GateRow = typeof GateRow.Type

export const InboxMessage = UiSchema.TaggedEnum({
  LoadedInbox: { epics: Schema.Array(EpicOption), epic: Schema.NullOr(EpicSummary), items: Schema.Array(GateItem) },
  FailedLoad: { reason: Schema.String },
  RequestedRefresh: {},
  ChoseGate: { id: Schema.String, choice: GateChoice },
  ConfirmedGate: { id: Schema.String },
  CancelledGate: { id: Schema.String },
  SettledGate: { id: Schema.String, outcome: GateOutcome },
  FailedGate: { id: Schema.String, reason: Schema.String },
  SelectedEpic: { epicId: Schema.String },
  ChangedSteer: { note: Schema.String },
  SubmittedSteer: {},
  SettledSteer: { epicId: Schema.String, rev: Schema.Number, note: Schema.String },
  FailedSteer: { reason: Schema.String },
  OpenedTaste: {},
})

export const InboxEvents = UiSchema.TaggedEnum({
  /** A gate settled, so the shell must recount its badge. */
  ChangedGates: {},
  /** A steer note landed, so the shell must reload its epic. */
  SteeredEpic: {},
  RequestedTab: { tab: TabId },
})

export class LoadInbox extends Command.Service<LoadInbox>()("jstack/ui/LoadInbox", {
  args: { selectedEpicId: Schema.NullOr(Schema.String) },
  success: InboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ExecutorAppClient
      return ({ selectedEpicId }) =>
        Effect.gen(function* () {
          const { epics, items } = yield* Effect.all({ epics: client.epics, items: client.inbox }, { concurrency: 2 })
          // The user's pick wins; else the epic that has a gate waiting; else the newest active one.
          const targetId =
            selectedEpicId !== null && epics.some((e) => e.epicId === selectedEpicId)
              ? selectedEpicId
              : (items.find((i) => epics.some((e) => e.epicId === i.epicId))?.epicId ??
                epics.find((e) => e.status !== "done")?.epicId ??
                epics[0]?.epicId ??
                null)
          const epic = targetId === null ? null : yield* client.epicStatus(targetId)
          return { epics, epic, items }
        }).pipe(
          Effect.match({
            onSuccess: ({ epics, epic, items }) => InboxMessage.LoadedInbox({ epics, epic, items }),
            onFailure: ({ message }) => InboxMessage.FailedLoad({ reason: message }),
          }),
        )
    }),
  )
}

export class ResolveGate extends Command.Service<ResolveGate>()("jstack/ui/ResolveGate", {
  args: { id: Schema.String, outcome: GateOutcome, note: Schema.String, allowWithoutProof: Schema.Boolean },
  success: InboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ExecutorAppClient
      return (input) =>
        client.resolveGate(input).pipe(
          Effect.match({
            onSuccess: () => InboxMessage.SettledGate({ id: input.id, outcome: input.outcome }),
            onFailure: ({ message }) => InboxMessage.FailedGate({ id: input.id, reason: message }),
          }),
        )
    }),
  )
}

export class SteerEpic extends Command.Service<SteerEpic>()("jstack/ui/SteerEpic", {
  args: { epicId: Schema.String, rev: Schema.Number, note: Schema.String },
  success: InboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ExecutorAppClient
      return (input) =>
        client.steer(input).pipe(
          Effect.match({
            onSuccess: ({ epicId, rev }) => InboxMessage.SettledSteer({ epicId, rev, note: input.note }),
            onFailure: ({ message }) => InboxMessage.FailedSteer({ reason: message }),
          }),
        )
    }),
  )
}

const InboxDef = Component.define({
  name: "Inbox",
  model: Schema.Struct({
    loaded: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    epics: Schema.Array(EpicOption),
    epic: Schema.NullOr(EpicSummary),
    selectedEpicId: Schema.NullOr(Schema.String),
    rows: Schema.Array(GateRow),
    steerNote: Schema.String,
    steering: Schema.Boolean,
    steerAcked: Schema.Boolean,
    /** Why the last note failed. A refresh never clears it: only a new edit, pick or send does. */
    steerError: Schema.NullOr(Schema.String),
  }),
  message: InboxMessage,
  events: InboxEvents,
})

const outcomeOf = (choice: GateChoice | null): GateOutcome => (choice === "reject" ? "denied" : "cleared")
const settledPhase = (choice: GateChoice | null): GatePhase => (choice === "reject" ? "rejected" : "approved")

const mapRow = (rows: ReadonlyArray<GateRow>, id: string, f: (row: GateRow) => GateRow) =>
  rows.map((row) => (row.item.id === id ? f(row) : row))

/** Rows after a fresh read: a gate the server no longer lists has settled somewhere else. */
const reconcile = (rows: ReadonlyArray<GateRow>, items: ReadonlyArray<GateItem>): ReadonlyArray<GateRow> => {
  const listed = new Map(items.map((item) => [item.id, item]))
  const kept = rows.flatMap((row): ReadonlyArray<GateRow> => {
    const item = listed.get(row.item.id)
    if (item === undefined) {
      // A webhook can settle a gate before our write answers: take that as our choice.
      // A write the server refused settled nothing: drop the row, never show "Approved".
      if (row.phase === "inflight") return row.error === null ? [{ ...row, phase: settledPhase(row.choice), error: null }] : []
      return row.phase === "approved" || row.phase === "rejected" ? [row] : []
    }
    // A write that failed and left the gate listed: unlock it so the user can try again.
    if (row.phase === "inflight" && row.error !== null) return [{ ...row, item, phase: "pending", choice: null }]
    return [{ ...row, item }]
  })
  const known = new Set(rows.map((row) => row.item.id))
  const added = items
    .filter((item) => !known.has(item.id))
    .map((item): GateRow => ({ item, phase: "pending", choice: null, error: null }))
  return [...kept, ...added]
}

export const InboxLogic = InboxDef.logic({
  init: ($) =>
    $.set({
      loaded: false,
      error: null,
      epics: [],
      epic: null,
      selectedEpicId: null,
      rows: [],
      steerNote: "",
      steering: false,
      steerAcked: false,
      steerError: null,
    }).run(LoadInbox.make({ selectedEpicId: null })),
  update: {
    LoadedInbox: ($, { epics, epic, items }) => {
      // A refused write whose gate is gone keeps its reason on the page.
      const listed = new Set(items.map((item) => item.id))
      const refused = $.model.rows.find((row) => row.phase === "inflight" && row.error !== null && !listed.has(row.item.id))
      return $.evolve({
        loaded: true,
        error: refused?.error ?? null,
        epics,
        epic,
        // Stays null until the user picks or sends; a pick that left the list clears.
        selectedEpicId:
          $.model.selectedEpicId !== null && epics.some((e) => e.epicId === $.model.selectedEpicId) ? $.model.selectedEpicId : null,
        rows: reconcile($.model.rows, items),
      })
    },
    // An outage must not leave a refused write stuck on "Sending to the server…".
    FailedLoad: ($, { reason }) =>
      $.evolve({
        loaded: true,
        error: reason,
        rows: $.model.rows.map((row) =>
          row.phase === "inflight" && row.error !== null ? { ...row, phase: "pending", choice: null } : row,
        ),
      }),
    RequestedRefresh: ($) => $.run(LoadInbox.make({ selectedEpicId: $.model.selectedEpicId })),
    // One confirming dialog at a time: a second choice waits until the first is answered.
    ChoseGate: ($, { id, choice }) =>
      $.model.rows.some((row) => row.phase === "confirming")
        ? $.model
        : $.evolve({
            rows: mapRow($.model.rows, id, (row) =>
              row.phase === "pending" && (choice !== "approve_without_proof" || row.item.proof === "missing")
                ? { ...row, phase: "confirming", choice, error: null }
                : row,
            ),
          }),
    // Escape or "n": back to pending, nothing was sent.
    CancelledGate: ($, { id }) =>
      $.evolve({
        rows: mapRow($.model.rows, id, (row) =>
          row.phase === "confirming" ? { ...row, phase: "pending", choice: null } : row,
        ),
      }),
    // Only a confirming gate can start a write, so a second click finds it inflight and does nothing.
    ConfirmedGate: ($, { id }) => {
      const row = $.model.rows.find((r) => r.item.id === id)
      if (row === undefined || row.phase !== "confirming") return $.model
      return $.evolve({ rows: mapRow($.model.rows, id, (r) => ({ ...r, phase: "inflight" })) }).run(
        ResolveGate.make({ id, outcome: outcomeOf(row.choice), note: "", allowWithoutProof: row.choice === "approve_without_proof" }),
      )
    },
    SettledGate: ($, { id, outcome }) => {
      const row = $.model.rows.find((r) => r.item.id === id)
      // A late answer after a webhook settled the gate is already shown.
      if (row === undefined || row.phase !== "inflight") return $.model
      return $.evolve({
        rows: mapRow($.model.rows, id, (r) => ({ ...r, phase: outcome === "denied" ? "rejected" : "approved", error: null })),
      }).emit(InboxEvents.ChangedGates())
    },
    // Keep the lock until a fresh read says whether the gate still waits.
    // A row a read already settled while this write ran was settled by a guess: the write failed, so evict it.
    // The reason stays on the row. The next read lifts it to the page only if the gate is gone.
    FailedGate: ($, { id, reason }) =>
      $.evolve({
        rows: $.model.rows.flatMap((r): ReadonlyArray<GateRow> =>
          r.item.id !== id ? [r] : r.phase === "inflight" ? [{ ...r, error: reason }] : r.phase === "approved" || r.phase === "rejected" ? [] : [r],
        ),
      }).run(LoadInbox.make({ selectedEpicId: $.model.selectedEpicId })),
    SelectedEpic: ($, { epicId }) =>
      $.model.steering || epicId === $.model.selectedEpicId
        ? $.model
        : $.evolve({ selectedEpicId: epicId, steerAcked: false, steerError: null }).run(LoadInbox.make({ selectedEpicId: epicId })),
    // A blur fires `change` with the text `input` already took: that is not an edit.
    ChangedSteer: ($, { note }) =>
      note === $.model.steerNote ? $.model : $.evolve({ steerNote: note, steerAcked: false, steerError: null }),
    SubmittedSteer: ($) => {
      const epic = $.model.epic
      const note = $.model.steerNote.trim()
      if ($.model.steering || epic === null || ($.model.selectedEpicId !== null && epic.epicId !== $.model.selectedEpicId) || note === "") return $.model
      return $.evolve({ steering: true, steerError: null }).run(SteerEpic.make({ epicId: epic.epicId, rev: epic.rev, note }))
    },
    // The reply carries the new rev, so a second note sent before the next read is not stale.
    SettledSteer: ($, { epicId, rev, note }) =>
      $.evolve({
        steering: false,
        steerNote: "",
        steerAcked: true,
        steerError: null,
        selectedEpicId: epicId,
        epic: (epic) =>
          epic === null || epic.epicId !== epicId
            ? epic
            : { ...epic, rev, notes: [{ id: `local-${rev}`, note, createdAt: "just now" }, ...epic.notes].slice(0, 20) },
      })
        .emit(InboxEvents.SteeredEpic())
        .run(LoadInbox.make({ selectedEpicId: epicId })),
    FailedSteer: ($, { reason }) => $.evolve({ steering: false, steerError: reason }),
    OpenedTaste: ($) => $.emit(InboxEvents.RequestedTab({ tab: "taste" })),
  },
  subscriptions: () => [
    Subscription.make("inbox-refresh", "8s", () =>
      Stream.fromSchedule(Schedule.spaced("8 seconds")).pipe(Stream.map(() => InboxMessage.RequestedRefresh())),
    ),
  ],
})

/** The gate a key press acts on: the first one in the phase the key needs. */
export const firstGate = (rows: ReadonlyArray<GateRow>, phase: GatePhase): GateRow | undefined =>
  rows.find((row) => row.phase === phase)

/** The Commands' Layer. A host finishes the logic with its view, then `Component.provide`s this. */
export const InboxCommands = Layer.mergeAll(LoadInbox.layer, ResolveGate.layer, SteerEpic.layer)
