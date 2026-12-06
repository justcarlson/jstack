import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { mergeGuarded } from "../../app/merge"
import { GOOD_BODY, green, NO_CI_REPO, prove, REPO, STRICT_REPO, world } from "./helpers"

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

  it.effect("merges a Tier 1 PR once on a verified proof for the live head and green CI, and handles 0-CI repos", () => {
    const { fake, layer } = world("aaa", { checkRuns: [green()] })
    return Effect.gen(function* () {
      yield* prove("aaa")
      expect(yield* guarded).toMatchObject({ status: "merged", merged: true, tier: 1, sha: "aaa" }); expect(fake.merges).toEqual(MERGE)
      const other = { id: 2, name: "preview", status: "completed", conclusion: "failure", appId: 999 }
      yield* prove("aaa", {}, NO_CI_REPO); const noCi = mergeGuarded({ repo: NO_CI_REPO, prNumber: 7 })
      fake.checkRuns = [other, { id: 3, name: "test", status: "in_progress", conclusion: null, appId: 15368 }]; expect((yield* noCi).status).toBe("waiting")
      fake.checkRuns = [{ id: 4, name: "test", status: "completed", conclusion: "failure", appId: 15368 }]; expect((yield* noCi).status).toBe("blocked")
      fake.checkRuns = [other]; expect(yield* noCi).toMatchObject({ status: "merged", merged: true, tier: 1, sha: "aaa" })
    }).pipe(Effect.provide(layer))
  })
  it.effect("Tier 2 returns requires_human_merge with the PR URL and never calls GitHub to merge", () => {
    const { fake, layer } = world("aaa", { checkRuns: [green()], pullFiles: workflow })
    return Effect.gen(function* () {
      yield* prove("aaa")
      const result = yield* guarded
      expect(result).toMatchObject({ status: "requires_human_merge", merged: false, tier: 2, prUrl: `https://github.com/${REPO}/pull/7` })
      expect(result.nextAction).toMatch(/natively in GitHub/); expect(result.reasons.length).toBeGreaterThan(0)
      yield* guarded; expect(fake.merges).toEqual([])
    }).pipe(Effect.provide(layer))
  })

  it.effect("Tier 2 stays human-only with no proof, a failing check or a moved head", () => {
    const { fake, layer } = world("aaa", { checkRuns: [{ ...green(), conclusion: "failure" }], pullFiles: workflow })
    return Effect.gen(function* () {
      expect((yield* guarded).status).toBe("requires_human_merge")
      fake.headSha = "bbb"
      expect((yield* guarded).status).toBe("requires_human_merge")
      expect(fake.merges).toEqual([])
    }).pipe(Effect.provide(layer))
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
