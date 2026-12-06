import { Effect, Layer, Schedule, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { ExecutorAppClient } from "../ExecutorAppClient"
import { EpicSummary, TasteCard, TasteRoundView } from "./types"

/** Which screen a card previews: the same direction on the inbox or on the waves page. */
export const PreviewScreen = Schema.Literals(["inbox", "waves"])
export type PreviewScreen = typeof PreviewScreen.Type

export const TasteMessage = UiSchema.TaggedEnum({
  LoadedTaste: { epic: Schema.NullOr(EpicSummary), round: Schema.NullOr(TasteRoundView) },
  FailedLoad: { reason: Schema.String },
  RequestedRefresh: {},
  FlippedPreview: {},
  SelectedCard: { key: Schema.String },
  MovedSelection: { delta: Schema.Number },
  ChangedSteer: { note: Schema.String },
  RequestedShip: {},
  ShippedTaste: { round: TasteRoundView },
  FailedShip: { reason: Schema.String },
})

export const TasteEvents = UiSchema.TaggedEnum({
  /** The round is picked and the epic moved on, so the shell must reload. */
  PickedTaste: {},
})

export class LoadTaste extends Command.Service<LoadTaste>()("jstack/ui/LoadTaste", {
  args: { currentEpicId: Schema.NullOr(Schema.String) },
  success: TasteMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ExecutorAppClient
      return ({ currentEpicId }) =>
        Effect.gen(function* () {
          // A round waits on the epic at its taste step; else keep the epic on screen; else the newest active one.
          const epics = yield* client.epics
          const target =
            epics.find((e) => e.stage === "taste_pick") ??
            epics.find((e) => e.epicId === currentEpicId) ??
            epics.find((e) => e.status !== "done") ??
            epics[0]
          const epic = target === undefined ? null : yield* client.epicStatus(target.epicId)
          const round = epic === null ? null : yield* client.tasteRound(epic.epicId)
          return { epic, round }
        }).pipe(
          Effect.match({
            onSuccess: ({ epic, round }) => TasteMessage.LoadedTaste({ epic, round }),
            onFailure: ({ message }) => TasteMessage.FailedLoad({ reason: message }),
          }),
        )
    }),
  )
}

export class PickTaste extends Command.Service<PickTaste>()("jstack/ui/PickTaste", {
  args: { epicId: Schema.String, roundId: Schema.String, variantKey: Schema.String, steer: Schema.String },
  success: TasteMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ExecutorAppClient
      return (input) =>
        client.pickTaste(input).pipe(
          Effect.match({
            onSuccess: (round) => TasteMessage.ShippedTaste({ round }),
            onFailure: ({ message }) => TasteMessage.FailedShip({ reason: message }),
          }),
        )
    }),
  )
}

const TasteDef = Component.define({
  name: "Taste",
  model: Schema.Struct({
    loaded: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    epic: Schema.NullOr(EpicSummary),
    round: Schema.NullOr(TasteRoundView),
    selected: Schema.NullOr(Schema.String),
    preview: PreviewScreen,
    steer: Schema.String,
    shipping: Schema.Boolean,
    /** Why the last pick failed. A refresh never clears it: only a new pick, edit or send does. */
    shipError: Schema.NullOr(Schema.String),
  }),
  message: TasteMessage,
  events: TasteEvents,
})

/**
 * The blind rule lives here, not in a view: a family shows only after the
 * round is picked, whatever a source sends before that.
 */
const sealed = (round: typeof TasteRoundView.Type): typeof TasteRoundView.Type =>
  round.status === "picked" ? round : { ...round, cards: round.cards.map((card) => ({ ...card, family: null })) }

export const isOpen = (round: typeof TasteRoundView.Type | null): round is typeof TasteRoundView.Type =>
  round !== null && round.status === "open"

/** The blind label of the card at an index: #01, #02 ... */
export const cardNumber = (index: number): string => `#${String(index + 1).padStart(2, "0")}`

export const TasteLogic = TasteDef.logic({
  init: ($) =>
    $.set({
      loaded: false,
      error: null,
      epic: null,
      round: null,
      selected: null,
      preview: "inbox",
      steer: "",
      shipping: false,
      shipError: null,
    }).run(LoadTaste.make({ currentEpicId: null })),
  update: {
    LoadedTaste: ($, { epic, round }) => {
      const here = $.model.round
      // A read that began before the pick must not hide the families again.
      // Only the same round: a new round or epic loads cleanly.
      if (here !== null && here.status === "picked" && round !== null && round.roundId === here.roundId && round.status !== "picked") return $.model
      return $.evolve({
        loaded: true,
        error: null,
        epic,
        round: round === null ? null : sealed(round),
        selected: round !== null && round.cards.some((c) => c.key === $.model.selected) ? $.model.selected : null,
      })
    },
    FailedLoad: ($, { reason }) => $.evolve({ loaded: true, error: reason }),
    RequestedRefresh: ($) => ($.model.shipping ? $.model : $.run(LoadTaste.make({ currentEpicId: $.model.round?.epicId ?? null }))),
    FlippedPreview: ($) => $.evolve({ preview: (screen) => (screen === "inbox" ? "waves" : "inbox") }),
    SelectedCard: ($, { key }) =>
      !$.model.shipping && isOpen($.model.round) && $.model.round?.cards.some((c) => c.key === key) === true
        ? $.evolve({ selected: key, shipError: null })
        : $.model,
    MovedSelection: ($, { delta }) => {
      const cards = $.model.round?.cards ?? []
      if ($.model.shipping || !isOpen($.model.round) || cards.length === 0) return $.model
      const at = cards.findIndex((c) => c.key === $.model.selected)
      const next = (((at < 0 ? (delta > 0 ? -1 : 0) : at) + delta) % cards.length + cards.length) % cards.length
      return $.evolve({ selected: cards[next]?.key ?? null, shipError: null })
    },
    // A blur fires `change` with the text `input` already took: that is not an edit.
    ChangedSteer: ($, { note }) =>
      $.model.shipping || note === $.model.steer ? $.model : $.evolve({ steer: note, shipError: null }),
    // The gallery locks while the write runs, so a second press cannot pick twice.
    RequestedShip: ($) => {
      const { round, epic, selected, shipping, steer } = $.model
      if (shipping || round === null || epic === null || selected === null || round.status !== "open") return $.model
      return $.evolve({ shipping: true, error: null, shipError: null }).run(
        PickTaste.make({ epicId: round.epicId, roundId: round.roundId, variantKey: selected, steer: steer.trim() }),
      )
    },
    ShippedTaste: ($, { round }) =>
      $.evolve({
        shipping: false,
        round,
        selected: round.pickedKey,
        // The server moves the epic to its first wave when it takes the pick.
        epic: (epic) => (epic === null ? epic : { ...epic, stage: "wave_running" }),
      }).emit(TasteEvents.PickedTaste()),
    FailedShip: ($, { reason }) => $.evolve({ shipping: false, shipError: reason }),
  },
  subscriptions: () => [
    Subscription.make("taste-refresh", "8s", () =>
      Stream.fromSchedule(Schedule.spaced("8 seconds")).pipe(Stream.map(() => TasteMessage.RequestedRefresh())),
    ),
  ],
})

export const TasteCommands = Layer.mergeAll(LoadTaste.layer, PickTaste.layer)

export type { TasteCard }
