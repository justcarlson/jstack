import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { RigCommands, RigLogic, RigMessage } from "../logic/rig"

export const Rig = Html.component(RigLogic)
  .make({
    view: (h) =>
      h.section.attr("aria-labelledby", "rig-title").children(
        h.header.class("head").children(
          h.h2.attr("id", "rig-title").children("Display"),
          h.p.children("How the console looks on this device."),
        ),
        h.article.class("card quiet").attr("data-card", "display").children(
          h.div.class("row").children(
            h.div.children(
              h.span.class("eyebrow").children("Display"),
              h.h3.children(`Theme: ${h.props.theme}`),
              h.p.children("Auto follows your system. Light and dark are fixed."),
            ),
            h.button.class("btn").attr("type", "button").attr("data-act", "theme").on("click", RigMessage.CycledTheme()).children("Change theme"),
          ),
          h.div.class("acts").children(
            h.button
              .class("btn")
              .attr("type", "button")
              .attr("data-act", "log")
              .attr("aria-pressed", h.props.logOpen ? "true" : "false")
              .on("click", RigMessage.ToggledLog())
              .children(h.props.logOpen ? "Hide message log" : "Show message log"),
          ),
        ),
      ),
  })
  .pipe(Component.provide(RigCommands))
