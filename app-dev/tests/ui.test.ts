import { assert, describe, it, layer } from "@effect/vitest"
// oxlint-disable-next-line executor/no-vitest-import -- vi.mock only hoists when imported from vitest itself.
import { vi } from "vitest"
import { Effect, Exit, Layer } from "effect"
import { Router } from "effect/ui"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Locator, Story, TestHost } from "effect/ui/testing"
import { App } from "../../app/ui/App"
import { DemoExecutorAppClient, ExecutorAppClient } from "../../app/ui/ExecutorAppClient"
import { ExecutorAppClientLive } from "../../app/ui/ExecutorAppClientLive"
import { InboxEvents, InboxMessage, LoadInbox, ResolveGate, SteerEpic } from "../../app/ui/logic/inbox"
import { LoadTaste, PickTaste, TasteMessage } from "../../app/ui/logic/taste"
import type { EpicSummary, GateItem, TasteRoundView } from "../../app/ui/logic/types"
import { Inbox } from "../../app/ui/routes/Inbox"
import { AppRoute } from "../../app/ui/routes"
import { Taste } from "../../app/ui/routes/Taste"
import { Waves } from "../../app/ui/routes/Waves"

const bridge = vi.hoisted(() => ({ answers: {} as Record<string, unknown>, calls: [] as string[] })) // `{ throws }` is a transport failure
/** `status` is one tool with many views: `status:<view>` answers a view, plain `status` answers an epic. */
const answer = async (name: string, input?: { readonly view?: string }) => {
  const key = name === "status" && input?.view !== undefined ? `status:${input.view}` : name
  bridge.calls.push(key)
  const a = bridge.answers[key]
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- the bridge's own transport failure.
  if (typeof a === "object" && a !== null && "throws" in a) throw a.throws
  return a
}
vi.mock("apps/client", () => ({ queryReference: (n: string) => n, mutationReference: (n: string) => n, createAppClient: () => ({ dispose: async () => {}, query: answer, mutate: answer }) }))

const gate: GateItem = { id: "gate-1", kind: "hard_gate", epicId: "epic-demo", taskId: "t-2", title: "Update the OAuth redirect URI", note: "Approve once the old one is retired.", tier: 2, paths: [".github/workflows/ci.yml"], proof: "verified", pr: "justcarlson/jstack#7", headSha: "abc1234" }
const opt = (epicId: string) => ({ epicId, title: epicId.toUpperCase(), status: "active", stage: "wave_running" })
const epicOf = (epicId: string, rev = 1): EpicSummary => ({ ...opt(epicId), mode: "default", rev, tasksDone: 0, tasksTotal: 1, pendingDecisions: 0, notes: [] })
const button = (name: string) => HtmlLocator.role("button", { name }), card = (key: string) => Locator.attr("data-card", key)
const gateRow = (phase: string) => Locator.attr("data-phase", phase), wave = (id: string) => Locator.attr("data-wave", id)

layer(DemoExecutorAppClient(0).pipe(Layer.provideMerge(TestHost.layer())), { buildPerTest: true })("jstack web app", (it) => {
  it.effect("a gate asks twice: Approve opens a confirmation, Yes settles it", () => Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Inbox, {})
      yield* play.expect(gateRow("pending")).toExist()
      for (const [label, phase] of [["Approve", "confirming"], ["Yes, approve", "approved"]]) { yield* play.click(button(label!)); yield* play.expect(gateRow(phase!)).toExist() }
    }))

  it.effect("a note from the form is acknowledged and listed", () => Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Inbox, {}), field = HtmlLocator.label("Steer note")
      yield* play.type(field, "Use the new logo")
      yield* play.submit(field)
      yield* play.expect(Locator.attr("data-note")).toHaveText("Use the new logo")
      yield* play.expect(HtmlLocator.role("status")).toHaveText(/Sent/)
    }))

  it.effect("the blind taste gallery hides the makers until the pick ships", () => Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Taste, {})
      const family = Locator.attr("data-family", "true")
      yield* play.expect(card("v01")).toExist()
      yield* play.expect(family).toBeAbsent()
      yield* play.click(button("Select").pipe(Locator.inside(card("v02"))))
      yield* play.click(button("Pick & ship"))
      yield* play.expect(family).toExist()
      yield* play.expect(HtmlLocator.role("status")).toHaveText(/Wave running/)
    }))

  it.effect("a running wave opens, and a clicked wave opens too", () => Effect.gen(function* () {
      const root = yield* TestHost.mount(Waves, {})
      yield* TestHost.settle
      const open = (id: string) => root.get(wave(id))?.props?.["open"], summary = root.get(Locator.tag("summary").pipe(Locator.inside(wave("wave-0"))))
      assert.strictEqual(open("wave-1"), true)
      if (summary !== undefined) Locator.fire(summary, "click")
      yield* TestHost.settle
      assert.strictEqual(open("wave-0"), true)
    }))
})

