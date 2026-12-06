import { OpenTui, OpenTuiCommand, OpenTuiSubscription } from "@effect/ui-opentui"
import { Component, Head, UiSchema } from "effect/ui"
import { ClimbCommands, ClimbLogic, ClimbMessage, budgetBar, percent, renderSparkline } from "../app/ui/logic/climb"
import { InboxCommands, InboxLogic, InboxMessage, firstGate } from "../app/ui/logic/inbox"
import { RigCommands, RigLogic, RigMessage } from "../app/ui/logic/rig"
import { TasteCommands, TasteLogic, TasteMessage, cardNumber, isOpen } from "../app/ui/logic/taste"
import { ShellCommands, ShellLogic, ShellMessage, pillLabel } from "../app/ui/logic/shell"
import { TAB_ORDER, type TabId } from "../app/ui/logic/types"
import { WavesCommands, WavesLogic, WavesMessage, proofHolds } from "../app/ui/logic/waves"

/**
 * The four terminal screens. Each one finishes a logic module from
 * `app/ui/logic/` with a terminal view, so the browser and the terminal run
 * the same `update`, Commands and Subscriptions. Only keys and layout live here.
 *
 * Colors are ANSI names, so the user's terminal theme picks the shades.
 */

const dim = { fg: "gray" } as const
const col = { flexDirection: "column" } as const

/* ----------------------------------------------------------------- Inbox */

export const InboxScreen = OpenTui.component(InboxLogic)
  .make({
    subscriptions: ({ model }) => {
      const pending = firstGate(model.rows, "pending")
      const confirming = firstGate(model.rows, "confirming")
      return [
        OpenTuiSubscription.shortcuts([
          // a / r pick a gate, y / n answer the question, so no key sends a write at once.
          ...(pending === undefined
            ? []
            : [
                { key: "a", message: InboxMessage.ChoseGate({ id: pending.item.id, choice: "approve" }) },
                { key: "r", message: InboxMessage.ChoseGate({ id: pending.item.id, choice: "reject" }) },
              ]),
          ...(confirming === undefined
            ? []
            : [
                { key: "y", message: InboxMessage.ConfirmedGate({ id: confirming.item.id }) },
                { key: "n", message: InboxMessage.CancelledGate({ id: confirming.item.id }) },
                { key: "escape", message: InboxMessage.CancelledGate({ id: confirming.item.id }) },
              ]),
          ...(model.epic !== null && model.epic.stage === "taste_pick"
            ? [{ key: "o", message: InboxMessage.OpenedTaste() }]
            : []),
          { key: "f", message: InboxMessage.RequestedRefresh() },
        ]),
      ]
    },
    view: (h, model) => {
      const waiting = model.rows.filter((r) => r.phase === "pending" || r.phase === "confirming" || r.phase === "inflight").length
      const heading = waiting === 0 ? "Nothing urgent." : waiting === 1 ? "One decision needs you." : `${waiting} decisions need you.`
      return h.box.style({ ...col, padding: 1 }).children(
        h.text(h.b(heading)),
        model.error !== null && h.text.style({ fg: "red" }).children(model.error),
        model.rows.map((row) =>
          h.box.style({ ...col, border: true, paddingLeft: 1, paddingRight: 1 }).title(row.item.kind).children(
            h.text(h.b(row.item.title)),
            h.text.style(dim).children(row.item.note),
            row.phase === "pending" && h.text("[a] approve   [r] reject"),
            row.phase === "confirming" &&
              h.text.style({ fg: "yellow" }).children(`${row.choice === "reject" ? "Reject" : "Approve"} this gate?  [y] confirm   [n] cancel`),
            row.phase === "inflight" && h.text.style({ fg: "yellow" }).children("Sending…"),
            row.phase === "approved" && h.text.style({ fg: "green" }).children("Approved"),
            row.phase === "rejected" && h.text.style({ fg: "red" }).children("Rejected"),
            row.error !== null && h.text.style({ fg: "red" }).children(row.error),
          ),
        ),
        model.loaded && model.rows.length === 0 && h.text.style({ fg: "green" }).children("All clear. No gate waits for you."),
        model.epic !== null &&
          model.epic.stage === "taste_pick" &&
          h.box.style({ ...col, border: true, paddingLeft: 1 }).title("Taste round").children(
            h.text(h.b("Four quiet options.")),
            h.text("Pick one direction to start the first wave.   [o] open the round"),
          ),
        h.text.style(dim).children("[1-4] tabs  [f] refresh  [t] theme  [q] quit"),
      )
    },
  })
  .pipe(Component.provide(InboxCommands))

