import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { InvalidInputError } from "../../app/errors"
import { mergeGuarded, resolveGateFlow } from "../../app/merge"
import { GOOD_BODY, green, prove, REPO, STRICT_REPO, world } from "./helpers"

const guarded = mergeGuarded({ repo: REPO, prNumber: 7 })
const workflow = [{ filename: ".github/workflows/ci.yml", previousFilename: null }]
const MERGE = [{ repo: REPO, pr: 7, sha: "aaa" }]

describe("mergeGuarded", () => {
  it.effect("blocks without a proof, with a proof of an older head, and with a failing or pending check, and never calls GitHub", () => {
    const { fake, layer } = world("aaa")
    return Effect.gen(function* () {
      expect((yield* guarded).reasons[0]).toMatch(/no verified proof/)
      yield* prove("aaa")
      expect((yield* guarded).status).toBe("waiting") // the required check has not reported
      fake.checkRuns = [{ ...green(), conclusion: "failure" }]
      expect((yield* guarded).status).toBe("blocked")
      fake.checkRuns = [green()]
      fake.pull = { ...fake.pull, draft: true }
      expect((yield* guarded).reasons.join()).toMatch(/draft/)
      fake.pull = { ...fake.pull, draft: false }
      fake.headSha = "bbb"
      expect((yield* guarded).reasons[0]).toMatch(/proof covers aaa/)
      expect(fake.merges).toEqual([])
    }).pipe(Effect.provide(layer))
  })

  it.effect("merges a Tier 1 PR once on a verified proof for the live head and green CI", () => {
    const { fake, layer } = world("aaa", { checkRuns: [green()] })
    return Effect.gen(function* () {
      yield* prove("aaa")
      expect(yield* guarded).toMatchObject({ status: "merged", merged: true, tier: 1, sha: "aaa" })
      expect(fake.merges).toEqual(MERGE)
    }).pipe(Effect.provide(layer))
  })

  it.effect("Tier 2 opens a gate and waits; a head moved after the approval needs a new gate; a human clears the exact head", () => {
    const { fake, layer } = world("aaa", { checkRuns: [green()], pullFiles: workflow })
    return Effect.gen(function* () {
      yield* prove("aaa")
      const pending = yield* guarded
      expect([pending.status, pending.tier, fake.merges]).toEqual(["pending_gate", 2, []])
      const id = pending.decisionId ?? ""
      const clear = (allowWithoutProof: boolean) => resolveGateFlow({ decisionId: id, outcome: "cleared", note: "ok", clearedBy: "me", allowWithoutProof })
      fake.headSha = "bbb"
      expect(yield* Effect.flip(clear(false))).toBeInstanceOf(InvalidInputError)
      fake.headSha = "aaa"
      const base = fake.pull
      fake.pull = { ...base, baseRef: "release" } // a retarget on the same head voids the approval
      expect(yield* Effect.flip(clear(false))).toBeInstanceOf(InvalidInputError)
      fake.pull = base
      expect(yield* clear(false)).toMatchObject({ status: "cleared", merge: { merged: true } })
      expect(fake.merges).toEqual(MERGE)
      expect(yield* Effect.flip(clear(false))).toBeInstanceOf(InvalidInputError)
    }).pipe(Effect.provide(layer))
  })

  it.effect("a cleared gate with no proof waits for one; allow_without_proof merges at once; a spent gate is refused", () => {
    const withoutProof = world("aaa", { checkRuns: [green()], pullFiles: workflow })
    const allowed = world("aaa", { checkRuns: [green()], pullFiles: workflow })
    const clear = (decisionId: string, allowWithoutProof: boolean) => resolveGateFlow({ decisionId, outcome: "cleared", note: "hotfix", clearedBy: "me", allowWithoutProof })
    return Effect.gen(function* () {
      const id = (yield* guarded).decisionId ?? ""
      expect((yield* clear(id, false)).merge).toMatchObject({ merged: false, status: "blocked" })
      yield* prove("aaa")
      expect(yield* guarded).toMatchObject({ merged: true })
      expect(withoutProof.fake.merges).toEqual(MERGE)
    }).pipe(Effect.provide(withoutProof.layer), Effect.andThen(Effect.gen(function* () {
      const id = (yield* guarded).decisionId ?? ""
      expect((yield* clear(id, true)).merge).toMatchObject({ merged: true })
      expect(allowed.fake.merges).toEqual(MERGE)
      expect(yield* Effect.flip(clear(id, true))).toBeInstanceOf(InvalidInputError)
    }).pipe(Effect.provide(allowed.layer))))
  })

  it.effect("a strict repo that is behind its base is updated, not merged; an open thread blocks and is listed", () => {
    const { fake, layer } = world("aaa", { checkRuns: [green("quality-gate")], pull: { baseRef: "main", defaultBranch: "main", body: GOOD_BODY, mergeableState: "behind", state: "open", draft: false, merged: false } })
    const strict = mergeGuarded({ repo: STRICT_REPO, prNumber: 7 })
    return Effect.gen(function* () {
      expect([(yield* strict).status, fake.updates]).toEqual(["updating_branch", [{ repo: STRICT_REPO, pr: 7, headSha: "aaa" }]])
      fake.pull = { ...fake.pull, mergeableState: "clean" }
      fake.threads = [{ id: "t1", path: "a.ts", line: 3, body: "fix this" }]
      expect(yield* strict).toMatchObject({ status: "blocked", threads: [{ id: "t1", path: "a.ts", line: 3, body: "fix this" }] })
      expect(fake.merges).toEqual([])
    }).pipe(Effect.provide(layer))
  })
})
