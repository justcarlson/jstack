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
const suite = (sha: string, conclusion: string) =>
  JSON.stringify({
    action: "completed",
    repository,
    check_suite: { head_sha: sha, conclusion, pull_requests: [{ number: 7 }] },
  })
const review = (state: string) =>
  JSON.stringify({
    action: "submitted",
    repository,
    pull_request: { number: 7, head: { sha: "h1" } },
    review: { state },
  })
const pull = (action: string, sha: string, merged = false) =>
  JSON.stringify({ action, repository, pull_request: { number: 7, merged, head: { sha } } })

/** Seed a proven task and watch its PR at head `h1`. */
const watched = Effect.gen(function* () {
  const babysitter = yield* PrBabysitter
  const verifier = yield* ProofVerifier
  const { taskId } = yield* seedTask
  yield* verifier.submit({ taskId, headSha: "h1", verifyExitCode: 0, level: "L1", summary: "" })
  yield* babysitter.watch({ repo: "o/r", prNumber: 7, taskId, headSha: "h1" })
  return { babysitter, verifier, taskId }
})

describe("webhook signature", () => {
  it.effect("rejects a missing header and a wrong signature", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(verifyGithubSignature("{}", undefined, SECRET))
      const wrong = yield* Effect.flip(verifyGithubSignature("{}", sign("{}", "other"), SECRET))
      expect(missing).toBeInstanceOf(InvalidInputError)
      expect(wrong).toBeInstanceOf(InvalidInputError)
    }),
  )

  it.effect("accepts the right signature and rejects a changed body", () =>
    Effect.gen(function* () {
      yield* verifyGithubSignature("{}", sign("{}", SECRET), SECRET)
      const changed = yield* Effect.flip(verifyGithubSignature('{"a":1}', sign("{}", SECRET), SECRET))
      expect(changed).toBeInstanceOf(InvalidInputError)
    }),
  )

  it.effect("ingest refuses a bad signature before it touches state", () => {
    const { sql, layer } = world()
    return Effect.gen(function* () {
      const { babysitter } = yield* watched
      const error = yield* Effect.flip(
        babysitter.ingest({ event: "check_suite", body: suite("h1", "failure"), signature: "sha256=00", secret: SECRET }),
      )
      expect(error).toBeInstanceOf(InvalidInputError)
      expect(sql.exec("SELECT checks FROM pr_watches").toArray()).toEqual([{ checks: "pending" }])
    }).pipe(Effect.provide(layer))
  })
})

describe("PrBabysitter", () => {
  it.effect("moves open, ready, blocked and merged from webhook events", () => {
    const { layer } = world()
    return Effect.gen(function* () {
      const { babysitter } = yield* watched
      const passed = yield* babysitter.advance("check_suite", suite("h1", "success"))
      expect(passed.state).toBe("open")
      const approved = yield* babysitter.advance("pull_request_review", review("APPROVED"))
      expect(approved.state).toBe("ready")
      const failed = yield* babysitter.advance("check_suite", suite("h1", "failure"))
      expect(failed.state).toBe("blocked")
      const merged = yield* babysitter.advance("pull_request", pull("closed", "h1", true))
      expect(merged.state).toBe("merged")
    }).pipe(Effect.provide(layer))
  })

  it.effect("ignores a check result for a head that is not the watched one", () => {
    const { layer } = world()
    return Effect.gen(function* () {
      const { babysitter } = yield* watched
      const stale = yield* babysitter.advance("check_suite", suite("old", "failure"))
      expect(stale.state).toBe("open")
    }).pipe(Effect.provide(layer))
  })

  it.effect("voids the proof when the head moves", () => {
    const { layer } = world()
    return Effect.gen(function* () {
      const { babysitter, verifier, taskId } = yield* watched
      yield* verifier.verify(taskId, "h1")
      const moved = yield* babysitter.advance("pull_request", pull("synchronize", "h2"))
      expect(moved.state).toBe("open")
      const again = yield* Effect.flip(verifier.verify(taskId, "h1"))
      expect(again).toMatchObject({ _tag: "ProofMissingError" })
      const next = yield* Effect.flip(verifier.verify(taskId, "h2"))
      expect(next).toMatchObject({ _tag: "ProofMissingError" })
    }).pipe(Effect.provide(layer))
  })
})
