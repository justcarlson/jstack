import { Effect, Layer, Schedule, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { ExecutorAppClient } from "../ExecutorAppClient"
import { EpicSummary, TAB_ORDER, TabId, ThemeMode, nextTheme } from "./types"

export const LOG_LIMIT = 40

export const ShellMessage = UiSchema.TaggedEnum({
  SelectedTab: { tab: TabId },
  SteppedTab: { delta: Schema.Number },
  LoadedShell: { epic: Schema.NullOr(EpicSummary), inboxCount: Schema.Number },
  FailedShell: { reason: Schema.String },
  RequestedRefresh: {},
  CycledTheme: {},
  ChangedTheme: { mode: ThemeMode },
  ToggledLog: {},
  ClearedLog: {},
  /** From the pages below: a gate settled, the taste round was picked. */
  ChangedGates: {},
  PickedTaste: {},
  SteeredEpic: {},
})

export class LoadShell extends Command.Service<LoadShell>()("jstack/ui/LoadShell", {
  args: {},
  success: ShellMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ExecutorAppClient
      return () =>
        Effect.all({ epic: client.epic, items: client.inbox }).pipe(
          Effect.match({
            onSuccess: ({ epic, items }) => ShellMessage.LoadedShell({ epic, inboxCount: items.length }),
            onFailure: ({ message }) => ShellMessage.FailedShell({ reason: message }),
          }),
        )
    }),
  )
}

const ShellDef = Component.define({
  name: "Shell",
  // Where the shell starts. The model owns them after that.
  props: Schema.Struct({ tab: TabId, theme: ThemeMode }),
  model: Schema.Struct({
    tab: TabId,
    theme: ThemeMode,
    epic: Schema.NullOr(EpicSummary),
    inboxCount: Schema.Number,
    error: Schema.NullOr(Schema.String),
    logOpen: Schema.Boolean,
    /** Newest last. A ring: the oldest entries fall off at `LOG_LIMIT`. */
    log: Schema.Array(Schema.String),
  }),
  message: ShellMessage,
})

/** Append an entry and keep the newest `LOG_LIMIT`. */
export const pushLog = (log: ReadonlyArray<string>, entry: string): ReadonlyArray<string> =>
  [...log, entry].slice(-LOG_LIMIT)

const STAGE_LABELS: Readonly<Record<string, string>> = {
  taste_pick: "Taste pick",
  wave_running: "Wave running",
  council: "Council",
  done: "Done",
}

/** The epic status pill: the stage in words, or "Idle" with no epic. */
export const pillLabel = (epic: typeof EpicSummary.Type | null): string =>
  epic === null ? "Idle" : (STAGE_LABELS[epic.stage] ?? epic.stage.replaceAll("_", " "))

export const ShellLogic = ShellDef.logic({
  init: ($) =>
    $.set({
      tab: $.props.tab,
      theme: $.props.theme,
      epic: null,
      inboxCount: 0,
      error: null,
      logOpen: false,
      log: [],
    }).run(LoadShell.make()),
  update: {
    SelectedTab: ($, { tab }) =>
      tab === $.model.tab ? $.model : $.evolve({ tab, log: pushLog($.model.log, `TabSelected ${tab}`) }),
    SteppedTab: ($, { delta }) => {
      const at = TAB_ORDER.indexOf($.model.tab)
      const tab = TAB_ORDER[(((at + delta) % TAB_ORDER.length) + TAB_ORDER.length) % TAB_ORDER.length] ?? $.model.tab
      return $.evolve({ tab, log: pushLog($.model.log, `TabSelected ${tab}`) })
    },
    LoadedShell: ($, { epic, inboxCount }) => $.evolve({ epic, inboxCount, error: null }),
    FailedShell: ($, { reason }) => $.evolve({ error: reason }),
    RequestedRefresh: ($) => $.run(LoadShell.make()),
    CycledTheme: ($) => {
      const theme = nextTheme($.model.theme)
      return $.evolve({ theme, log: pushLog($.model.log, `ThemeChanged ${theme}`) })
    },
    ChangedTheme: ($, { mode }) => $.evolve({ theme: mode, log: pushLog($.model.log, `ThemeChanged ${mode}`) }),
    ToggledLog: ($) => $.evolve({ logOpen: !$.model.logOpen }),
    ClearedLog: ($) => $.evolve({ log: [] }),
    ChangedGates: ($) => $.evolve({ log: pushLog($.model.log, "GateSettled") }).run(LoadShell.make()),
    PickedTaste: ($) => $.evolve({ log: pushLog($.model.log, "TasteShipped") }).run(LoadShell.make()),
    SteeredEpic: ($) => $.evolve({ log: pushLog($.model.log, "SteerSent") }).run(LoadShell.make()),
  },
  subscriptions: () => [
    Subscription.make("shell-refresh", "10s", () =>
      Stream.fromSchedule(Schedule.spaced("10 seconds")).pipe(Stream.map(() => ShellMessage.RequestedRefresh())),
    ),
  ],
})

export const ShellCommands = Layer.mergeAll(LoadShell.layer)
