import { Effect, Layer, Schedule, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { ExecutorAppClient } from "../ExecutorAppClient"
import { HindsightView, LeaseView, ThemeMode } from "./types"

export const RigMessage = UiSchema.TaggedEnum({
  LoadedRig: { leases: Schema.Array(LeaseView), digests: Schema.Array(HindsightView) },
  FailedLoad: { reason: Schema.String },
  RequestedRefresh: {},
  CycledTheme: {},
  ToggledLog: {},
})

export const RigEvents = UiSchema.TaggedEnum({
  /** The shell owns the theme and the log, so the page asks it. */
  CycledTheme: {},
  ToggledLog: {},
})

export class LoadRig extends Command.Service<LoadRig>()("jstack/ui/LoadRig", {
  args: {},
  success: RigMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ExecutorAppClient
      return () =>
        Effect.all({ leases: client.leases, digests: client.hindsight }).pipe(
          Effect.match({
            onSuccess: ({ leases, digests }) => RigMessage.LoadedRig({ leases, digests }),
            onFailure: ({ message }) => RigMessage.FailedLoad({ reason: message }),
          }),
        )
    }),
  )
}

const RigDef = Component.define({
  name: "Rig",
  // The shell owns these two. The page shows them and asks to change them.
  props: Schema.Struct({ theme: ThemeMode, logOpen: Schema.Boolean }),
  model: Schema.Struct({
    loaded: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    leases: Schema.Array(LeaseView),
    digests: Schema.Array(HindsightView),
  }),
  message: RigMessage,
  events: RigEvents,
})

export const RigLogic = RigDef.logic({
  init: ($) => $.set({ loaded: false, error: null, leases: [], digests: [] }).run(LoadRig.make()),
  update: {
    LoadedRig: ($, { leases, digests }) => $.evolve({ loaded: true, error: null, leases, digests }),
    FailedLoad: ($, { reason }) => $.evolve({ loaded: true, error: reason }),
    RequestedRefresh: ($) => $.run(LoadRig.make()),
    CycledTheme: ($) => $.emit(RigEvents.CycledTheme()),
    ToggledLog: ($) => $.emit(RigEvents.ToggledLog()),
  },
  subscriptions: () => [
    Subscription.make("rig-refresh", "10s", () =>
      Stream.fromSchedule(Schedule.spaced("10 seconds")).pipe(Stream.map(() => RigMessage.RequestedRefresh())),
    ),
  ],
})

export const RigCommands = Layer.mergeAll(LoadRig.layer)