/* ----------------------------------------------------------------- Taste */

export const TasteScreen = OpenTui.component(TasteLogic)
  .make({
    subscriptions: () => [
      OpenTuiSubscription.shortcuts([
        { key: "right", message: TasteMessage.MovedSelection({ delta: 1 }) },
        { key: "down", message: TasteMessage.MovedSelection({ delta: 1 }) },
        { key: "left", message: TasteMessage.MovedSelection({ delta: -1 }) },
        { key: "up", message: TasteMessage.MovedSelection({ delta: -1 }) },
        { key: "v", message: TasteMessage.FlippedPreview() },
        { key: "s", message: TasteMessage.RequestedShip() },
        { key: "f", message: TasteMessage.RequestedRefresh() },
      ]),
    ],
    view: (h, model) => {
      const round = model.round
      return h.box.style({ ...col, padding: 1 }).children(
        h.text(h.b(round === null ? "No taste round yet." : round.status === "picked" ? "Round shipped." : "Pick a direction.")),
        round !== null && h.text.style(dim).children(round.brief),
        model.error !== null && h.text.style({ fg: "red" }).children(model.error),
        model.shipError !== null && h.text.style({ fg: "red" }).children(model.shipError),
        round !== null &&
          round.cards.map((card, i) =>
            h.box
              .style({ ...col, border: true, paddingLeft: 1 })
              .title(`${cardNumber(i)}${card.key === model.selected ? "  ◀ selected" : ""}`)
              .children(
                h.text(h.b(card.direction)),
                // The blind rule: a family shows only after the round is picked.
                card.family !== null && h.text.style({ fg: "cyan" }).children(`Family: ${card.family}`),
                h.text.style(dim).children(card.verified ? "Checked on mobile and desktop" : "Not checked yet"),
              ),
          ),
        round !== null && h.text.style(dim).children(`Preview on the ${model.preview === "inbox" ? "Inbox" : "Waves"} screen   [v] flip`),
        isOpen(round) &&
          h.text.style({ fg: model.shipping ? "yellow" : model.selected === null ? "gray" : "green" }).children(
            model.shipping ? "Shipping…" : model.selected === null ? "Select a card with the arrow keys." : "[s] pick & ship",
          ),
        round !== null && round.status === "picked" && model.epic !== null && h.text.style({ fg: "green" }).children("Wave running."),
        h.text.style(dim).children("[1-4] tabs  [←/→] select  [f] refresh  [q] quit"),
      )
    },
  })
  .pipe(Component.provide(TasteCommands))

/* ----------------------------------------------------------------- Waves */

export const WavesScreen = OpenTui.component(WavesLogic)
  .make({
    subscriptions: () => [
      OpenTuiSubscription.shortcuts([
        { key: "down", message: WavesMessage.MovedCursor({ delta: 1 }) },
        { key: "up", message: WavesMessage.MovedCursor({ delta: -1 }) },
        { key: "j", message: WavesMessage.MovedCursor({ delta: 1 }) },
        { key: "k", message: WavesMessage.MovedCursor({ delta: -1 }) },
        { key: "return", message: WavesMessage.ToggledCursorWave() },
        { key: "space", message: WavesMessage.ToggledCursorWave() },
        { key: "f", message: WavesMessage.RequestedRefresh() },
      ]),
    ],
    view: (h, model) =>
      h.box.style({ ...col, padding: 1 }).children(
        h.text(h.b(model.epic === null ? "No epic is running." : model.epic.title)),
        model.error !== null && h.text.style({ fg: "red" }).children(model.error),
        model.waves.map((wave, i) => {
          const done = wave.tasks.filter((t) => t.status === "done").length
          const open = model.open.includes(wave.waveId)
          const council = wave.council === null ? "" : ` · council ${wave.council.approved}/${wave.council.total}`
          return h.box.style({ ...col, border: true, paddingLeft: 1 }).title(`${i === model.cursor ? "▶ " : ""}Wave ${wave.ordinal + 1} · ${wave.status}`).children(
            h.text(`${done} of ${wave.tasks.length} tasks${council}   ${open ? "[enter] hide" : "[enter] show"}`),
            open && wave.tasks.map((task) => h.text(`${task.status === "done" ? "✓" : "·"} ${task.title}`)),
            open && h.text.style(dim).children("Review ledger"),
            open && wave.ledger.map((row) => h.text(`  ${row.reviewer} · round ${row.round} · ${row.text}   ${row.severity} → ${row.decision}`)),
            wave.proof !== null &&
              h.text.style({ fg: proofHolds(wave.proof) ? "green" : "red" }).children(
                `${proofHolds(wave.proof) ? "Proof lock verified" : "Proof lock blocked"}: ${wave.proof.proven === null ? "no proof yet" : `${wave.proof.proven}${wave.proof.head === null ? "" : proofHolds(wave.proof) ? " = " : " ≠ "}${wave.proof.head ?? ""}`}`,
              ),
          )
        }),
        model.loaded && model.waves.length === 0 && h.text.style(dim).children("No wave has started."),
        h.text.style(dim).children("[1-4] tabs  [↑/↓] move  [enter] open  [f] refresh  [q] quit"),
      ),
  })
  .pipe(Component.provide(WavesCommands))

