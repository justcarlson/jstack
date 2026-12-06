import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { PrBabysitter } from "../../app/babysit"
import { InvalidInputError } from "../../app/errors"
import { verifyGithubSignature } from "../../app/github"
import { ruleFor } from "../../app/policy"
import { EpicStore } from "../../app/store"
import { green, policy, REPO, SELF_APP, sign, STRICT_REPO, world } from "./helpers"

const SECRET = "hook-secret"
const repository = { full_name: REPO }
const run = (name: string, conclusion: string | null, over: Record<string, unknown> = {}) =>
  JSON.stringify({ action: "completed", repository, check_run: { id: 5, name, status: conclusion === null ? "in_progress" : "completed", conclusion, head_sha: "h1", app: { id: 15368 }, pull_requests: [{ number: 7 }], ...over } })
const review = (state: string, login: string, commit = "h1", action = "submitted") =>
  JSON.stringify({ action, repository, pull_request: { number: 7, head: { sha: "h1" } }, review: { state, commit_id: commit, user: { login } } })
const pull = (action: string, merged = false) => JSON.stringify({ action, repository, pull_request: { number: 7, merged, head: { sha: "h1" } } })
const watchPr = Effect.gen(function* () {
  const babysitter = yield* PrBabysitter
  return { babysitter, first: yield* babysitter.watch({ repo: REPO, prNumber: 7 }) }
})

describe("PrBabysitter", () => {
  it.effect("accepts only the right webhook signature", () => Effect.gen(function* () {
      yield* verifyGithubSignature("{}", sign("{}", SECRET), SECRET)
      for (const [body, header] of [["{}", undefined], ["{}", sign("{}", "other")], ['{"a":1}', sign("{}", SECRET)]] as const)
        expect(yield* Effect.flip(verifyGithubSignature(body, header, SECRET))).toBeInstanceOf(InvalidInputError)
    }))
  it.effect("hydrates from live GitHub: a green required check and no change request is ready at once", () => {
    const { layer } = world("h1", { checkRuns: [green(), green("lint", 2)], reviews: [{ login: "bob", state: "approved", commitId: "h1" }] })
    return Effect.gen(function* () {
      const { babysitter, first } = yield* watchPr
      expect([first.state, first.classification.tier, first.checkPosted]).toEqual(["ready", 1, true])
      expect(yield* babysitter.view(REPO, 7)).toMatchObject({ headSha: "h1", state: "ready", hydrated: true })
    }).pipe(Effect.provide(layer))
  })

  it.effect("filters events: only the required check of the right app counts, the policy run and stale reviews do not", () => {
    const { layer } = world("h1")
    return Effect.gen(function* () {
      const { babysitter, first } = yield* watchPr
      expect(first.state).toBe("open")
      const steps: ReadonlyArray<[string, string, string]> = [
        ["check_run", run("lint", "failure"), "open"], // another check never gates
        ["check_run", run("ci-ok", "success", { app: { id: 777 } }), "open"], // a same-named run of another app never gates
        ["check_run", run("jstack/policy", "failure", { app: { id: SELF_APP } }), "ignored"],
        ["check_run", run("ci-ok", "success", { id: 6 }), "ready"],
        ["pull_request_review", review("CHANGES_REQUESTED", "alice"), "blocked"],
        ["pull_request_review", review("APPROVED", "bob"), "blocked"], // another reviewer's approval clears nothing
        ["pull_request_review", review("COMMENTED", "alice"), "blocked"],
        ["pull_request_review", review("APPROVED", "alice", "old"), "blocked"], // a review of an old head is ignored
        ["pull_request_review", review("DISMISSED", "alice", "h1", "dismissed"), "ready"],
        ["pull_request", pull("closed", true), "merged"],
      ]
      for (const [event, body, state] of steps) expect((yield* babysitter.advance(event, body)).state).toBe(state)
    }).pipe(Effect.provide(layer))
  })

  it.effect("a repo that needs resolved threads stays blocked while one is open, and a new head replaces the old watch", () => {
    const { fake, layer, sql } = world("h1", { checkRuns: [green("quality-gate")], threads: [{ id: "t1", path: "a.ts", line: 3, body: "fix" }] })
    return Effect.gen(function* () {
      const babysitter = yield* PrBabysitter
      const first = yield* babysitter.watch({ repo: STRICT_REPO, prNumber: 7 })
      expect([first.state, first.signals.threadsUnresolved]).toEqual(["blocked", 1])
      fake.headSha = "h2"; fake.threads = []; fake.checkRuns = []
      const next = yield* babysitter.watch({ repo: STRICT_REPO, prNumber: 7 })
      expect([next.watchId !== first.watchId, next.headSha, next.state]).toEqual([true, "h2", "open"])
      expect(sql.exec("SELECT head_sha FROM pr_watches").toArray()).toEqual([{ head_sha: "h2" }])
    }).pipe(Effect.provide(layer))
  })
  it.effect("fails closed to Tier 2 on a protected path or unknown owner, while owner wildcards match and exact rules beat them", () => {
    const { fake, layer, sql } = world("h1", { pullFiles: [{ filename: ".github/workflows/ci.yml", previousFilename: null }] })
    return Effect.gen(function* () {
      const [babysitter, store] = yield* Effect.all([PrBabysitter, EpicStore])
      const { taskIds } = yield* store.createEpic({ title: "t", goal: "g", tasks: [{ title: "w", fileScope: [] }] })
      const protectedPr = yield* babysitter.watch({ repo: REPO, prNumber: 7, taskId: taskIds[0] })
      expect([protectedPr.classification.tier, protectedPr.classification.paths, fake.checks.map((c) => c.state)]).toEqual([2, [".github/workflows/ci.yml"], ["action_required"]])
      expect(sql.exec("SELECT head_sha, risk_tier, protected_paths_json FROM pr_watches").toArray()).toEqual([{ head_sha: "h1", risk_tier: 2, protected_paths_json: JSON.stringify([".github/workflows/ci.yml"]) }])
      expect((yield* babysitter.advance("pull_request", pull("closed", true))).state).toBe("merged")
      expect(sql.exec("SELECT status FROM tasks WHERE id = ?", taskIds[0]!).toArray()).toEqual([{ status: "merged" }])
      fake.pullFiles = fake.compareFiles = [{ filename: "src/app.ts", previousFilename: null }]
      expect([(yield* babysitter.watch({ repo: "someone/else", prNumber: 8 })).classification.tier, ruleFor(policy, "acme/*")]).toEqual([2, undefined])
      const [wild, exact] = [yield* babysitter.watch({ repo: "Acme/New-App", prNumber: 9 }), yield* babysitter.watch({ repo: "acme/Strict-Repo", prNumber: 10 })]
      expect([wild.classification.tier, wild.rule?.check, exact.classification.tier, exact.rule?.check, exact.rule?.strict]).toEqual([1, "ci-ok", 1, "quality-gate", true])
    }).pipe(Effect.provide(layer))
  })
})
