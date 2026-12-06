import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { ProofVerifier } from "../../app/proof"
import { migrationText, proofOf, prove, REPO, world } from "./helpers"

const verify = (head: string) => Effect.gen(function* () { return yield* (yield* ProofVerifier).verify(REPO, 7, head) })

describe("ProofVerifier", () => {
  it.effect("recomputes every SHA-256 on the server: a good packet verifies for its head only", () => {
    const { layer } = world("aaa")
    return Effect.gen(function* () {
      expect(yield* prove("aaa")).toMatchObject({ verified: true, level: "L1", failures: [] })
      expect(yield* verify("aaa")).toMatchObject({ headSha: "aaa" })
      expect(yield* Effect.flip(verify("bbb"))).toMatchObject({ _tag: "ProofShaMismatchError" })
    }).pipe(Effect.provide(layer))
  })

  it.effect("fails a tampered log, an empty log, a failing step, a stale step and a missing level, and stores no verified row", () => {
    const { layer, sql } = world("aaa")
    return Effect.gen(function* () {
      const bad: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
        [{ log_sha256: "0".repeat(64) }, "log hash mismatch"],
        [{ output_bytes: 0 }, "empty output"],
        [{ exit_code: 1 }, "exited 1"],
        [{ head_sha: "old" }, "stale step"],
        [{ level: "L0" }, "level L1 required, reached L0"],
      ]
      for (const [over, text] of bad) expect((yield* prove("aaa", over)).failures.join("\n")).toContain(text)
      expect(yield* Effect.flip(verify("aaa"))).toMatchObject({ _tag: "ProofMissingError" })
      expect(sql.exec("SELECT COUNT(*) AS n FROM proof_packets WHERE verified = 1").toArray()).toEqual([{ n: 0 }])
    }).pipe(Effect.provide(layer))
  })

  it.effect("refuses a packet for a head that is not the live head", () => {
    const { layer } = world("aaa")
    return Effect.gen(function* () {
      const submit = (yield* ProofVerifier).submit({ repo: REPO, prNumber: 7, headSha: "old", packJson: "{}", files: [] })
      expect(yield* Effect.flip(submit)).toMatchObject({ _tag: "ProofShaMismatchError" })
    }).pipe(Effect.provide(layer))
  })

  it.effect("fetches a pr-image link that ends in ?raw=true and rejects a bad percent escape as invalid input", () => {
    const sha = "a".repeat(40), { layer } = world("aaa", { assets: { [`${sha}:p/s 1.log`]: new TextEncoder().encode("ok\n") } })
    const send = (name: string) => Effect.gen(function* () {
      return yield* (yield* ProofVerifier).submit({ repo: REPO, prNumber: 7, headSha: "aaa", packJson: proofOf("aaa").packJson, files: [{ path: "s1.log", url: `https://github.com/${REPO}/raw/${sha}/p/${name}` }] })
    })
    return Effect.gen(function* () {
      expect(yield* send("s%201.log?raw=true")).toMatchObject({ verified: true })
      expect(yield* Effect.flip(send("%E0%A4%A"))).toMatchObject({ _tag: "InvalidInputError" })
    }).pipe(Effect.provide(layer))
  })
})

describe("migrations", () => {
  it("0004 keeps every row of 0001 to 0003, drops the leases and digests, and adds the thread columns", () => {
    const db = new DatabaseSync(":memory:")
    for (const name of ["0001_jstack_core.sql", "0002_jstack_control_plane.sql", "0003_hill_climb.sql"]) db.exec(migrationText(name))
    db.exec("INSERT INTO proof_packets (id, task_id, head_sha, verified, created_at) VALUES ('p', 't', 'aaa', 1, 'now')")
    db.exec("INSERT INTO decisions (id, epic_id, kind, status, created_at) VALUES ('d', 'e', 'merge', 'pending', 'now')")
    db.exec("INSERT INTO pr_watches (id, repo, pr_number, task_id, head_sha, updated_at) VALUES ('w', 'o/r', 7, 't', 'aaa', 'now')")
    db.exec("INSERT INTO epics (id, title, goal, created_at, updated_at) VALUES ('e', 't', 'g', 'now', 'now')")
    db.exec(migrationText("0004_jstack_v1.sql"))
    expect(db.prepare("SELECT id, task_id, head_sha, verified, repo FROM proof_packets").all()).toEqual([{ id: "p", task_id: "t", head_sha: "aaa", verified: 1, repo: null }])
    expect(db.prepare("SELECT id, risk_tier, protected_paths_json FROM decisions").all()).toEqual([{ id: "d", risk_tier: 0, protected_paths_json: "[]" }])
    expect(db.prepare("SELECT id, hydrated, threads_unresolved FROM pr_watches").all()).toEqual([{ id: "w", hydrated: 0, threads_unresolved: 0 }])
    expect(db.prepare("SELECT orchestrator_thread_id, main_thread_id, environment_id FROM epics").all()).toEqual([{ orchestrator_thread_id: null, main_thread_id: null, environment_id: null }])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('task_leases', 'hindsight_digests', 'climbs')").all()).toEqual([{ name: "climbs" }])
  })
})