/* ------------------------------------------------------------------- Rig */

export const RigScreen = OpenTui.component(RigLogic)
  .make({
    subscriptions: () => [
      OpenTuiSubscription.shortcuts([
        // The shell owns the theme and the log. The page asks, and the shell answers.
        { key: "t", message: RigMessage.CycledTheme() },
        { key: "l", message: RigMessage.ToggledLog() },
        { key: "f", message: RigMessage.RequestedRefresh() },
      ]),
    ],
    view: (h, model) =>
      h.box.style({ ...col, padding: 1 }).children(
        h.text(h.b("Pull-mode runners")),
        model.error !== null && h.text.style({ fg: "red" }).children(model.error),
        model.leases.map((lease) =>
          h.text(
            `${lease.expired || lease.status !== "active" ? "○" : "●"} ${lease.runnerId}  ${lease.harness}  ${lease.expired ? "expired" : lease.status}  ${lease.taskId}`,
          ),
        ),
        model.loaded && model.leases.length === 0 && h.text.style(dim).children("No runner holds a lease."),
        h.text(h.b("Nightly hindsight digest")),
        model.digests.map((digest) =>
          h.box.style({ ...col, border: true, paddingLeft: 1 }).title(digest.title).children(
            h.text(digest.summary),
            digest.categories.length > 0 && h.text.style(dim).children(digest.categories.map((c) => `${c.category} ×${c.count}`).join(" · ")),
          ),
        ),
        model.loaded && model.digests.length === 0 && h.text.style(dim).children("No digest was recorded yet."),
        h.text(h.b("Display")),
        h.text(`Theme: ${h.props.theme}   Message log: ${h.props.logOpen ? "shown" : "hidden"}`),
        h.text.style(dim).children("[1-4] tabs  [c] climb  [t] theme  [l] message log  [f] refresh  [q] quit"),
      ),
  })
  .pipe(Component.provide(RigCommands))

/* ----------------------------------------------------------------- Climb */

/** The climb overlay. It stays mounted and draws nothing until `c` opens it. */
export const ClimbScreen = OpenTui.component(ClimbLogic)
  .make({
    subscriptions: ({ model }) => [
      OpenTuiSubscription.shortcuts([
        { key: "c", message: ClimbMessage.ToggledOpen() },
        ...(model.open
          ? [
              { key: "escape", message: ClimbMessage.ToggledOpen() },
              { key: "f", message: ClimbMessage.RequestedRefresh() },
            ]
          : []),
      ]),
    ],
    view: (h, model) => {
      const climb = model.climb
      if (!model.open) return h.box.style({ ...col })
      return h.box.style({ ...col, border: true, paddingLeft: 1, paddingRight: 1 }).title("Climb").children(
        model.error !== null && h.text.style({ fg: "red" }).children(model.error),
        climb === null && h.text.style(dim).children(model.loaded ? "No climb has started." : "Loading…"),
        climb !== null && h.text(h.b(climb.title)),
        climb !== null && h.text.style(dim).children(`${climb.status} · ${climb.mode}`),
        climb !== null &&
          h.text(
            `${climb.metricName} (${climb.metricDirection})  best ${climb.bestScore === null ? "–" : climb.bestScore}  ${renderSparkline(climb.scores)}`,
          ),
        climb !== null && h.text(`Budget ${budgetBar(climb.rungsUsed, climb.budgetRungs)} ${climb.rungsUsed}/${climb.budgetRungs}`),
        climb !== null &&
          h.text.style({ fg: climb.stallLevel === null ? "green" : "yellow" }).children(
            `Stall ${climb.stallLevel ?? "none"} (${climb.stallCount})   holdout ${climb.holdoutDue ? "due" : "ok"}   simplify ${climb.simplifyDue ? "due" : "ok"}   frontier ${climb.frontierSize}`,
          ),
        climb !== null &&
          climb.lanes.map((lane) =>
            h.text(`  ${lane.lane.padEnd(15)} ${percent(lane.keepRate).padStart(4)} kept  ${lane.kept}/${lane.total}`),
          ),
        h.text.style(dim).children("[f] refresh  [c/esc] close"),
      )
    },
  })
  .pipe(Component.provide(ClimbCommands))

