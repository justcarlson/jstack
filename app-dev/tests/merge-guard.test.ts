import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import {
  HumanGateRequiredError,
  ProofMissingError,
  ProofShaMismatchError,
} from "../../app/errors"
import { GitHubGateway } from "../../app/github"
import { mergeWavePr } from "../../app/merge"
import { ProofVerifier } from "../../app/proof"
import { EpicStore } from "../../app/store"
import { makeMemorySql, seedTask } from "./helpers"

const world = (head: string) => {
  const merges: Array<{ repo: string; pr: number; sha: string }> = []
  const store = EpicStore.layer(makeMemorySql())
  const layer = Layer.mergeAll(
    store,
    ProofVerifier.layer.pipe(Layer.provide(store)),
    GitHubGateway.fake({ headSha: head, merges }),
  )
  return { merges, layer }
}

/** Seed a task, optionally prove `provenSha`, and open a merge gate that is `gate`. */
const prepare = (provenSha: string | undefined, gate: "pending" | "cleared") =>
  Effect.gen(function* () {
    const store = yield* EpicStore
    const verifier = yield* ProofVerifier
    const { epicId, taskId } = yield* seedTask
    if (provenSha !== undefined) {
      yield* verifier.submit({
        taskId,
        headSha: provenSha,
        verifyExitCode: 0,
        level: "L1",
        summary: "",
      })
    }
    const decisionId = yield* store.openGate({ epicId, taskId, kind: "merge", note: "merge" })
    if (gate === "cleared") yield* store.resolveGate(decisionId, "cleared", "ok")
    return { taskId, decisionId }
  })

const merge = (ids: { taskId: string; decisionId: string }) =>
  mergeWavePr({ repo: "o/r", prNumber: 7, ...ids })

describe("mergeWavePr", () => {
  it.effect("blocks a task with no proof and never calls GitHub", () => {
    const { merges, layer } = world("aaa")
    return Effect.gen(function* () {
      const ids = yield* prepare(undefined, "cleared")
      const error = yield* Effect.flip(merge(ids))
      expect(error).toBeInstanceOf(ProofMissingError)
      expect(merges).toEqual([])
    }).pipe(Effect.provide(layer))
  })

  it.effect("blocks when the proof covers an older head", () => {
    const { merges, layer } = world("bbb")
    return Effect.gen(function* () {
      const ids = yield* prepare("aaa", "cleared")
      const error = yield* Effect.flip(merge(ids))
      expect(error).toBeInstanceOf(ProofShaMismatchError)
      expect(error).toMatchObject({ expected: "bbb", actual: "aaa" })
      expect(merges).toEqual([])
    }).pipe(Effect.provide(layer))
  })

  it.effect("blocks while the human gate is still pending", () => {
    const { merges, layer } = world("aaa")
    return Effect.gen(function* () {
      const ids = yield* prepare("aaa", "pending")
      const error = yield* Effect.flip(merge(ids))
      expect(error).toBeInstanceOf(HumanGateRequiredError)
      expect(merges).toEqual([])
    }).pipe(Effect.provide(layer))
  })

  it.effect("merges once with the proven head and stamps the clock time", () => {
    const { merges, layer } = world("aaa")
    return Effect.gen(function* () {
      const ids = yield* prepare("aaa", "cleared")
      yield* TestClock.setTime(Date.UTC(2026, 0, 2))
      const result = yield* merge(ids)
      expect(result).toEqual({ merged: true, sha: "aaa", mergedAt: "2026-01-02T00:00:00.000Z" })
      expect(merges).toEqual([{ repo: "o/r", pr: 7, sha: "aaa" }])
    }).pipe(Effect.provide(layer))
  })
})
