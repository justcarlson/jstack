import { createHash, createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite"
import type { SqlRow, SqlValue } from "apps"
import { Effect, Layer } from "effect"
import { PrBabysitter } from "../../app/babysit"
import { type CheckRunInfo, type FakeGithub, GitHubGateway, makeFakeGithub } from "../../app/github"
import { makePolicy } from "../../app/policy"
import { ProofVerifier } from "../../app/proof"
import { EpicStore, type SqlExec, type SqlLike } from "../../app/store"

export const migrationText = (name: string): string => readFileSync(new URL(`../../app/migrations/${name}`, import.meta.url), "utf8")
const migrations =["0001_jstack_core.sql", "0002_jstack_control_plane.sql", "0003_hill_climb.sql", "0004_jstack_v1.sql", "0005_headless_tier.sql"].map((name) =>
  readFileSync(new URL(`../../app/migrations/${name}`, import.meta.url), "utf8"),
)

const toInput = (value: SqlValue): SQLInputValue => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)
const fromOutput = (value: SQLOutputValue): SqlValue => (typeof value === "bigint" ? Number(value) : value instanceof Uint8Array ? new Uint8Array(value).buffer : value)
const toRow = (row: Record<string, SQLOutputValue>): SqlRow => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, fromOutput(value)]))

/** A fresh in-memory database with the real migration applied. */
export const makeMemorySql = (): SqlLike => {
  const db = new DatabaseSync(":memory:")
  for (const migration of migrations) db.exec(migration)
  const exec: SqlExec["exec"] = (query, ...bindings) => {
    const statement = db.prepare(query)
    const args = bindings.map(toInput)
    if (statement.columns().length === 0) return statement.run(...args), { toArray: () => [] }
    const rows = statement.all(...args).map(toRow)
    return { toArray: () => rows }
  }
  return {
    exec,
    transaction: (work) => {
      db.exec("BEGIN")
      // oxlint-disable-next-line executor/no-try-catch-or-throw -- adapter boundary: a DO transaction rolls back on throw
      try {
        const result = work({ exec })
        db.exec("COMMIT")
        return result
      } catch (e) {
        db.exec("ROLLBACK")
        // oxlint-disable-next-line executor/no-try-catch-or-throw -- rethrow after rollback
        throw e
      }
    },
  }
}

/** One epic with one task. Returns the ids the tests need. */
export const seedTask = Effect.gen(function* () {
  const { epicId, taskIds } = yield* (yield* EpicStore).createEpic({ title: "epic", goal: "goal", tasks: [{ title: "task", fileScope: [] }] })
  return { epicId, taskId: taskIds[0] ?? "" }
})

export const sign = (body: string, secret: string): string => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`

export const REPO = "justcarlson/jstack", STRICT_REPO = "acme/strict-repo", NO_CI_REPO = "acme/no-ci"
export const policy = makePolicy({ repoRules: { "acme/*": { check: "ci-ok", integrationId: 15368, strict: false, requireConversationResolution: false }, [STRICT_REPO]: { check: "quality-gate", integrationId: 15368, strict: true, requireConversationResolution: true }, [NO_CI_REPO]: { check: null, integrationId: 15368, strict: false, requireConversationResolution: false } } })
export const SELF_APP = 99
/** A PR body that passes `lint_pr`. */
export const GOOD_BODY =
  "## Summary\nOne sentence.\n```\na -> b\n```\n## Evidence\n**Before:** it broke.\n**After:** it works.\n## Merge Danger\n**Door:** two-way\n**Blast Radius:** one app\nCreated with a tool"
export const green = (name = "ci-ok", id = 1): CheckRunInfo => ({ id, name, status: "completed", conclusion: "success", appId: 15368 })

/** One in-memory store, one fake GitHub PR at `head`, and every layer a merge needs. */
export const world = (head: string, over: Partial<FakeGithub> = {}) => {
  const sql = makeMemorySql()
  const fake = makeFakeGithub(head, over)
  fake.pull = { ...fake.pull, body: GOOD_BODY, ...over.pull }
  const base = Layer.mergeAll(EpicStore.layer(sql), GitHubGateway.fake(fake))
  const layer = Layer.mergeAll(base, ProofVerifier.layer.pipe(Layer.provide(base)), PrBabysitter.layer({ selfAppId: SELF_APP, policy }).pipe(Layer.provide(base)))
  return { sql, fake, layer }
}

/** A `jstack.proof/1` packet with one passing step at `head`; `over` changes the step. */
export const proofOf = (head: string, over: Record<string, unknown> = {}) => {
  const log = "ok\n"
  const step = { id: "s1", label: "test", level: "L1", exit_code: 0, head_sha: head, log: "s1.log", log_sha256: createHash("sha256").update(log).digest("hex"), output_bytes: 3, ...over }
  return { packJson: JSON.stringify({ schema: "jstack.proof/1", head_sha: head, required_level: "L1", steps: [step] }), files: [{ path: "s1.log", content: log }] }
}

export const prove = (head: string, over: Record<string, unknown> = {}, repo = REPO) =>
  Effect.gen(function* () { return yield* (yield* ProofVerifier).submit({ repo, prNumber: 7, headSha: head, ...proofOf(head, over) }) })
