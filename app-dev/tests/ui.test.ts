import { assert, describe, it, layer } from "@effect/vitest"
// oxlint-disable-next-line executor/no-vitest-import -- vi.mock only hoists when imported from vitest itself.
import { vi } from "vitest"
import { Effect, Exit, Layer } from "effect"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Locator, Story, TestHost } from "effect/ui/testing"
import { DemoExecutorAppClient, ExecutorAppClient } from "../../app/ui/ExecutorAppClient"
import { ExecutorAppClientLive } from "../../app/ui/ExecutorAppClientLive"
import { InboxEvents, InboxMessage, LoadInbox, ResolveGate } from "../../app/ui/logic/inbox"
import { LoadTaste, TasteMessage } from "../../app/ui/logic/taste"
import type { GateItem, TasteRoundView } from "../../app/ui/logic/types"
import { Inbox } from "../../app/ui/routes/Inbox"
import { Taste } from "../../app/ui/routes/Taste"
import { Waves } from "../../app/ui/routes/Waves"

// The live client reads the host bridge; this one answers from a table of envelopes.
const bridge = vi.hoisted(() => ({ answers: {} as Record<string, unknown> }))
vi.mock("apps/client", () => ({
  queryReference: (name: string) => name,
  createAppClient: () => ({
    dispose: async () => {},
    query: async (name: string) => {
      // oxlint-disable-next-line executor/no-try-catch-or-throw -- the bridge's own transport failure.
      if (bridge.answers[name] === "down") throw "502"
      return bridge.answers[name]
    },
  }),
}))

const gate: GateItem = { id: "gate-1", kind: "hard_gate", epicId: "epic-demo", taskId: "t-2", title: "Update the OAuth redirect URI", note: "Approve once the old one is retired." }

const button = (name: string) => HtmlLocator.role("button", { name })
const card = (key: string) => Locator.attr("data-card", key)
const gateRow = (phase: string) => Locator.attr("data-phase", phase)
const wave = (id: string) => Locator.attr("data-wave", id)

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

  it.effect("the blind taste gallery hides the makers until the pick ships", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Taste, {})
      const family = Locator.attr("data-family", "true")
      yield* play.expect(card("v01")).toExist()
      yield* play.expect(family).toBeAbsent()
      yield* play.click(button("Select").pipe(Locator.inside(card("v02"))))
      yield* play.click(button("Pick & ship"))
      yield* play.expect(family).toExist()
      yield* play.expect(HtmlLocator.role("status")).toHaveText(/Wave running/)
    }),
  )

  it.effect("a running wave opens, and a clicked wave opens too", () =>
    Effect.gen(function* () {
      const root = yield* TestHost.mount(Waves, {})
      yield* TestHost.settle
      assert.strictEqual(root.get(wave("wave-1"))?.props?.["open"], true)
      const summary = root.get(Locator.tag("summary").pipe(Locator.inside(wave("wave-0"))))
      if (summary !== undefined) Locator.fire(summary, "click")
      yield* TestHost.settle
      assert.strictEqual(root.get(wave("wave-0"))?.props?.["open"], true)
    }),
  )
})

