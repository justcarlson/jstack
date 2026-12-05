import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { WavesCommands, WavesLogic, WavesMessage, proofHolds } from "../logic/waves"
import type { WaveView } from "../logic/types"

const stateClass = (status: string): string => (status === "done" ? "state ok" : status === "running" ? "state hot" : "state")

const summaryOf = (wave: WaveView): string => {
  const done = wave.tasks.filter((t) => t.status === "done").length
  const council = wave.council === null ? "" : ` · council ${wave.council.approved}/${wave.council.total}`
  return `${done} of ${wave.tasks.length} tasks${council}`
}

export const Waves = Html.component(WavesLogic)
  .make({
    view: (h, model) =>
      h.section.attr("aria-labelledby", "waves-title").children(
        h.header.class("head").children(
          h.h2.attr("id", "waves-title").children("Waves & proof"),
          h.p.children("Open a wave for its tasks, review ledger and proof."),
        ),
        h.div.class("stack").children(
          model.error !== null && h.p.class("err").attr("role", "alert").children(model.error),
          model.waves.map((wave) => {
            const open = model.open.includes(wave.waveId)
            return h.details
              .class("wave")
              .attr("data-wave", wave.waveId)
              .attr("data-open", open ? "true" : "false")
              .open(open)
              .children(
                // The Model owns the open state. The click is stopped so the browser does not flip it twice.
                h.summary
                  .attr("aria-expanded", open ? "true" : "false")
                  .on("click", WavesMessage.ToggledWave({ id: wave.waveId }), { preventDefault: true })
                  .children(
                    h.h3.children(`Wave ${wave.ordinal + 1}`),
                    h.span.class(stateClass(wave.status)).children(wave.status),
                    h.span.class("sum").children(summaryOf(wave)),
                  ),
                open &&
                  h.div.class("body").children(
                    wave.tasks.map((task) => h.p.children(`${task.title} · ${task.status}`)),
                    wave.ledger.length > 0 &&
                      h.ul.class("ledger").attr("aria-label", "Review ledger").children(
                        wave.ledger.map((row) =>
                          h.li.children(
                            h.span.children(`${row.reviewer} · round ${row.round} · ${row.text}`),
                            h.span.children(`${row.severity} → ${row.decision}`),
                          ),
                        ),
                      ),
                  ),
              )
          }),
          model.waves.map((wave) =>
            wave.proof === null
              ? false
              : h.article
                  .class("lock")
                  .attr("data-state", proofHolds(wave.proof) ? "verified" : "blocked")
                  .attr("data-lock", wave.waveId)
                  .children(
                    h.span.class("eyebrow").children(`Wave ${wave.ordinal + 1} proof lock`),
                    h.span.class("sha").children(
                      wave.proof.proven === null ? "no proof yet" : `${wave.proof.proven}${wave.proof.head === null ? "" : proofHolds(wave.proof) ? " = " : " ≠ "}${wave.proof.head ?? ""}`,
                    ),
                    h.p.children(
                      proofHolds(wave.proof)
                        ? "Verified: the proof was made on the head the PR has now."
                        : "Blocked: the head moved or no proof exists. Merge stays shut.",
                    ),
                  ),
          ),
          model.loaded && model.waves.length === 0 && h.article.class("card quiet").children(h.h3.children("No waves yet."), h.p.children("They appear once the epic plans its first wave.")),
        ),
      ),
  })
  .pipe(Component.provide(WavesCommands))
