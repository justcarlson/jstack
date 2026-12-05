import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { RigCommands, RigLogic, RigMessage } from "../logic/rig"

export const Rig = Html.component(RigLogic)
  .make({
    view: (h, model) =>
      h.section.attr("aria-labelledby", "rig-title").children(
        h.header.class("head").children(
          h.h2.attr("id", "rig-title").children("Rig & hindsight"),
          h.p.children("Runners that pull work, and what the nightly digest learned."),
        ),
        h.div.class("two").children(
          h.article.class("card").attr("data-card", "runners").children(
            h.span.class("eyebrow").children("Pull-mode runners"),
            model.error !== null && h.p.class("err").attr("role", "alert").children(model.error),
            model.leases.map((lease) =>
              h.div.class("runner").attr("data-runner", lease.runnerId).children(
                h.span.class(lease.expired || lease.status !== "active" ? "led off" : "led"),
                h.strong.children(lease.runnerId),
                h.span.class("st").children(lease.expired ? "expired" : lease.status),
                lease.note !== "" && h.small.children(lease.note),
              ),
            ),
            model.loaded && model.leases.length === 0 && h.p.children("No runner holds a lease."),
          ),
          h.article.class("card").attr("data-card", "hindsight").children(
            h.span.class("eyebrow").children("Nightly hindsight"),
            model.digests.map((digest) =>
              h.div.attr("data-digest", digest.digestId).children(
                h.h3.children(digest.title),
                h.p.children(digest.summary),
                digest.categories.length > 0 &&
                  h.p.class("mono").children(digest.categories.map((c) => `${c.category} ×${c.count}`).join(" · ")),
              ),
            ),
            model.loaded && model.digests.length === 0 && h.p.children("No digest was recorded yet."),
          ),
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
