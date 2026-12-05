import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { HumanGateRequiredError, ProofMissingError, ProofShaMismatchError } from "../../app/errors"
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

const prepare = (provenSha: string | undefined, gate: "pending" | "cleared", gateHead: string) =>
  Effect.gen(function* () {
    const store = yield* EpicStore
    const { epicId, taskId } = yield* seedTask
    if (provenSha !== undefined) {
      const verifier = yield* ProofVerifier
      yield* verifier.submit({ taskId, headSha: provenSha, verifyExitCode: 0, level: "L1", summary: "" })
    }
    const binding = { repo: "o/r", prNumber: 7, headSha: gateHead }
    const decisionId = yield* store.openGate({ epicId, taskId, kind: "merge", note: "merge", binding })
    if (gate === "cleared") yield* store.resolveGate(decisionId, "cleared", "ok")
    return { taskId, decisionId }
  })

const merge = (ids: { taskId: string; decisionId: string }) =>
  mergeWavePr({ repo: "o/r", prNumber: 7, ...ids })

describe("mergeWavePr", () => {
  const blocked = [
    ["no proof", undefined, "cleared", "aaa", "aaa", ProofMissingError],
    ["a proof of an older head", "aaa", "cleared", "bbb", "bbb", ProofShaMismatchError],
    ["a gate still pending", "aaa", "pending", "aaa", "aaa", HumanGateRequiredError],
    ["a gate cleared for another head", "bbb", "cleared", "bbb", "aaa", HumanGateRequiredError],
  ] as const
  for (const [name, proven, gate, head, gateHead, expected] of blocked) {
    it.effect(`blocks ${name} and never calls GitHub`, () => {
      const { merges, layer } = world(head)
      return Effect.gen(function* () {
        const error = yield* Effect.flip(merge(yield* prepare(proven, gate, gateHead)))
        expect(error).toBeInstanceOf(expected)
        expect(merges).toEqual([])
      }).pipe(Effect.provide(layer))
    })
  }

  it.effect("merges once with the proven head, then refuses to reuse the spent gate", () => {
    const { merges, layer } = world("aaa")
    return Effect.gen(function* () {
      const ids = yield* prepare("aaa", "cleared", "aaa")
      yield* TestClock.setTime(Date.UTC(2026, 0, 2))
      expect(yield* merge(ids)).toEqual({ merged: true, sha: "aaa", mergedAt: "2026-01-02T00:00:00.000Z" })
      expect(yield* Effect.flip(merge(ids))).toBeInstanceOf(HumanGateRequiredError)
      expect(merges).toEqual([{ repo: "o/r", pr: 7, sha: "aaa" }])
    }).pipe(Effect.provide(layer))
  })
})