/* ----------------------------------------------------------------- Shell */

/** A message only the terminal has. */
const TuiMessage = UiSchema.TaggedEnum({ RequestedQuit: {} })

const TAB_LABELS: Readonly<Record<TabId, string>> = { inbox: "Inbox", taste: "Taste", waves: "Waves", rig: "Rig" }

/**
 * The terminal shell: four tabs, the badge, the epic pill, the theme and the
 * message log, all from `ShellLogic`. Keys `1`-`4` pick a tab, `q` quits.
 */
export const TuiApp = OpenTui.component(ShellLogic, { message: TuiMessage })
  .make({
    update: { RequestedQuit: ($) => $.run(OpenTuiCommand.quit()) },
    subscriptions: ({ model }) => [
      OpenTuiSubscription.shortcuts([
        { key: "1", message: ShellMessage.SelectedTab({ tab: "inbox" }) },
        { key: "2", message: ShellMessage.SelectedTab({ tab: "taste" }) },
        { key: "3", message: ShellMessage.SelectedTab({ tab: "waves" }) },
        { key: "4", message: ShellMessage.SelectedTab({ tab: "rig" }) },
        { key: "tab", message: ShellMessage.SteppedTab({ delta: 1 }) },
        { key: "tab", shift: true, message: ShellMessage.SteppedTab({ delta: -1 }) },
        // The Rig screen asks for the theme itself, so the key has one owner per tab.
        ...(model.tab === "rig" ? [] : [{ key: "t", message: ShellMessage.CycledTheme() }]),
        { key: "q", message: TuiMessage.RequestedQuit() },
      ]),
    ],
    head: ({ model }) => [Head.title(`${TAB_LABELS[model.tab]} · Jstack`)],
    view: (h, model) =>
      h.box.style({ ...col }).children(
        h.text(h.b("Jstack"), "  ", h.span.style(dim).children("Executor console"), "   ", h.b(`[${pillLabel(model.epic)}]`), `   theme: ${model.theme}   [c] climb`),
        h.text(
          TAB_ORDER.map((tab, i) => {
            const label = `${i + 1} ${TAB_LABELS[tab]}${tab === "inbox" ? ` (${model.inboxCount})` : ""}`
            return h.span.style(tab === model.tab ? { fg: "cyan" } : dim).children(tab === model.tab ? `[${label}]  ` : ` ${label}   `)
          }),
        ),
        model.error !== null && h.text.style({ fg: "red" }).children(model.error),
        ClimbScreen(h, { key: "climb" }),
        model.tab === "inbox" &&
          InboxScreen(h, {
            key: "inbox",
            onEmit: {
              ChangedGates: () => ShellMessage.ChangedGates(),
              SteeredEpic: () => ShellMessage.SteeredEpic(),
              RequestedTab: ({ tab }) => ShellMessage.SelectedTab({ tab }),
            },
          }),
        model.tab === "taste" && TasteScreen(h, { key: "taste", onEmit: { PickedTaste: () => ShellMessage.PickedTaste() } }),
        model.tab === "waves" && WavesScreen(h, { key: "waves" }),
        model.tab === "rig" &&
          RigScreen(h, {
            key: "rig",
            props: { theme: model.theme, logOpen: model.logOpen },
            onEmit: { CycledTheme: () => ShellMessage.CycledTheme(), ToggledLog: () => ShellMessage.ToggledLog() },
          }),
        model.logOpen &&
          h.box.style({ ...col, border: true, paddingLeft: 1 }).title("Message log").children(
            model.log.length === 0 ? h.text.style(dim).children("no messages yet") : model.log.slice(-8).map((entry) => h.text(entry)),
          ),
      ),
  })
  .pipe(Component.provide(ShellCommands))