layer(Layer.mergeAll(DemoExecutorAppClient(0), Router.memory({ routes: AppRoute })).pipe(Layer.provideMerge(TestHost.layer())), { buildPerTest: true })("the shell keys", (it) => {
  it.effect("ArrowRight steps to the next tab, but not while typing in a field", () => Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, { tab: "inbox", theme: "auto" })
      yield* play.press("ArrowRight", { editable: true })
      yield* play.expectIgnored()
      yield* play.press("ArrowRight")
      yield* play.expect(Locator.attr("aria-current", "page")).toHaveText(/Taste/)
    }))
})

describe("the inbox as a Story", () => {
  const loaded = (over: Partial<Parameters<typeof InboxMessage.LoadedInbox>[0]> = {}) => InboxMessage.LoadedInbox({ epics: [], epic: null, items: [gate], ...over })
  const failed = InboxMessage.FailedGate({ id: gate.id, reason: "not pending" }), gone = loaded({ items: [] })
  const start = Effect.gen(function* () {
    const s = yield* Story.make(Inbox, {})
    s.resolve(LoadInbox, loaded())
    s.send(InboxMessage.ChoseGate({ id: gate.id, choice: "approve" }))
    s.send(InboxMessage.ConfirmedGate({ id: gate.id })).expectExact(ResolveGate).keepPending(ResolveGate)
    return s
  })

  it.effect("a second Yes sends nothing, and a refused write never shows Approved, whichever answer lands first", () => Effect.gen(function* () {
      const s = yield* start
      s.send(InboxMessage.ConfirmedGate({ id: gate.id }))
      assert.strictEqual(s.pending.length, 1)
      s.resolve(ResolveGate, InboxMessage.SettledGate({ id: gate.id, outcome: "cleared" })).emitted(InboxEvents.ChangedGates())
      assert.strictEqual(s.model.rows[0]?.phase, "approved")
      const a = yield* start
      a.resolve(ResolveGate, failed).resolve(LoadInbox, gone)
      assert.deepStrictEqual([a.model.rows, a.model.error], [[], "not pending"])
      const b = yield* start
      b.send(InboxMessage.RequestedRefresh())
      b.resolve(LoadInbox, gone)
      assert.strictEqual(b.model.rows[0]?.phase, "approved")
      b.resolve(ResolveGate, failed).resolve(LoadInbox, gone)
      assert.deepStrictEqual(b.model.rows, [])
      const c = yield* start
      c.resolve(ResolveGate, failed).resolve(LoadInbox, InboxMessage.FailedLoad({ reason: "down" }))
      assert.strictEqual(c.model.rows[0]?.phase, "pending")
    }))

  it.effect("Reject sends denied, and only one dialog is open at a time", () => Effect.gen(function* () {
      const two = { ...gate, id: "gate-2" }
      const s = yield* Story.make(Inbox, {})
      s.resolve(LoadInbox, loaded({ items: [gate, two] }))
      s.send(InboxMessage.ChoseGate({ id: gate.id, choice: "reject" }))
      s.send(InboxMessage.ChoseGate({ id: two.id, choice: "approve" }))
      assert.deepStrictEqual(s.model.rows.map((r) => r.phase), ["confirming", "pending"])
      s.send(InboxMessage.ConfirmedGate({ id: gate.id })).expectExact(ResolveGate.make({ id: gate.id, outcome: "denied", note: "", allowWithoutProof: false })).keepPending(ResolveGate)
      s.resolve(ResolveGate, InboxMessage.SettledGate({ id: gate.id, outcome: "denied" })).emitted(InboxEvents.ChangedGates())
      assert.strictEqual(s.model.rows[0]?.phase, "rejected")
    }))

  it.effect("Approve without proof is offered only for a gate with no proof pack", () => Effect.gen(function* () {
      const bare = { ...gate, id: "gate-2", proof: "missing" }
      const s = yield* Story.make(Inbox, {})
      s.resolve(LoadInbox, loaded({ items: [{ ...gate, proof: "verified" }, bare] }))
      s.send(InboxMessage.ChoseGate({ id: gate.id, choice: "approve_without_proof" }))
      assert.strictEqual(s.model.rows[0]?.phase, "pending")
      s.send(InboxMessage.ChoseGate({ id: bare.id, choice: "approve_without_proof" }))
      s.send(InboxMessage.ConfirmedGate({ id: bare.id })).expectExact(ResolveGate.make({ id: bare.id, outcome: "cleared", note: "", allowWithoutProof: true })).keepPending(ResolveGate)
      s.resolve(ResolveGate, InboxMessage.SettledGate({ id: bare.id, outcome: "cleared" })).emitted(InboxEvents.ChangedGates())
    }))

  it.effect("a note goes to the chosen epic, bumps the rev at once and shows first", () => Effect.gen(function* () {
      const s = yield* Story.make(Inbox, {})
      const epics = [opt("a"), opt("b")], read = (rev: number) => loaded({ epics, epic: epicOf("b", rev), items: [] })
      s.resolve(LoadInbox, loaded({ epics, epic: epicOf("a"), items: [] }))
      s.send(InboxMessage.SelectedEpic({ epicId: "b" })).expectExact(LoadInbox.make({ selectedEpicId: "b" }))
      s.resolve(LoadInbox, read(4))
      for (const [note, rev] of [["one", 5], ["two", 6]] as const) {
        s.send(InboxMessage.ChangedSteer({ note }))
        s.send(InboxMessage.SubmittedSteer()).expectHas(SteerEpic.make({ epicId: "b", rev: rev - 1, note })).keepPending(SteerEpic)
        s.resolve(SteerEpic, InboxMessage.SettledSteer({ epicId: "b", rev, note })).emitted(InboxEvents.SteeredEpic()).keepPending(LoadInbox)
      }
      assert.deepStrictEqual([s.model.epic?.rev, s.model.epic?.notes.map((n) => n.note), s.model.steerAcked], [6, ["two", "one"], true])
      s.resolve(LoadInbox, read(6)).resolve(LoadInbox, read(6))
    }))

  it.effect("a failed note keeps its reason through a refresh, and a blur without an edit keeps the ack", () => Effect.gen(function* () {
      const s = yield* Story.make(Inbox, {})
      const read = loaded({ epics: [opt("a")], epic: epicOf("a"), items: [] }), note = (n: string) => s.send(InboxMessage.ChangedSteer({ note: n }))
      s.resolve(LoadInbox, read)
      note("hi")
      s.send(InboxMessage.SubmittedSteer()).keepPending(SteerEpic)
      s.resolve(SteerEpic, InboxMessage.FailedSteer({ reason: "stale rev" }))
      s.send(InboxMessage.RequestedRefresh())
      s.resolve(LoadInbox, read)
      note("hi")
      const errors = [s.model.steerError]
      note("hi2")
      assert.deepStrictEqual([...errors, s.model.steerError], ["stale rev", null])
      s.send(InboxMessage.SubmittedSteer()).keepPending(SteerEpic)
      s.resolve(SteerEpic, InboxMessage.SettledSteer({ epicId: "a", rev: 2, note: "hi2" })).emitted(InboxEvents.SteeredEpic()).keepPending(LoadInbox)
      note("")
      assert.strictEqual(s.model.steerAcked, true)
      s.resolve(LoadInbox, read)
    }))
})

