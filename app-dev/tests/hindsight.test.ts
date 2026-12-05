import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import app from "../../app/index"
import { HindsightService } from "../../app/hindsight"
import { EpicStore } from "../../app/store"
import { makeMemorySql, seedTask } from "./helpers"

const world = () => {
  const store = EpicStore.layer(makeMemorySql())
  return Layer.mergeAll(store, HindsightService.layer.pipe(Layer.provide(store)))
}

describe("HindsightService", () => {
  it.effect("records one digest per UTC day and the report carries the latest one with the top categories", () =>
    Effect.gen(function* () {
      const store = yield* EpicStore
      const hindsight = yield* HindsightService
      const { taskId } = yield* seedTask
      yield* store.appendLedger(taskId, "r", 1, [
        { id: "f1", severity: "should", text: "a", category: "tests" },
        { id: "f2", severity: "should", text: "b", category: "tests" },
        { id: "f3", severity: "major", text: "c", category: "security" },
        { id: "f4", severity: "should", text: "d" },
      ])
      const first = yield* hindsight.recordDigest(7)
      expect([first.created, first.epics, first.findings]).toEqual([true, 1, 4])
      expect(first.topCategories.slice(0, 2)).toEqual([
        { category: "tests", count: 2 },
        { category: "security", count: 1 },
      ])
      const again = yield* hindsight.recordDigest(7)
      expect([again.created, again.digestId]).toEqual([false, first.digestId])
      yield* TestClock.adjust(Duration.days(1))
      expect((yield* hindsight.recordDigest(7)).created).toBe(true)
      const report = yield* hindsight.report
      expect(report.activeLeases).toBe(0)
      expect(report.topCategories[0]).toEqual({ category: "tests", count: 2 })
      expect(report.latestDigest?.summary).toContain("4 findings")
    }).pipe(Effect.provide(world())),
  )
})

const Calendar = Schema.Struct({ expression: Schema.String, timezone: Schema.String })
const Digest = Schema.Struct({
  scope: Schema.String,
  timing: Schema.Struct({ kind: Schema.String, calendar: Calendar }),
  operation: Schema.Struct({ kind: Schema.String }),
})
const Evaluated = Schema.Struct({
  schedules: Schema.Struct({ hindsight_digest: Digest }),
  workflows: Schema.Record(Schema.String, Schema.Unknown),
})

describe("jstack app wiring", () => {
  it.effect("runs the digest nightly as an approval-free app mutation and exposes both workflows", () =>
    Effect.gen(function* () {
      const raw = yield* Effect.promise(async () => Reflect.apply(Reflect.get(app, "evaluate"), app, [{ accounts: {} }]))
      const { schedules, workflows } = yield* Schema.decodeUnknownEffect(Evaluated)(raw)
      const digest = schedules.hindsight_digest
      expect([digest.scope, digest.operation.kind, digest.timing.calendar]).toEqual([
        "app",
        "mutation",
        { expression: "15 4 * * *", timezone: "UTC" },
      ])
      expect(Object.keys(workflows).sort()).toEqual(["epic_lifecycle", "taste_fanout"])
    }),
  )
})
