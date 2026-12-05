import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { ModelCallError, SameFamilyReviewError } from "../../app/errors"
import { CouncilEngine, familyOf, ModelClient } from "../../app/council"
import { EpicStore } from "../../app/store"
import { makeMemorySql, seedTask } from "./helpers"

const verdict = JSON.stringify({
  summary: "two findings",
  findings: [
    { id: "F1", severity: "major", text: "a real bug" },
    { id: "F2", severity: "nit", text: "a style point" },
  ],
})
const transient = () => new ModelCallError({ status: 503, retryable: true, message: "busy" })

const world = (replies: Array<string | ModelCallError>) => {
  const sql = makeMemorySql()
  const calls = { count: 0 }
  const store = EpicStore.layer(sql)
  const council = CouncilEngine.layer.pipe(
    Layer.provide(Layer.merge(store, ModelClient.scripted(replies, calls))),
  )
  return { sql, calls, layer: Layer.merge(store, council) }
}

const review = (taskId: string, author: string, reviewer: string) =>
  Effect.flatMap(CouncilEngine, (engine) =>
    engine.run({ taskId, authorModel: author, reviewerModel: reviewer, round: 1, diff: "diff" }),
  )

describe("council", () => {
  it("puts models of one vendor in one family", () => {
    expect(familyOf("claude-opus-5-5")).toBe(familyOf("antigravity/claude-sonnet-5-5"))
    expect(familyOf("gemini-4-neon")).not.toBe(familyOf("claude-opus-5-5"))
  })

  it.effect("rejects a same-family reviewer before any model call", () => {
    const { calls, layer } = world([verdict])
    return Effect.gen(function* () {
      const { taskId } = yield* seedTask
      const error = yield* Effect.flip(review(taskId, "claude-opus-5-5", "claude-sonnet-5-5"))
      expect(error).toBeInstanceOf(SameFamilyReviewError)
      expect(calls.count).toBe(0)
    }).pipe(Effect.provide(layer))
  })

  it.effect("retries transient failures on the clock, then succeeds", () => {
    const { calls, layer } = world([transient(), transient(), verdict])
    return Effect.gen(function* () {
      const { taskId } = yield* seedTask
      const fiber = yield* Effect.forkChild(review(taskId, "claude-opus-5-5", "gemini-4-neon"))
      yield* TestClock.adjust("10 seconds")
      const result = yield* Fiber.join(fiber)
      expect(calls.count).toBe(3)
      expect(result.recorded).toBe(2)
    }).pipe(Effect.provide(layer))
  })

  it.effect("does not retry a failure that is not transient", () => {
    const { calls, layer } = world([
      new ModelCallError({ status: 400, retryable: false, message: "bad request" }),
      verdict,
    ])
    return Effect.gen(function* () {
      const { taskId } = yield* seedTask
      const error = yield* Effect.flip(review(taskId, "claude-opus-5-5", "gemini-4-neon"))
      expect(error).toBeInstanceOf(ModelCallError)
      expect(calls.count).toBe(1)
    }).pipe(Effect.provide(layer))
  })

  it.effect("writes one ledger row per finding", () => {
    const { sql, layer } = world([verdict])
    return Effect.gen(function* () {
      const { taskId } = yield* seedTask
      yield* review(taskId, "claude-opus-5-5", "gemini-4-neon")
      const rows = sql
        .exec("SELECT finding_id, reviewer, severity, decision FROM review_ledger ORDER BY finding_id")
        .toArray()
      expect(rows).toEqual([
        { finding_id: "F1", reviewer: "gemini-4-neon", severity: "major", decision: "deferred" },
        { finding_id: "F2", reviewer: "gemini-4-neon", severity: "nit", decision: "declined" },
      ])
    }).pipe(Effect.provide(layer))
  })
})
