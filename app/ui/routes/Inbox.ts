import { Component } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { InboxCommands, InboxLogic, InboxMessage, firstGate, type GateRow } from "../logic/inbox"

const EYEBROWS: Readonly<Record<GateRow["phase"], string>> = {
  pending: "Needs you",
  confirming: "Needs you",
  inflight: "Sending",
  approved: "Approved",
  rejected: "Rejected",
}

const eyebrowOf = (row: GateRow): string => EYEBROWS[row.phase]

export const Inbox = Html.component(InboxLogic)
  .make({
    // Escape closes the open confirmation. It is listed only while one is open.
    subscriptions: ({ model }) => {
      const confirming = firstGate(model.rows, "confirming")
      return [
        confirming !== undefined &&
          HtmlSubscription.keySequences([
            { key: "Escape", message: InboxMessage.CancelledGate({ id: confirming.item.id }), whileTyping: true },
          ]),
      ]
    },
    view: (h, model) => {
      const waiting = model.rows.filter((row) => row.phase !== "approved" && row.phase !== "rejected").length
      const heading = waiting === 0 ? "Nothing urgent." : waiting === 1 ? "One decision needs you." : `${waiting} decisions need you.`
      const taste = model.epic !== null && model.epic.stage === "taste_pick"
      return h.section.attr("aria-labelledby", "inbox-title").children(
        h.header.class("head").children(
          h.h2.attr("id", "inbox-title").children(heading),
          h.p.children(
            model.epic === null
              ? "No epic is running."
              : `${model.epic.title} · ${model.epic.tasksDone} of ${model.epic.tasksTotal} tasks done`,
          ),
        ),
        h.div.class("stack").children(
          model.error !== null && h.p.class("err").attr("role", "alert").children(model.error),
          model.rows.map((row) =>
            h.article
              .class("gate")
              .attr("data-phase", row.phase)
              .attr("data-gate", row.item.id)
              .children(
                h.span.class("eyebrow").children(eyebrowOf(row)),
                h.h3.children(row.item.title),
                row.item.note !== "" && h.p.children(row.item.note),
                row.item.pr !== null &&
                  h.p.class("mono").attr("data-merge", row.item.pr).children(
                    `${row.item.pr} · Tier ${row.item.tier} · proof ${row.item.proof}${row.item.headSha === null ? "" : ` · ${row.item.headSha.slice(0, 7)}`}`,
                  ),
                row.item.paths.length > 0 && h.p.class("mono").attr("data-paths", "protected").children(row.item.paths.join(" · ")),
                row.phase === "pending" &&
                  h.div.class("acts").children(
                    h.button
                      .class("btn solid")
                      .attr("type", "button")
                      .attr("data-act", "approve")
                      .on("click", InboxMessage.ChoseGate({ id: row.item.id, choice: "approve" }))
                      .children("Approve"),
                    row.item.proof === "missing" &&
                      h.button
                        .class("btn")
                        .attr("type", "button")
                        .attr("data-act", "approve-without-proof")
                        .on("click", InboxMessage.ChoseGate({ id: row.item.id, choice: "approve_without_proof" }))
                        .children("Approve without proof"),
                    h.button
                      .class("btn")
                      .attr("type", "button")
                      .attr("data-act", "reject")
                      .on("click", InboxMessage.ChoseGate({ id: row.item.id, choice: "reject" }))
                      .children("Reject"),
                  ),
                (row.phase === "confirming" || row.phase === "inflight") &&
                  h.div.class("dlg").attr("role", "group").attr("aria-label", "Confirm").children(
                    h.h4.children(row.choice === "reject" ? "Reject this gate?" : row.choice === "approve_without_proof" ? "Approve with no proof pack?" : "Approve this gate?"),
                    h.p.children(
                      row.choice === "reject"
                        ? "The epic is told this was denied."
                        : row.choice === "approve_without_proof"
                          ? "No proof pack covers this head. The override is audited, then the merge is tried."
                          : "The epic is told this was cleared and carries on.",
                    ),
                    h.div.class("acts").children(
                      h.button
                        .class("btn solid")
                        .attr("type", "button")
                        .attr("data-act", "confirm")
                        .attr("aria-disabled", row.phase === "inflight" ? "true" : "false")
                        .on("click", InboxMessage.ConfirmedGate({ id: row.item.id }))
                        .children(row.choice === "reject" ? "Yes, reject" : row.choice === "approve_without_proof" ? "Yes, approve without proof" : "Yes, approve"),
                      h.button
                        .class("btn")
                        .attr("type", "button")
                        .attr("data-act", "cancel")
                        .attr("aria-disabled", row.phase === "inflight" ? "true" : "false")
                        // The logic ignores a cancel once the write is in flight.
                        .on("click", InboxMessage.CancelledGate({ id: row.item.id }))
                        .children("Cancel"),
                    ),
                    row.phase === "inflight" &&
                      h.p.class("fly").attr("role", "status").children(h.i, "Sending to the server…"),
                  ),
                (row.phase === "approved" || row.phase === "rejected") &&
                  h.p.class("verdict ok").attr("role", "status").children(
                    row.phase === "approved" ? "Approved. The epic carries on." : "Rejected. The epic was told.",
                  ),
                row.error !== null && h.p.class("err").attr("role", "alert").children(row.error),
              ),
          ),
          model.loaded && model.rows.length === 0 && h.article.class("card quiet").children(h.h3.children("All clear."), h.p.children("No gate waits for you.")),
          taste &&
            h.article.class("card").attr("data-card", "taste-link").children(
              h.div.class("row").children(
                h.div.children(h.span.class("eyebrow").children("Taste round"), h.h3.children("Four quiet options."), h.p.children("Pick one direction to start the first wave.")),
                h.button.class("btn solid").attr("type", "button").on("click", InboxMessage.OpenedTaste()).children("Open the round"),
              ),
            ),
          model.epic !== null &&
            h.form
              .class("card")
              .attr("data-card", "steer")
              .on("submit", InboxMessage.SubmittedSteer(), { preventDefault: true })
              .children(
                h.span.class("eyebrow").children("Steer"),
                h.h3.children(`Leave a note for ${model.epic.title}.`),
                model.epics.length > 1 &&
                  h.select
                    .class("field")
                    .attr("aria-label", "Target epic")
                    .attr("aria-disabled", model.steering ? "true" : "false")
                    .value(model.selectedEpicId ?? model.epic?.epicId ?? "")
                    .on("change", ({ value }) => InboxMessage.SelectedEpic({ epicId: value }))
                    .children(model.epics.map((e) => h.option.attr("value", e.epicId).children(e.title))),
                h.input
                  .class("field")
                  .attr("type", "text")
                  .attr("aria-label", "Steer note")
                  .attr("placeholder", "Prefer fewer screens…")
                  .value(model.steerNote)
                  .on("input", ({ value }) => InboxMessage.ChangedSteer({ note: value }))
                  .on("change", ({ value }) => InboxMessage.ChangedSteer({ note: value })),
                h.div.class("acts").children(
                  h.button
                    .class("btn solid")
                    .attr("type", "submit")
                    .attr("aria-disabled", model.steering || model.steerNote.trim() === "" ? "true" : "false")
                    .children(model.steering ? "Sending…" : "Send note"),
                ),
                model.steerError !== null && h.p.class("err").attr("role", "alert").children(model.steerError),
                model.steerAcked && h.p.class("note").attr("role", "status").children("Sent. The epic will read it at its next step."),
                model.epic.notes.length > 0 &&
                  h.ul.class("notes").attr("aria-label", "Recent notes").children(
                    model.epic.notes.map((n) => h.li.attr("data-note", n.id).children(n.note)),
                  ),
              ),
        ),
      )
    },
  })
  .pipe(Component.provide(InboxCommands))
