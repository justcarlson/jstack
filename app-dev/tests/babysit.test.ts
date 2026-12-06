import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { InvalidInputError } from "../../app/errors"
import { PrBabysitter } from "../../app/babysit"
import { verifyGithubSignature } from "../../app/github"
import { ProofVerifier } from "../../app/proof"
import { EpicStore } from "../../app/store"
import { makeMemorySql, seedTask, sign } from "./helpers"

const SECRET = "hook-secret"
const world = () => {
  const sql = makeMemorySql()
  const store = EpicStore.layer(sql)
  return { sql, layer: Layer.mergeAll(store, ProofVerifier.layer.pipe(Layer.provide(store)), PrBabysitter.layer.pipe(Layer.provide(store))) }
}

const repository = { full_name: "o/r" }
const check = (kind: "check_suite" | "check_run", sha: string, conclusion: string | null, id = 1) =>
  JSON.stringify({ action: "completed", repository, [kind]: { id, head_sha: sha, conclusion, pull_requests: [{ number: 7 }] } })
const suite = (sha: string, conclusion: string | null, id = 1) => check("check_suite", sha, conclusion, id)
const review = (state: string, commit_id?: string | null, action = "submitted", login: string | null = "alice") =>
  JSON.stringify({ action, repository, pull_request: { number: 7, head: { sha: "h1" } }, review: { state, commit_id, user: login && { login } } })
const pull = (action: string, sha: string, merged = false) => JSON.stringify({ action, repository, pull_request: { number: 7, merged, head: { sha } } })
const at = (headSha: string) => ({ repo: "o/r", prNumber: 7, headSha })

const watched = Effect.gen(function* () {
  const [babysitter, verifier, { taskId }] = [yield* PrBabysitter, yield* ProofVerifier, yield* seedTask]
  yield* verifier.submit({ taskId, headSha: "h1", verifyExitCode: 0, level: "L1", summary: "" })
  return { babysitter, verifier, taskId, gateId: (yield* babysitter.watch({ ...at("h1"), taskId })).decisionId }
})

describe("PrBabysitter", () => {
  it.effect("rejects a missing, wrong or changed webhook signature and accepts the right one", () => Effect.gen(function* () {
      yield* verifyGithubSignature("{}", sign("{}", SECRET), SECRET)
      for (const [body, header] of [["{}", undefined], ["{}", sign("{}", "other")], ['{"a":1}', sign("{}", SECRET)]] as const)
        expect(yield* Effect.flip(verifyGithubSignature(body, header, SECRET))).toBeInstanceOf(InvalidInputError)
    }))

  it.effect("moves open, ready, blocked and merged; neutral and skipped checks pass; stale heads and reviews are ignored", () => Effect.gen(function* () {
      const { babysitter } = yield* watched
      const steps: ReadonlyArray<[string, string, string]> = [
        ["check_suite", suite("old", "failure"), "open"], ["check_suite", suite("h1", "neutral"), "open"], ["check_run", check("check_run", "h1", "skipped"), "open"],
        ["pull_request_review", review("APPROVED", "old"), "open"], ["pull_request_review", review("APPROVED", "h1"), "ready"],
        ["pull_request_review", review("DISMISSED", "h1", "dismissed"), "open"], ["check_suite", suite("h1", "failure"), "blocked"],
        ["check_suite", suite("h1", "success", 2), "blocked"], ["pull_request", pull("closed", "h1", true), "merged"],
      ]
      for (const [event, body, state] of steps) expect((yield* babysitter.advance(event, body)).state).toBe(state)
    }).pipe(Effect.provide(world().layer)))

  it.effect("keeps one review state per reviewer: another approval or a comment never clears requested changes", () => Effect.gen(function* () {
      const { babysitter } = yield* watched
      yield* babysitter.advance("check_suite", suite("h1", "success"))
      yield* babysitter.advance("pull_request_review", review("CHANGES_REQUESTED", "h1", "submitted", "alice"))
      const steps: ReadonlyArray<[string, string]> = [
        [review("APPROVED", "h1", "submitted", "bob"), "blocked"], [review("COMMENTED", "h1", "submitted", "alice"), "blocked"], [review("DISMISSED", "h1", "dismissed", "bob"), "blocked"],
        [review("DISMISSED", "h0", "dismissed", "Alice"), "blocked"], [review("COMMENTED", null, "submitted", null), "blocked"], [review("APPROVED", "h1", "submitted", "alice"), "ready"],
      ]
      for (const [body, state] of steps) expect((yield* babysitter.advance("pull_request_review", body)).state).toBe(state)
    }).pipe(Effect.provide(world().layer)))

  it.effect("reopens a closed PR, and a re-watch at a new head keeps the watch id and one live gate", () => {
    const { sql, layer } = world()
    return Effect.gen(function* () {
      const { babysitter, taskId } = yield* watched
      yield* babysitter.advance("pull_request", pull("closed", "h1"))
      expect((yield* babysitter.advance("pull_request", pull("reopened", "h1"))).state).toBe("open")
      const first = yield* babysitter.watch({ ...at("h1"), taskId })
      expect((yield* babysitter.watch({ ...at("h2"), taskId })).watchId).toBe(first.watchId)
      expect(sql.exec("SELECT head_sha FROM decisions WHERE kind = 'merge' AND status = 'pending'").toArray()).toEqual([{ head_sha: "h2" }])
    }).pipe(Effect.provide(layer))
  })

  it.effect("voids the proof and a cleared merge gate when the head moves", () => Effect.gen(function* () {
      const store = yield* EpicStore
      const { babysitter, verifier, taskId, gateId } = yield* watched
      yield* store.resolveGate(gateId, "cleared", "ok")
      expect((yield* babysitter.watch({ ...at("h1"), taskId })).decisionId).toBe(gateId)
      expect(yield* Effect.flip(store.resolveGate(gateId, "denied", ""))).toBeInstanceOf(InvalidInputError)
      yield* store.clearGate(gateId, taskId, at("h1"))
      yield* verifier.verify(taskId, "h1")
      expect((yield* babysitter.advance("pull_request", pull("synchronize", "h2"))).state).toBe("open")
      expect(yield* Effect.flip(verifier.verify(taskId, "h1"))).toMatchObject({ _tag: "ProofMissingError" })
      expect(yield* Effect.flip(verifier.verify(taskId, "h2"))).toMatchObject({ _tag: "ProofMissingError" })
      expect(yield* Effect.flip(store.clearGate(gateId, taskId, at("h2")))).toMatchObject({ _tag: "HumanGateRequiredError" })
    }).pipe(Effect.provide(world().layer)))
})
