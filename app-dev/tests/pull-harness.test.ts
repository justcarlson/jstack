import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { EpicLifecycle } from "../../app/epic-lifecycle"
import { ProofVerifier } from "../../app/proof"
import { PullHarness } from "../../app/pull-harness"
import { EpicStore } from "../../app/store"
import { makeMemorySql } from "./helpers"

const world = () => {
  const store = EpicStore.layer(makeMemorySql())
  const proof = ProofVerifier.layer.pipe(Layer.provide(store))
  return Layer.mergeAll(
    store,
    proof,
    EpicLifecycle.layer.pipe(Layer.provide(store)),
    PullHarness.layer.pipe(Layer.provide(Layer.merge(store, proof))),
  )
}

const epic = (scope: string[], approved = true) =>
  Effect.gen(function* () {
    const store = yield* EpicStore
    const { epicId, taskIds } = yield* store.createEpic({ title: "e", goal: "g", tasks: [{ title: "t", fileScope: scope }] })
    if (approved) yield* (yield* EpicLifecycle).advance(epicId, { kind: "approve_plan" })
    return { epicId, taskId: taskIds[0] ?? "" }
  })

const claim = (taskId: string, runnerId: string, ttlSeconds = 60) =>
  Effect.flatMap(PullHarness, (h) => h.claim({ taskId, runnerId, harness: "generic", ttlSeconds }))

describe("PullHarness", () => {
  it.effect("hands out disjoint scopes, refuses an overlap, and frees the scope on release", () =>
    Effect.gen(function* () {
      const harness = yield* PullHarness
      const a = yield* epic(["app/a"])
      const b = yield* epic(["app/a/deep"])
      const c = yield* epic(["app/c"])
      const lease = yield* claim(a.taskId, "r1")
      yield* claim(c.taskId, "r2")
      expect(yield* Effect.flip(claim(b.taskId, "r3"))).toMatchObject({ _tag: "LeaseConflictError", paths: ["app/a/deep"] })
      expect(yield* Effect.flip(claim(a.taskId, "r3"))).toMatchObject({ _tag: "LeaseConflictError" })
      expect(yield* Effect.flip(harness.release({ leaseId: lease.leaseId, runnerId: "r3" }))).toMatchObject({ _tag: "InvalidInputError" })
      yield* harness.release({ leaseId: lease.leaseId, runnerId: "r1" })
      expect((yield* claim(b.taskId, "r3")).status).toBe("active")
      expect((yield* harness.list()).map((l) => l.status).sort()).toEqual(["active", "active", "released"])
    }).pipe(Effect.provide(world())),
  )

  it.effect("heartbeat extends a lease; an expired lease is reclaimed by the next claim", () =>
    Effect.gen(function* () {
      const harness = yield* PullHarness
      const { taskId } = yield* epic(["app/a"])
      const lease = yield* claim(taskId, "r1", 60)
      yield* TestClock.adjust(Duration.seconds(45))
      const beat = yield* harness.heartbeat({ leaseId: lease.leaseId, runnerId: "r1", ttlSeconds: 60 })
      expect(beat.expiresAt > lease.expiresAt).toBe(true)
      expect(yield* Effect.flip(harness.heartbeat({ leaseId: lease.leaseId, runnerId: "r2", ttlSeconds: 60 }))).toMatchObject({ _tag: "LeaseExpiredError" })
      yield* TestClock.adjust(Duration.seconds(120))
      expect((yield* harness.list())[0]?.expired).toBe(true)
      const next = yield* claim(taskId, "r2")
      expect([next.runnerId, next.status]).toEqual(["r2", "active"])
      expect(yield* Effect.flip(harness.heartbeat({ leaseId: lease.leaseId, runnerId: "r1", ttlSeconds: 60 }))).toMatchObject({ _tag: "LeaseExpiredError" })
    }).pipe(Effect.provide(world())),
  )

  it.effect("completes only with the lease holder's runner_id and a proof for exactly this head", () =>
    Effect.gen(function* () {
      const harness = yield* PullHarness
      const verifier = yield* ProofVerifier
      const { taskId } = yield* epic(["app/a"])
      yield* claim(taskId, "r1")
      yield* verifier.submit({ taskId, headSha: "h1", verifyExitCode: 0, level: "L1", summary: "" })
      expect(yield* Effect.flip(harness.complete({ taskId, headSha: "h1" }))).toMatchObject({ _tag: "LeaseConflictError" })
      expect(yield* Effect.flip(harness.complete({ taskId, headSha: "h1", runnerId: "r2" }))).toMatchObject({ _tag: "LeaseExpiredError" })
      expect(yield* Effect.flip(harness.complete({ taskId, headSha: "h2", runnerId: "r1" }))).toMatchObject({ _tag: "ProofShaMismatchError" })
      expect(yield* harness.complete({ taskId, headSha: "h1", runnerId: "r1" })).toEqual({ taskId, status: "done" })
      expect((yield* harness.list())[0]?.status).toBe("completed")
    }).pipe(Effect.provide(world())),
  )

  it.effect("completes an unleased task without a runner_id, and refuses claims while paused or waiting", () =>
    Effect.gen(function* () {
      const harness = yield* PullHarness
      const lifecycle = yield* EpicLifecycle
      const verifier = yield* ProofVerifier
      const { epicId, taskId } = yield* epic(["app/a"], false)
      yield* verifier.submit({ taskId, headSha: "h1", verifyExitCode: 0, level: "L1", summary: "" })
      yield* lifecycle.advance(epicId, { kind: "pause" })
      expect(yield* Effect.flip(claim(taskId, "r1"))).toMatchObject({ _tag: "EpicStoppedError" })
      yield* lifecycle.advance(epicId, { kind: "resume" })
      expect(yield* Effect.flip(claim(taskId, "r1"))).toMatchObject({ _tag: "InvalidInputError" })
      expect((yield* harness.complete({ taskId, headSha: "h1" })).status).toBe("done")
    }).pipe(Effect.provide(world())),
  )

  it.effect("abort releases live leases and reopens their tasks", () =>
    Effect.gen(function* () {
      const harness = yield* PullHarness
      const lifecycle = yield* EpicLifecycle
      const { epicId, taskId } = yield* epic(["app/a"])
      const lease = yield* claim(taskId, "r1")
      yield* lifecycle.advance(epicId, { kind: "abort" })
      expect((yield* harness.list(epicId))[0]?.status).not.toBe("active")
      expect(yield* Effect.flip(harness.heartbeat({ leaseId: lease.leaseId, runnerId: "r1", ttlSeconds: 60 }))).toMatchObject({ _tag: "LeaseExpiredError" })
      expect(yield* Effect.flip(harness.complete({ taskId, headSha: "h1" }))).toMatchObject({ _tag: "EpicStoppedError" })
      const status = yield* (yield* EpicStore).epicStatus(epicId)
      expect(status.tasks[0]?.status).toBe("open")
    }).pipe(Effect.provide(world())),
  )
})