describe("the taste page", () => {
  const round = (roundId: string, status: string, cards: TasteRoundView["cards"] = []): TasteRoundView => ({ roundId, epicId: "e", round: 1, status, brief: "", pickedKey: null, cards })

  it.effect("a new round loads after a pick, a stale read of the same round does not, and a refused pick keeps its reason", () => Effect.gen(function* () {
      const s = yield* Story.make(Taste, {})
      const load = (r: TasteRoundView) => s.resolve(LoadTaste, TasteMessage.LoadedTaste({ epic: null, round: r }))
      load(round("r1", "picked"))
      s.send(TasteMessage.RequestedRefresh())
      load(round("r1", "open"))
      assert.strictEqual(s.model.round?.status, "picked")
      s.send(TasteMessage.RequestedRefresh())
      load(round("r2", "open"))
      assert.strictEqual(s.model.round?.roundId, "r2")
      const t = yield* Story.make(Taste, {}) // a refused pick keeps its reason through a refresh
      const read = TasteMessage.LoadedTaste({ epic: epicOf("e"), round: round("r1", "open", [{ key: "v01", direction: "d", verified: true, chosen: false, family: null, preview: "" }]) })
      t.resolve(LoadTaste, read)
      t.send(TasteMessage.SelectedCard({ key: "v01" }))
      t.send(TasteMessage.RequestedShip()).expectExact(PickTaste.make({ epicId: "e", roundId: "r1", variantKey: "v01", steer: "" })).keepPending(PickTaste)
      t.resolve(PickTaste, TasteMessage.FailedShip({ reason: "not allowed" }))
      t.send(TasteMessage.RequestedRefresh())
      t.resolve(LoadTaste, read)
      assert.strictEqual(t.model.shipError, "not allowed")
    }))
})

