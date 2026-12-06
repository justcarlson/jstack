import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { TasteCommands, TasteLogic, TasteMessage, cardNumber, isOpen } from "../logic/taste"

/** Which little wireframe a direction draws. Unknown names fall back to the first. */
const miniOf = (direction: string): "mA" | "mB" | "mC" | "mD" => {
  const d = direction.toLowerCase()
  if (d.includes("dense")) return "mB"
  if (d.includes("split")) return "mC"
  if (d.includes("timeline")) return "mD"
  return "mA"
}

export const Taste = Html.component(TasteLogic)
  .make({
    view: (h, model) => {
      const round = model.round
      const picked = round !== null && round.status === "picked"
      const locked = model.shipping || picked
      const wave = model.preview === "waves"
      return h.section.attr("aria-labelledby", "taste-title").children(
        h.header.class("head").children(
          h.h2.attr("id", "taste-title").children(picked ? "Shipped." : "Four quiet options."),
          h.p.children(
            round === null
              ? "No taste round is open."
              : picked
                ? "The direction is chosen and the first wave runs. The makers are shown."
                : round.brief,
          ),
        ),
        h.div.class("stack").children(
          model.error !== null && h.p.class("err").attr("role", "alert").children(model.error),
          round !== null &&
            h.div
              .class("gallery")
              .attr("role", "group")
              .attr("aria-label", "Taste options")
              .attr("data-locked", locked ? "true" : "false")
              .attr("data-shipped", picked ? "true" : "false")
              .children(
                round.cards.map((card, index) =>
                  h.article
                    .class("var")
                    .attr("data-card", card.key)
                    .attr("data-selected", model.selected === card.key ? "true" : "false")
                    .on("click", TasteMessage.SelectedCard({ key: card.key }))
                    .children(
                      h.div.class("vhead").children(
                        h.span.class("vid").children(cardNumber(index)),
                        // Blind until the round is picked. The logic clears the family before that.
                        card.family !== null && h.span.class("vfam").attr("data-family", "true").children(card.family),
                      ),
                      h.div.class(`mini ${miniOf(card.direction)}`).attr("aria-hidden", "true").children(
                        h.div.class("mv").children(
                          wave ? [h.i.class("hot s"), h.i.class("ok"), h.i.class("acc")] : [h.i.class("s"), h.i.class("hot"), h.i.class("acc"), h.i],
                        ),
                      ),
                      h.span.class("vcap").children(`${card.direction}${card.verified ? " · checked" : ""}`),
                      h.div.class("vact").children(
                        h.button
                          .class("btn")
                          .attr("type", "button")
                          .attr("data-act", "select")
                          .attr("aria-pressed", model.selected === card.key ? "true" : "false")
                          .attr("aria-disabled", locked ? "true" : "false")
                          .on("click", TasteMessage.SelectedCard({ key: card.key }))
                          .children(model.selected === card.key ? "Selected" : "Select"),
                        h.button
                          .class("btn")
                          .attr("type", "button")
                          .attr("data-act", "flip")
                          .on("click", TasteMessage.FlippedPreview())
                          .children(wave ? "Show inbox" : "Show waves"),
                      ),
                    ),
                ),
              ),
          isOpen(round) &&
            h.div.class("shipbar").children(
              h.button
                .class("btn solid")
                .attr("type", "button")
                .attr("data-act", "ship")
                .attr("aria-disabled", model.selected === null || model.shipping ? "true" : "false")
                .on("click", TasteMessage.RequestedShip())
                .children(model.shipping ? "Shipping…" : "Pick & ship"),
              h.p.children(
                model.selected === null ? "Select one option to enable shipping." : `${cardNumber(round.cards.findIndex((c) => c.key === model.selected))} is ready to ship.`,
              ),
            ),
          model.shipError !== null && h.p.class("err").attr("role", "alert").children(model.shipError),
          isOpen(round) &&
            h.label.class("card").children(
              h.span.class("eyebrow").children("Steer (optional)"),
              h.input
                .class("field")
                .attr("type", "text")
                .attr("aria-label", "Steer note for the pick")
                .value(model.steer)
                .on("input", ({ value }) => TasteMessage.ChangedSteer({ note: value }))
                .on("change", ({ value }) => TasteMessage.ChangedSteer({ note: value })),
            ),
          picked &&
            h.article.class("card").attr("role", "status").children(
              h.span.class("eyebrow").children("Epic"),
              h.h3.class("verdict ok").children("Wave running"),
              h.p.children("The first wave started with the direction you picked."),
            ),
          model.loaded && round === null && h.article.class("card quiet").children(h.h3.children("Nothing to pick."), h.p.children("A round opens when the epic reaches its taste step.")),
        ),
      )
    },
  })
  .pipe(Component.provide(TasteCommands))
