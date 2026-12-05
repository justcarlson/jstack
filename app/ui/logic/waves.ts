import { Effect, Layer, Schedule, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { ExecutorAppClient } from "../ExecutorAppClient"
import { EpicSummary, WaveView } from "./types"

export const WavesMessage = UiSchema.TaggedEnum({
  LoadedWaves: { epic: Schema.NullOr(EpicSummary), waves: Schema.Array(WaveView) },
  FailedLoad: { reason: Schema.String },
  RequestedRefresh: {},
  ToggledWave: { id: Schema.String },
  MovedCursor: { delta: Schema.Number },
  ToggledCursorWave: {},
})

export class LoadWaves extends Command.Service<LoadWaves>()("jstack/ui/LoadWaves", {
  args: {},
  success: WavesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ExecutorAppClient
      return () =>
        Effect.gen(function* () {
          const epic = yield* client.epic
          const waves = epic === null ? [] : yield* client.waves(epic.epicId)
          return { epic, waves }
        }).pipe(
          Effect.match({
            onSuccess: ({ epic, waves }) => WavesMessage.LoadedWaves({ epic, waves }),
            onFailure: ({ message }) => WavesMessage.FailedLoad({ reason: message }),
          }),
        )
    }),
  )
}

const WavesDef = Component.define({
  name: "Waves",
  model: Schema.Struct({
    loaded: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    epic: Schema.NullOr(EpicSummary),
    waves: Schema.Array(WaveView),
    /** Wave ids the user opened. A row stays shut until asked. */
    open: Schema.Array(Schema.String),
    cursor: Schema.Number,
  }),
  message: WavesMessage,
})

const toggled = (open: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
  open.includes(id) ? open.filter((x) => x !== id) : [...open, id]

/** A proof matches only when it was made on the head SHA the PR has now. */
export const proofHolds = (proof: typeof WaveView.Type["proof"]): boolean =>
  proof !== null && proof.state === "verified" && (proof.head === null || proof.proven === proof.head)

export const WavesLogic = WavesDef.logic({
  init: ($) =>
    $.set({ loaded: false, error: null, epic: null, waves: [], open: [], cursor: 0 }).run(LoadWaves.make()),
  update: {
    LoadedWaves: ($, { epic, waves }) =>
      $.evolve({
        loaded: true,
        error: null,
        epic,
        waves,
        // The first read opens the wave that runs now, so the page shows its news at once.
        open: $.model.loaded ? $.model.open : waves.filter((w) => w.status === "running").map((w) => w.waveId),
        cursor: Math.min($.model.cursor, Math.max(0, waves.length - 1)),
      }),
    FailedLoad: ($, { reason }) => $.evolve({ loaded: true, error: reason }),
    RequestedRefresh: ($) => $.run(LoadWaves.make()),
    ToggledWave: ($, { id }) => $.evolve({ open: toggled($.model.open, id) }),
    MovedCursor: ($, { delta }) => {
      const count = $.model.waves.length
      return count === 0 ? $.model : $.evolve({ cursor: Math.min(count - 1, Math.max(0, $.model.cursor + delta)) })
    },
    ToggledCursorWave: ($) => {
      const wave = $.model.waves[$.model.cursor]
      return wave === undefined ? $.model : $.evolve({ open: toggled($.model.open, wave.waveId) })
    },
  },
  subscriptions: () => [
    Subscription.make("waves-refresh", "10s", () =>
      Stream.fromSchedule(Schedule.spaced("10 seconds")).pipe(Stream.map(() => WavesMessage.RequestedRefresh())),
    ),
  ],
})

export const WavesCommands = Layer.mergeAll(LoadWaves.layer)
