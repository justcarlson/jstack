import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { ModelClient } from "../../app/council"
import { ModelCallError } from "../../app/errors"
import { EpicLifecycle } from "../../app/epic-lifecycle"
import { EpicStore } from "../../app/store"
import { TasteFanout, TasteVerifier } from "../../app/taste-fanout"
import { makeMemorySql } from "./helpers"

const GOOD = '<html><head><meta name="viewport" content="width=device-width"></head><body>ok</body></html>'
const WIDE = '<html><head><meta name="viewport" content="width=device-width"></head><body style="width: 900px">x</body></html>'
const MODELS = ["gpt-5", "claude-opus-5-5"]

const world = (replies: Array<string | ModelCallError>) => {
  const store = EpicStore.layer(makeMemorySql())
  return Layer.mergeAll(
    store,
    EpicLifecycle.layer.pipe(Layer.provide(store)),
    TasteFanout.layer.pipe(Layer.provide(Layer.mergeAll(store, ModelClient.scripted(replies), TasteVerifier.static))),
  )
}

const pending = Effect.gen(function* () {
  const store = yield* EpicStore
  const lifecycle = yield* EpicLifecycle
  const { epicId } = yield* store.createEpic({
    title: "e",
    goal: "g",
    tasks: [{ title: "screen", fileScope: ["app/ui"], surface: "ui" }],
  })
  yield* lifecycle.advance(epicId, { kind: "approve_plan" })
  return { epicId, lifecycle, fanout: yield* TasteFanout }
})

describe("TasteFanout", () => {
  it.effect("refuses a single model family and a count out of range", () =>
    Effect.gen(function* () {
      const { epicId, fanout } = yield* pending
      const brief = { epicId, brief: "b", count: 4 }
      expect(yield* Effect.flip(fanout.launch({ ...brief, models: ["gpt-5", "gpt-5-mini"] }))).toMatchObject({ _tag: "SameFamilyReviewError" })
      expect(yield* Effect.flip(fanout.launch({ ...brief, models: MODELS, count: 99 }))).toMatchObject({ _tag: "InvalidInputError" })
      expect(yield* Effect.flip(fanout.launch({ ...brief, models: ["gpt-5", " "] }))).toMatchObject({ _tag: "InvalidInputError" })
    }).pipe(Effect.provide(world([]))),
  )

  it.effect("keeps the survivors when some variants fail to generate or verify, and stays blind until the pick", () =>
    Effect.gen(function* () {
      const { epicId, lifecycle, fanout } = yield* pending
      const round = yield* fanout.launch({ epicId, brief: "b", models: MODELS, count: 4 })
      expect(round.variants.map((v) => v.key)).toEqual(["v01", "v04"])
      expect(round.variants.every((v) => v.verifiedMobile && v.verifiedDesktop && v.family === null)).toBe(true)
      expect((yield* lifecycle.view(epicId)).wakeReason).toBe("taste_pick")
      expect(yield* Effect.flip(fanout.pick({ epicId, roundId: round.roundId, variantKey: "v02", steer: "" }))).toMatchObject({ _tag: "InvalidInputError" })
      const picked = yield* fanout.pick({ epicId, roundId: round.roundId, variantKey: "v04", steer: "tighter" })
      expect(picked.variants.every((v) => v.family === "openai" || v.family === "anthropic")).toBe(true)
      expect([picked.pickedKey, picked.variants.filter((v) => v.chosen).length]).toEqual(["v04", 1])
      const after = yield* lifecycle.view(epicId)
      expect([after.stage, after.wakeReason]).toEqual(["wave_running", null])
      expect(yield* Effect.flip(fanout.pick({ epicId, roundId: round.roundId, variantKey: "v01", steer: "" }))).toMatchObject({ _tag: "InvalidInputError" })
    }).pipe(
      Effect.provide(
        world([GOOD, new ModelCallError({ status: 500, retryable: false, message: "down" }), WIDE, GOOD]),
      ),
    ),
  )

  it.effect("shuffles the blind keys, so no key says which model made it", () =>
    Effect.gen(function* () {
      const { epicId, fanout } = yield* pending
      const round = yield* fanout.launch({ epicId, brief: "b", models: MODELS, count: 24 })
      expect(round.variants.every((v) => v.family === null)).toBe(true)
      const families = (yield* fanout.pick({ epicId, roundId: round.roundId, variantKey: "v01", steer: "" })).variants.map((v) => v.family)
      const alternating = families.map((_, i) => (i % 2 === 0 ? "openai" : "anthropic")).join()
      expect([families.join(), families.map((f) => (f === "openai" ? "anthropic" : "openai")).join()]).not.toContain(alternating)
    }).pipe(Effect.provide(world(Array(24).fill(GOOD)))),
  )

  it.effect("allows a second showcase at taste_pick, and never picks for a stopped epic", () =>
    Effect.gen(function* () {
      const { epicId, lifecycle, fanout } = yield* pending
      const brief = { epicId, brief: "b", models: MODELS, count: 2 }
      const first = yield* fanout.launch(brief)
      const second = yield* fanout.launch(brief)
      expect([(yield* fanout.round(epicId, first.roundId)).status, second.round]).toEqual(["superseded", 2])
      yield* lifecycle.advance(epicId, { kind: "abort" })
      const pick = fanout.pick({ epicId, roundId: second.roundId, variantKey: "v01", steer: "" })
      expect(yield* Effect.flip(pick)).toMatchObject({ _tag: "EpicStoppedError" })
    }).pipe(Effect.provide(world([GOOD, GOOD, GOOD, GOOD]))),
  )

  it.effect("fails with TasteVerificationError when no variant passes at both viewports", () =>
    Effect.gen(function* () {
      const { epicId, fanout } = yield* pending
      expect(yield* Effect.flip(fanout.launch({ epicId, brief: "b", models: MODELS, count: 2 }))).toMatchObject({ _tag: "TasteVerificationError" })
    }).pipe(Effect.provide(world([WIDE, "<p>no viewport</p>"]))),
  )

  it.effect("refuses an epic without a ui task and one that is not waiting for a showcase", () =>
    Effect.gen(function* () {
      const store = yield* EpicStore
      const fanout = yield* TasteFanout
      const { epicId } = yield* store.createEpic({ title: "e", goal: "g", tasks: [{ title: "t", fileScope: [] }] })
      expect(yield* Effect.flip(fanout.launch({ epicId, brief: "b", models: MODELS, count: 2 }))).toMatchObject({ _tag: "InvalidInputError" })
    }).pipe(Effect.provide(world([]))),
  )
})
