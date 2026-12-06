import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { ClimbService } from "../../app/climb"
import { EpicStore } from "../../app/store"
import { makeMemorySql } from "./helpers"

const world = () => {
  const store = EpicStore.layer(makeMemorySql())
  return Layer.mergeAll(
    store,
    ClimbService.layer.pipe(Layer.provide(store)),
  )
}

const charter = { title: "t", charterHash: "h", goal: "g", metricName: "ms", metricDirection: "minimize", mode: "pareto_island", budgetRungs: 3, holdoutCadence: 2 }
const rung = (climbId: string, devScore: number, outcome = "kept", lane = "systems") => ({
  climbId, lane, hypothesis: "h", devScore, devDelta: -1, outcome, secondaryMetrics: {}, complexityDelta: 0, reason: "",
})

describe("ClimbService", () => {
  it.effect("start_climb refuses a bad direction, mode and budget", () => Effect.gen(function* () {
      const climbs = yield* ClimbService
      const bad = [{ metricDirection: "up" }, { mode: "random" }, { budgetRungs: 0 }, { title: " " }]
      for (const patch of bad) expect(yield* climbs.start({ ...charter, ...patch }).pipe(Effect.flip)).toMatchObject({ _tag: "InvalidInputError" })
      expect((yield* climbs.start(charter)).status).toBe("active")
    }).pipe(Effect.provide(world())))

  it.effect("record_rung counts stalls, keeps infra errors out and stops at the budget", () => Effect.gen(function* () {
      const climbs = yield* ClimbService
      const { climbId } = yield* climbs.start(charter)
      expect(yield* climbs.record(rung(climbId, 5, "kept", "nope")).pipe(Effect.flip)).toMatchObject({ _tag: "InvalidInputError" })
      expect(yield* climbs.record(rung(climbId, 9, "infra_error"))).toMatchObject({ rungsUsed: 0, stallCount: 0 })
      expect(yield* climbs.record(rung(climbId, 9, "reverted"))).toMatchObject({ rungsUsed: 1, stallCount: 1 })
      yield* climbs.record(rung(climbId, 4))
      const last = yield* climbs.record(rung(climbId, 3))
      expect([last.status, last.budgetExceeded]).toEqual(["budget_cap", true])
      expect(yield* climbs.record(rung(climbId, 2)).pipe(Effect.flip)).toMatchObject({ _tag: "InvalidInputError" })
    }).pipe(Effect.provide(world())))

  it.effect("select_frontier, trigger_holdout (minimize, signed deltas) and climb_status agree", () => Effect.gen(function* () {
      const climbs = yield* ClimbService
      expect(yield* climbs.status().pipe(Effect.flip)).toMatchObject({ _tag: "NotFoundError" })
      const { climbId } = yield* climbs.start({ ...charter, budgetRungs: 9 })
      const a = yield* climbs.record(rung(climbId, 8))
      yield* climbs.record(rung(climbId, 6, "kept", "crossover"))
      const picked = yield* climbs.select({ climbId, count: 1, exploration: 0.5 })
      expect([picked.parents.length, picked.frontierSize]).toEqual([1, 1])
      expect(yield* climbs.select({ climbId, count: 0, exploration: 0.5 }).pipe(Effect.flip)).toMatchObject({ _tag: "InvalidInputError" })
      const hold = (d: number, h: number) => climbs.holdout({ climbId, rungId: a.rungId, devDelta: d, holdoutDelta: h, goodhartThreshold: 0.5, criticVerdict: "pass", notes: "" })
      expect([(yield* hold(-5, -4)).goodhartAlert, (yield* hold(5, 1)).goodhartAlert, (yield* hold(-5, 1)).goodhartAlert]).toEqual([false, false, true])
      const status = yield* climbs.status()
      expect([status.rungsUsed, status.bestScore, status.scores]).toEqual([2, 6, [8, 6]])
      expect(status.latestHoldout?.rungId).toBe(a.rungId)
    }).pipe(Effect.provide(world())))

  it.effect("simplifyDue counts keeps since the last simplification rung", () => Effect.gen(function* () {
      const climbs = yield* ClimbService
      const { climbId } = yield* climbs.start({ ...charter, budgetRungs: 9, holdoutCadence: 99 })
      for (let i = 0; i < 5; i++) yield* climbs.record(rung(climbId, 10 - i))
      expect((yield* climbs.record(rung(climbId, 4))).simplifyDue).toBe(true)
      expect((yield* climbs.record(rung(climbId, 9, "reverted", "simplification"))).simplifyDue).toBe(false)
    }).pipe(Effect.provide(world())))
})