describe("the inbox gate flow as a Story", () => {
  const failed = InboxMessage.FailedGate({ id: gate.id, reason: "not pending" })
  const gone = InboxMessage.LoadedInbox({ epic: null, items: [] })
  const start = Effect.gen(function* () {
    const s = yield* Story.make(Inbox, {})
    s.resolve(LoadInbox, InboxMessage.LoadedInbox({ epic: null, items: [gate] }))
    s.send(InboxMessage.ChoseGate({ id: gate.id, choice: "approve" }))
    s.send(InboxMessage.ConfirmedGate({ id: gate.id })).expectExact(ResolveGate).keepPending(ResolveGate)
    return s
  })

  it.effect("a second Yes while a write runs sends nothing", () =>
    Effect.gen(function* () {
      const s = yield* start
      s.send(InboxMessage.ConfirmedGate({ id: gate.id }))
      assert.strictEqual(s.pending.length, 1)
      s.resolve(ResolveGate, InboxMessage.SettledGate({ id: gate.id, outcome: "cleared" }))
      assert.strictEqual(s.model.rows[0]?.phase, "approved")
      s.emitted(InboxEvents.ChangedGates())
    }),
  )

  it.effect("a refused write never shows Approved, whichever answer lands first", () =>
    Effect.gen(function* () {
      const a = yield* start
      a.resolve(ResolveGate, failed)
      a.resolve(LoadInbox, gone)
      assert.deepStrictEqual([a.model.rows, a.model.error], [[], "not pending"])

      const b = yield* start
      b.send(InboxMessage.RequestedRefresh())
      b.resolve(LoadInbox, gone)
      assert.strictEqual(b.model.rows[0]?.phase, "approved")
      b.resolve(ResolveGate, failed)
      b.resolve(LoadInbox, gone)
      assert.deepStrictEqual(b.model.rows, [])

      const c = yield* start
      c.resolve(ResolveGate, failed)
      c.resolve(LoadInbox, InboxMessage.FailedLoad({ reason: "down" }))
      assert.strictEqual(c.model.rows[0]?.phase, "pending")
    }),
  )
})

describe("the taste page", () => {
  const round = (roundId: string, status: string): TasteRoundView => ({ roundId, epicId: "e", round: 1, status, brief: "", pickedKey: null, cards: [] })

  it.effect("a new round loads after a pick, a stale read of the same round does not", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(Taste, {})
      const load = (r: TasteRoundView) => {
        s.send(TasteMessage.RequestedRefresh())
        s.resolve(LoadTaste, TasteMessage.LoadedTaste({ epic: null, round: r }))
      }
      s.resolve(LoadTaste, TasteMessage.LoadedTaste({ epic: null, round: round("r1", "picked") }))
      load(round("r1", "open"))
      assert.strictEqual(s.model.round?.status, "picked")
      load(round("r2", "open"))
      assert.strictEqual(s.model.round?.roundId, "r2")
    }),
  )
})

describe("the live client", () => {
  const run = <A, E>(f: (c: typeof ExecutorAppClient.Service) => Effect.Effect<A, E>) =>
    Effect.exit(Effect.gen(function* () { return yield* f(yield* ExecutorAppClient) }).pipe(Effect.provide(ExecutorAppClientLive), Effect.scoped))
  const ok = (value: unknown) => ({ ok: true, value })

  it.effect("tells no showcase from an outage", () =>
    Effect.gen(function* () {
      const answers = [{ ok: false, error: { tag: "NotFoundError", message: "none" } }, { ok: false, error: { tag: "StoreError", message: "sql" } }, "down"]
      const exits = []
      for (const answer of answers) {
        bridge.answers["get_taste_round"] = answer
        exits.push(Exit.isSuccess(yield* run((c) => c.tasteRound("e"))))
      }
      assert.deepStrictEqual(exits, [true, false, false])
    }),
  )

  it.effect("counts merged tasks as done and numbers waves from zero", () =>
    Effect.gen(function* () {
      const t = { id: "t", title: "Build", status: "merged" }
      bridge.answers["list_waves"] = ok({ waves: [{ waveId: "w", ordinal: 1, status: "active", tasks: [t] }] })
      bridge.answers["list_epics"] = ok({ epics: [{ epicId: "e", status: "active" }] })
      bridge.answers["epic_status"] = ok({ epicId: "e", title: "E", status: "active", stage: "wave_running", mode: "full_auto", rev: 1, tasks: [t], pendingDecisions: 0 })
      const waves = yield* run((c) => c.waves("e"))
      const epic = yield* run((c) => c.epic)
      if (!Exit.isSuccess(waves) || !Exit.isSuccess(epic)) return assert.fail("read failed")
      assert.deepStrictEqual([waves.value[0]?.ordinal, waves.value[0]?.status, waves.value[0]?.proof?.state, epic.value?.tasksDone], [0, "done", "verified", 1])
    }),
  )
})
