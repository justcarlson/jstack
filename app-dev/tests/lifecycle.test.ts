import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { EpicLifecycle } from "../../app/epic-lifecycle"
import { EpicStore } from "../../app/store"
import { makeMemorySql } from "./helpers"

const world = () => {
  const sql = makeMemorySql()
  const store = EpicStore.layer(sql)
  return Layer.mergeAll(store, EpicLifecycle.layer.pipe(Layer.provide(store)))
}

const start = (mode: "default" | "full_auto", surface: "ui" | "backend" = "backend") =>
  Effect.gen(function* () {
    const store = yield* EpicStore
    const { epicId, taskIds } = yield* store.createEpic({
      title: "e",
      goal: "g",
      mode,
      tasks: [{ title: "t", fileScope: ["app/a"], surface }],
    })
    return { epicId, taskId: taskIds[0] ?? "", lifecycle: yield* EpicLifecycle }
  })

describe("EpicLifecycle", () => {
  it.effect("default mode wakes plan_ready once, then approval opens the wave", () =>
    Effect.gen(function* () {
      const { epicId, lifecycle } = yield* start("default")
      const planned = yield* lifecycle.advance(epicId, { kind: "plan_published", planUrl: "https://plans.example/p" })
      expect([planned.stage, planned.wakeReason]).toEqual(["plan_ready", "plan_ready"])
      const approved = yield* lifecycle.advance(epicId, { kind: "approve_plan" })
      expect([approved.stage, approved.wakeReason]).toEqual(["wave_running", null])
    }).pipe(Effect.provide(world())),
  )

  it.effect("a ui task shows a taste showcase before its wave; a backend task skips it", () =>
    Effect.gen(function* () {
      const ui = yield* start("default", "ui")
      expect((yield* ui.lifecycle.advance(ui.epicId, { kind: "approve_plan" })).stage).toBe("taste_pending")
      const backend = yield* start("default")
      expect((yield* backend.lifecycle.advance(backend.epicId, { kind: "approve_plan" })).stage).toBe("wave_running")
    }).pipe(Effect.provide(world())),
  )

  it.effect("full auto: a near-miss round wakes nobody and needs a revision; three blocker rounds wake needs_user", () =>
    Effect.gen(function* () {
      const { epicId, lifecycle } = yield* start("full_auto")
      const planned = yield* lifecycle.advance(epicId, { kind: "plan_published", planUrl: "https://plans.example/p" })
      expect([planned.stage, planned.wakeReason]).toEqual(["council_pending", null])
      const near = yield* lifecycle.advance(epicId, { kind: "council_round", blockers: 1 })
      expect([near.stage, near.wakeReason, near.councilRounds]).toEqual(["council_pending", null, 1])
      expect(yield* Effect.flip(lifecycle.advance(epicId, { kind: "council_round", blockers: 1 }))).toMatchObject({ _tag: "InvalidInputError" })
      yield* lifecycle.advance(epicId, { kind: "council_round", blockers: 1, revised: true })
      const stuck = yield* lifecycle.advance(epicId, { kind: "council_round", blockers: 2, revised: true })
      expect([stuck.stage, stuck.wakeReason, stuck.paused]).toEqual(["needs_user", "needs_user", true])
    }).pipe(Effect.provide(world())),
  )

  it.effect("a clean council round clears the gate", () =>
    Effect.gen(function* () {
      const { epicId, lifecycle } = yield* start("full_auto")
      yield* lifecycle.advance(epicId, { kind: "plan_published", planUrl: "https://plans.example/p" })
      expect((yield* lifecycle.advance(epicId, { kind: "council_round", blockers: 0 })).stage).toBe("wave_running")
    }).pipe(Effect.provide(world())),
  )

  it.effect("every second failure on a premise forces a premise check, and only then may one be recorded", () =>
    Effect.gen(function* () {
      const { epicId, lifecycle } = yield* start("default")
      yield* lifecycle.advance(epicId, { kind: "approve_plan" })
      expect(yield* Effect.flip(lifecycle.advance(epicId, { kind: "record_premise", premise: "early" }))).toMatchObject({ _tag: "InvalidInputError" })
      yield* lifecycle.advance(epicId, { kind: "attempt_failed", evidence: "red" })
      const second = yield* lifecycle.advance(epicId, { kind: "attempt_failed", evidence: "red again" })
      expect([second.stage, second.attemptCount]).toEqual(["premise_check", 2])
      expect((yield* lifecycle.advance(epicId, { kind: "record_premise", premise: "the API never returns ids" })).stage).toBe(
        "wave_running",
      )
      yield* lifecycle.advance(epicId, { kind: "attempt_failed", evidence: "3" })
      expect((yield* lifecycle.advance(epicId, { kind: "attempt_failed", evidence: "4" })).stage).toBe("premise_check")
    }).pipe(Effect.provide(world())),
  )

  it.effect("a hard gate wakes needs_user once and resume restores the stage; a decision needs its rejected option", () =>
    Effect.gen(function* () {
      const { epicId, lifecycle } = yield* start("default")
      yield* lifecycle.advance(epicId, { kind: "approve_plan" })
      const gate = { kind: "hard_gate", summary: "irreversible", recommendation: "ask" } as const
      const first = yield* lifecycle.advance(epicId, gate)
      const second = yield* lifecycle.advance(epicId, gate)
      expect([first.wakeReason, first.paused, second.stage]).toEqual(["needs_user", true, "needs_user"])
      const back = yield* lifecycle.advance(epicId, { kind: "resume", note: "go" })
      expect([back.stage, back.wakeReason, back.paused]).toEqual(["wave_running", null, false])
      expect(
        yield* Effect.flip(lifecycle.advance(epicId, { kind: "log_decision", decision: "a", reason: "b", rejected: " " })),
      ).toMatchObject({ _tag: "InvalidInputError" })
    }).pipe(Effect.provide(world())),
  )

  it.effect("pause stops progress until resume; abort is final, wakes blocked and refuses every later event", () =>
    Effect.gen(function* () {
      const { epicId, lifecycle } = yield* start("default")
      yield* lifecycle.advance(epicId, { kind: "approve_plan" })
      expect(yield* Effect.flip(lifecycle.advance(epicId, { kind: "wave_done" }))).toMatchObject({ _tag: "InvalidInputError" })
      const paused = yield* lifecycle.advance(epicId, { kind: "pause" })
      expect([paused.paused, paused.wakeReason]).toEqual([true, "blocked"])
      const logged = lifecycle.advance(epicId, { kind: "log_decision", decision: "a", reason: "b", rejected: "c" })
      expect(yield* Effect.flip(logged)).toMatchObject({ _tag: "EpicStoppedError" })
      expect(yield* Effect.flip(lifecycle.advance(epicId, { kind: "wave_done" }))).toMatchObject({ _tag: "EpicStoppedError" })
      yield* lifecycle.advance(epicId, { kind: "resume" })
      yield* lifecycle.advance(epicId, { kind: "blocked", reason: "b1" })
      expect(yield* Effect.flip(lifecycle.advance(epicId, { kind: "blocked", reason: "b2" }))).toMatchObject({ _tag: "EpicStoppedError" })
      expect((yield* lifecycle.advance(epicId, { kind: "resume" })).stage).toBe("wave_running")
      const aborted = yield* lifecycle.advance(epicId, { kind: "abort", reason: "scope changed" })
      expect([aborted.status, aborted.aborted, aborted.wakeReason, aborted.wakePayload["reason"]]).toEqual([
        "aborted",
        true,
        "blocked",
        "aborted",
      ])
      expect(yield* Effect.flip(lifecycle.advance(epicId, { kind: "resume" }))).toMatchObject({ _tag: "EpicStoppedError" })
    }).pipe(Effect.provide(world())),
  )
})
