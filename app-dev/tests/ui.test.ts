import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Locator, Story, TestHost } from "effect/ui/testing"
import { DemoExecutorAppClient } from "../../app/ui/ExecutorAppClient"
import { InboxEvents, InboxMessage, LoadInbox, ResolveGate } from "../../app/ui/logic/inbox"
import { ShellLogic, ShellMessage, LoadShell } from "../../app/ui/logic/shell"
import { nextTheme, type GateItem } from "../../app/ui/logic/types"
import { Inbox } from "../../app/ui/routes/Inbox"
import { Taste } from "../../app/ui/routes/Taste"

const gate: GateItem = {
  id: "gate-1",
  kind: "hard_gate",
  epicId: "epic-demo",
  taskId: "t-2",
  title: "Update production OAuth redirect URI to /v2/callback",
  note: "Approve once the old one is retired.",
}

const button = (name: string) => HtmlLocator.role("button", { name })
const card = (key: string) => Locator.attr("data-card", key)
const family = Locator.attr("data-family", "true")
const gateRow = (phase: string) => Locator.attr("data-phase", phase)

// The host sits beneath the client Layer, so the client's fibers run on the host's scheduler.
layer(DemoExecutorAppClient(0).pipe(Layer.provideMerge(TestHost.layer())), { buildPerTest: true })("jstack web app", (it) => {
  it.effect("a gate asks twice: Approve opens a confirmation, Yes settles it", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Inbox, {})
      yield* play.expect(gateRow("pending")).toExist()
      yield* play.click(button("Approve"))
      yield* play.expect(gateRow("confirming")).toExist()
      yield* play.click(button("Yes, approve"))
      yield* play.expect(gateRow("approved")).toExist()
    }),
  )

  it.effect("Escape closes the confirmation and sends nothing", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Inbox, {})
      yield* play.click(button("Reject"))
      yield* play.expect(gateRow("confirming")).toExist()
      yield* play.press("Escape")
      yield* play.expect(gateRow("pending")).toExist()
      yield* play.expect(button("Approve")).toExist()
    }),
  )

  it.effect("the blind taste gallery hides the makers until the pick ships", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Taste, {})
      yield* play.expect(card("v01")).toExist()
      yield* play.expect(family).toBeAbsent()

      yield* play.click(button("Select").pipe(Locator.inside(card("v02"))))
      yield* play.click(button("Pick & ship"))
      yield* play.expect(family).toExist()
      yield* play.expect(Locator.attr("data-shipped", "true")).toExist()
      yield* play.expect(HtmlLocator.role("status")).toHaveText(/Wave running/)
    }),
  )
})

describe("the inbox gate flow as a Story", () => {
  it.effect("a second Yes while a write runs sends nothing", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(Inbox, {})
      s.resolve(LoadInbox, InboxMessage.LoadedInbox({ epic: null, items: [gate] }))
      s.send(InboxMessage.ChoseGate({ id: gate.id, choice: "approve" }))
      s.send(InboxMessage.ConfirmedGate({ id: gate.id })).expectExact(ResolveGate).keepPending(ResolveGate)
      assert.strictEqual(s.model.rows[0]?.phase, "inflight")

      // The double click: the row is inflight, so no second write starts.
      s.send(InboxMessage.ConfirmedGate({ id: gate.id }))
      assert.strictEqual(s.pending.length, 1)

      s.resolve(ResolveGate, InboxMessage.SettledGate({ id: gate.id, outcome: "cleared" }))
      assert.strictEqual(s.model.rows[0]?.phase, "approved")
      s.emitted(InboxEvents.ChangedGates())
    }),
  )

  it.effect("a webhook that settles the gate first wins, and the late reply changes nothing", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(Inbox, {})
      s.resolve(LoadInbox, InboxMessage.LoadedInbox({ epic: null, items: [gate] }))
      s.send(InboxMessage.ChoseGate({ id: gate.id, choice: "reject" }))
      s.send(InboxMessage.ConfirmedGate({ id: gate.id })).expectExact(ResolveGate).keepPending(ResolveGate)

      // The refresh sees the gate gone before the write answers.
      s.send(InboxMessage.RequestedRefresh())
      s.resolve(LoadInbox, InboxMessage.LoadedInbox({ epic: null, items: [] }))
      assert.strictEqual(s.model.rows[0]?.phase, "rejected")

      s.resolve(ResolveGate, InboxMessage.SettledGate({ id: gate.id, outcome: "denied" }))
      assert.strictEqual(s.model.rows[0]?.phase, "rejected")
      assert.strictEqual(s.model.rows.length, 1)
    }),
  )

  it("never has two writes pending for one gate, in any order of clicks and replies", () => {
    const { states } = Story.explore(Inbox, {}, {
      messages: [
        InboxMessage.ChoseGate({ id: gate.id, choice: "approve" }),
        InboxMessage.ConfirmedGate({ id: gate.id }),
        InboxMessage.CancelledGate({ id: gate.id }),
      ],
      commands: [
        [LoadInbox, {
          success: () => [
            InboxMessage.LoadedInbox({ epic: null, items: [gate] }),
            InboxMessage.LoadedInbox({ epic: null, items: [] }),
          ],
        }],
        [ResolveGate, { success: () => [InboxMessage.SettledGate({ id: gate.id, outcome: "cleared" })] }],
      ],
      invariant: (story) => story.pending.filter((p) => p.command.name === ResolveGate.name).length <= 1,
      depth: 5,
    })
    assert.isAbove(states, 1)
  })
})

describe("the theme cycle", () => {
  const Probe = Html.component(ShellLogic).make({ view: (h) => h.div })

  it.effect("goes auto, light, dark, then back to auto", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(Probe, { tab: "inbox", theme: "auto" })
      s.resolve(LoadShell, ShellMessage.LoadedShell({ epic: null, inboxCount: 1 }))
      const seen = [s.model.theme]
      for (let i = 0; i < 3; i++) {
        s.send(ShellMessage.CycledTheme())
        seen.push(s.model.theme)
      }
      assert.deepStrictEqual(seen, ["auto", "light", "dark", "auto"])
      assert.deepStrictEqual(["auto", "light", "dark"].map((m) => nextTheme(m as "auto")), ["light", "dark", "auto"])
    }),
  )
})
