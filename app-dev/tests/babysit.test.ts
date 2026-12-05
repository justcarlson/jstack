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
  const layer = Layer.mergeAll(
    store,
    ProofVerifier.layer.pipe(Layer.provide(store)),
    PrBabysitter.layer.pipe(Layer.provide(store)),
  )
  return { sql, layer }
}

const repository = { full_name: "o/r" }
const check = (kind: "check_suite" | "check_run", sha: string, conclusion: string | null, id = 1) =>
  JSON.stringify({ action: "completed", repository, [kind]: { id, head_sha: sha, conclusion, pull_requests: [{ number: 7 }] } })
const suite = (sha: string, conclusion: string | null, id = 1) => check("check_suite", sha, conclusion, id)
const review = (state: string, commit_id?: string | null, action = "submitted", login: string | null = "alice") =>
  JSON.stringify({ action, repository, pull_request: { number: 7, head: { sha: "h1" } }, review: { state, commit_id, user: login && { login } } })
const pull = (action: string, sha: string, merged = false) =>
  JSON.stringify({ action, repository, pull_request: { number: 7, merged, head: { sha } } })
const at = (headSha: string) => ({ repo: "o/r", prNumber: 7, headSha })

const watched = Effect.gen(function* () {
  const babysitter = yield* PrBabysitter
  const verifier = yield* ProofVerifier
  const { taskId } = yield* seedTask
  yield* verifier.submit({ taskId, headSha: "h1", verifyExitCode: 0, level: "L1", summary: "" })
  const gate = yield* babysitter.watch({ ...at("h1"), taskId })
  return { babysitter, verifier, taskId, gateId: gate.decisionId }
})

describe("PrBabysitter", () => {
  it.effect("rejects a missing, wrong or changed webhook signature and accepts the right one", () =>
    Effect.gen(function* () {
      yield* verifyGithubSignature("{}", sign("{}", SECRET), SECRET)
      for (const [body, header] of [["{}", undefined], ["{}", sign("{}", "other")], ['{"a":1}', sign("{}", SECRET)]] as const)
        expect(yield* Effect.flip(verifyGithubSignature(body, header, SECRET))).toBeInstanceOf(InvalidInputError)
    }),
  )

  it.effect("moves open, ready, blocked and merged; neutral and skipped checks pass; stale heads and reviews are ignored", () =>
    Effect.gen(function* () {
      const { babysitter } = yield* watched
      expect((yield* babysitter.advance("check_suite", suite("old", "failure"))).state).toBe("open")
      yield* babysitter.advance("check_suite", suite("h1", "neutral"))
      yield* babysitter.advance("check_run", check("check_run", "h1", "skipped"))
      expect((yield* babysitter.advance("pull_request_review", review("APPROVED", "old"))).state).toBe("open")
      expect((yield* babysitter.advance("pull_request_review", review("APPROVED", "h1"))).state).toBe("ready")
      expect((yield* babysitter.advance("pull_request_review", review("DISMISSED", "h1", "dismissed"))).state).toBe("open")
      expect((yield* babysitter.advance("check_suite", suite("h1", "failure"))).state).toBe("blocked")
      expect((yield* babysitter.advance("check_suite", suite("h1", "success", 2))).state).toBe("blocked")
      expect((yield* babysitter.advance("pull_request", pull("closed", "h1", true))).state).toBe("merged")
    }).pipe(Effect.provide(world().layer)),
  )

  it.effect("keeps one review state per reviewer: another approval or a comment never clears requested changes", () =>
    Effect.gen(function* () {
      const { babysitter } = yield* watched
      yield* babysitter.advance("check_suite", suite("h1", "success"))
      yield* babysitter.advance("pull_request_review", review("CHANGES_REQUESTED", "h1", "submitted", "alice"))
      expect((yield* babysitter.advance("pull_request_review", review("APPROVED", "h1", "submitted", "bob"))).state).toBe("blocked")
      expect((yield* babysitter.advance("pull_request_review", review("COMMENTED", "h1", "submitted", "alice"))).state).toBe("blocked")
      expect((yield* babysitter.advance("pull_request_review", review("DISMISSED", "h1", "dismissed", "bob"))).state).toBe("blocked")
      expect((yield* babysitter.advance("pull_request_review", review("DISMISSED", "h0", "dismissed", "Alice"))).state).toBe("blocked")
      expect((yield* babysitter.advance("pull_request_review", review("COMMENTED", null, "submitted", null))).state).toBe("blocked")
      expect((yield* babysitter.advance("pull_request_review", review("APPROVED", "h1", "submitted", "alice"))).state).toBe("ready")
    }).pipe(Effect.provide(world().layer)),
  )

  it.effect("reopens a closed PR, and a re-watch at a new head keeps the watch id and one live gate", () => {
    const { sql, layer } = world()
    return Effect.gen(function* () {
      const { babysitter, taskId } = yield* watched
      yield* babysitter.advance("pull_request", pull("closed", "h1"))
      expect((yield* babysitter.advance("pull_request", pull("reopened", "h1"))).state).toBe("open")
      const first = yield* babysitter.watch({ ...at("h1"), taskId })
      const again = yield* babysitter.watch({ ...at("h2"), taskId })
      expect(again.watchId).toBe(first.watchId)
      const live = sql.exec("SELECT head_sha FROM decisions WHERE kind = 'merge' AND status = 'pending'")
      expect(live.toArray()).toEqual([{ head_sha: "h2" }])
    }).pipe(Effect.provide(layer))
  })

  it.effect("voids the proof and a cleared merge gate when the head moves", () => {
    const { layer } = world()
    return Effect.gen(function* () {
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
    }).pipe(Effect.provide(layer))
  })
})