describe("the live client", () => {
  const use = <A, E>(f: (c: typeof ExecutorAppClient.Service) => Effect.Effect<A, E>) =>
    Effect.gen(function* () { return yield* f(yield* ExecutorAppClient) }).pipe(Effect.provide(ExecutorAppClientLive), Effect.scoped)
  const ok = (value: unknown) => ({ ok: true, value }), none = { ok: false, error: { tag: "NotFoundError", message: "none" } }
  const status = (epicId: string, state = "active") => ok({ ...epicOf(epicId), status: state, stage: "wave_running", tasks: [{ id: "t", title: "Build", status: "merged" }] })
  const listed = (...epics: Array<[string, string]>) => ok({ epics: epics.map(([epicId, state]) => ({ ...opt(epicId), status: state })) })

  it.effect("tells no showcase from an outage", () => Effect.gen(function* () {
      const exits = []
      for (const a of [none, { ok: false, error: { tag: "StoreError", message: "sql" } }, { throws: "502" }]) exits.push(Exit.isSuccess(yield* Effect.exit((bridge.answers["status:taste"] = a, use((c) => c.tasteRound("e"))))))
      assert.deepStrictEqual(exits, [true, false, false])
    }))

  it.effect("counts merged tasks as done and numbers waves from zero", () => Effect.gen(function* () {
      Object.assign(bridge.answers, { "status:waves": ok({ waves: [{ waveId: "w", ordinal: 1, status: "active", tasks: [{ id: "t", title: "Build", status: "merged" }] }] }), "status:epics": listed(["e", "active"]), "status:inbox": ok({ inbox: [] }), status: status("e") })
      const [waves, epic] = [yield* use((c) => c.waves("e")), yield* use((c) => c.epic)]
      assert.deepStrictEqual([waves[0]?.ordinal, waves[0]?.status, waves[0]?.proof?.state, epic?.tasksDone], [0, "done", "verified", 1])
    }))

  it.effect("keeps a done epic only while a gate waits on it, and reads an unknown epic as none", () => Effect.gen(function* () {
      Object.assign(bridge.answers, { "status:epics": listed(["e2", "aborted"], ["e1", "done"]), "status:inbox": ok({ inbox: [{ id: "g", kind: "merge", epicId: "e1", taskId: null, note: "n", repo: "o/r", prNumber: 7, headSha: "abc1234def", riskTier: 2, protectedPaths: [".github/workflows/ci.yml"], proofStatus: "verified" }] }), status: status("e1", "done") })
      assert.deepStrictEqual([(yield* use((c) => c.epic))?.epicId, (yield* use((c) => c.epics)).map((e) => e.epicId)], ["e1", ["e1"]])
      bridge.answers["status:inbox"] = ok({ inbox: [] })
      assert.deepStrictEqual([yield* use((c) => c.epic), yield* use((c) => c.epics)], [null, []])
      bridge.answers["status"] = none
      assert.strictEqual(yield* use((c) => c.epicStatus("x")), null)
    }))

  it.effect("names the fix for a refused write, and reads the pick and the steer from their own answers", () => Effect.gen(function* () {
      const messages = []
      for (const throws of [{ _tag: "UiForbidden" }, { _tag: "UiFailed", reason: "account_required" }, { _tag: "UiFailed", reason: "operation_failed" }, "502"]) {
        bridge.answers["resolve_gate"] = { throws }
        messages.push((yield* use((c) => c.resolveGate({ id: "g", outcome: "cleared", note: "" })).pipe(Effect.flip)).message)
      }
      assert.deepStrictEqual(messages, ["Only a signed-in human operator can perform this action.", "Link your operator account in Executor to continue.", "Could not run resolve_gate.", "Could not run resolve_gate."])
      bridge.calls.length = 0
      bridge.answers["pick_taste"] = ok({ roundId: "r", epicId: "e", round: 1, status: "picked", brief: "", pickedKey: "v01", variants: [{ key: "v01", direction: "d", htmlPreview: "", verifiedMobile: true, verifiedDesktop: true, chosen: true, family: "openai" }] })
      const picked = yield* use((c) => c.pickTaste({ epicId: "e", roundId: "r", variantKey: "v01", steer: "" }))
      assert.deepStrictEqual([picked.pickedKey, picked.cards[0]?.family, bridge.calls], ["v01", "openai", ["pick_taste"]])
      bridge.answers["steer"] = ok({ epicId: "e", rev: 5 })
      assert.deepStrictEqual(yield* use((c) => c.steer({ epicId: "e", rev: 4, note: "n" })), { epicId: "e", rev: 5 })
    }))
})
