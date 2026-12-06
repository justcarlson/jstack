import { Effect, Layer, Schedule, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { ExecutorAppClient } from "../ExecutorAppClient"
import { ClimbStatusView } from "./types"

const BLOCKS = "▁▂▃▄▅▆▇█"
const MIDDLE = "▄"

/**
 * One block per score, scaled between the lowest and the highest. An empty list
 * gives an empty string, and a flat list gives the middle block, so no division by zero.
 */
export const renderSparkline = (scores: ReadonlyArray<number>): string => {
  const finite = scores.filter(Number.isFinite)
  if (finite.length === 0) return ""
  const lo = Math.min(...finite)
  const hi = Math.max(...finite)
  if (hi === lo) return MIDDLE.repeat(finite.length)
  return finite.map((v) => BLOCKS.charAt(Math.round(((v - lo) / (hi - lo)) * (BLOCKS.length - 1)))).join("")
}

/** `███░░░░░` for the share of the budget spent. The bar never leaves its width. */
export const budgetBar = (used: number, budget: number, width = 20): string => {
  const filled = budget > 0 ? Math.min(width, Math.max(0, Math.round((used / budget) * width))) : 0
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`
}

export const percent = (rate: number): string => `${Math.round(rate * 100)}%`

/** The shape `climb_status` answers with. The terminal and the browser decode the same one. */
export const ServerClimbStatus = Schema.Struct({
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
  laneStats: ClimbStatusView.fields.lanes,
  scores: Schema.Array(Schema.Number),
  recentRungs: Schema.Array(
    Schema.Struct({
      rungId: Schema.String,
      rungIndex: Schema.Number,
      lane: Schema.String,
      hypothesis: Schema.String,
      devScore: Schema.Number,
      outcome: Schema.String,
    }),
  ),
})

export const toClimbView = (s: typeof ServerClimbStatus.Type): typeof ClimbStatusView.Type => ({
  climbId: s.climbId,
  title: s.title,
  mode: s.mode,
  status: s.status,
  metricName: s.metricName,
  metricDirection: s.metricDirection,
  budgetRungs: s.budgetRungs,
  rungsUsed: s.rungsUsed,
  baselineScore: s.baselineScore,
  bestScore: s.bestScore,
  stallCount: s.stallCount,
  stallLevel: s.stallLevel,
  holdoutDue: s.holdoutDue,
  simplifyDue: s.simplifyDue,
  frontierSize: s.frontierSize,
  scores: s.scores,
  lanes: s.laneStats,
  recent: s.recentRungs,
})

export const ClimbMessage = UiSchema.TaggedEnum({
  LoadedClimb: { climb: Schema.NullOr(ClimbStatusView) },
  FailedLoad: { reason: Schema.String },
  RequestedRefresh: {},
  ToggledOpen: {},
})

export class LoadClimb extends Command.Service<LoadClimb>()("jstack/ui/LoadClimb", {
  args: {},
  success: ClimbMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ExecutorAppClient
      return () =>
        client.climbStatus().pipe(
          Effect.match({
            onSuccess: (climb) => ClimbMessage.LoadedClimb({ climb }),
            onFailure: ({ message }) => ClimbMessage.FailedLoad({ reason: message }),
          }),
        )
    }),
  )
}

const ClimbDef = Component.define({
  name: "Climb",
  model: Schema.Struct({
    /** The climb view is an overlay: shut until `c` opens it. */
    open: Schema.Boolean,
    loaded: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    climb: Schema.NullOr(ClimbStatusView),
  }),
  message: ClimbMessage,
})

export const ClimbLogic = ClimbDef.logic({
  init: ($) => $.set({ open: false, loaded: false, error: null, climb: null }),
  update: {
    LoadedClimb: ($, { climb }) => $.evolve({ loaded: true, error: null, climb }),
    FailedLoad: ($, { reason }) => $.evolve({ loaded: true, error: reason }),
    RequestedRefresh: ($) => $.run(LoadClimb.make()),
    ToggledOpen: ($) => ($.model.open ? $.evolve({ open: false }) : $.evolve({ open: true }).run(LoadClimb.make())),
  },
  // Poll only while the overlay is open: a shut view makes no MCP calls.
  subscriptions: ({ model }) =>
    model.open
      ? [
          Subscription.make("climb-refresh", "10s", () =>
            Stream.fromSchedule(Schedule.spaced("10 seconds")).pipe(Stream.map(() => ClimbMessage.RequestedRefresh())),
          ),
        ]
      : [],
})

export const ClimbCommands = Layer.mergeAll(LoadClimb.layer)
