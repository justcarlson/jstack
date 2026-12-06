import { Layer, Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { ThemeMode } from "./types"

export const RigMessage = UiSchema.TaggedEnum({
  CycledTheme: {},
  ToggledLog: {},
})

export const RigEvents = UiSchema.TaggedEnum({
  /** The shell owns the theme and the log, so the page asks it. */
  CycledTheme: {},
  ToggledLog: {},
})

const RigDef = Component.define({
  name: "Rig",
  // The shell owns these two. The page shows them and asks to change them.
  props: Schema.Struct({ theme: ThemeMode, logOpen: Schema.Boolean }),
  model: Schema.Struct({}),
  message: RigMessage,
  events: RigEvents,
})

export const RigLogic = RigDef.logic({
  init: ($) => $.set({}),
  update: {
    CycledTheme: ($) => $.emit(RigEvents.CycledTheme()),
    ToggledLog: ($) => $.emit(RigEvents.ToggledLog()),
  },
})

export const RigCommands = Layer.empty
