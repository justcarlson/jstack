import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite"
import type { SqlRow, SqlValue } from "apps"
import { Effect } from "effect"
import { EpicStore, type SqlExec, type SqlLike } from "../../app/store"

const migrations = ["0001_jstack_core.sql", "0002_jstack_control_plane.sql"].map((name) =>
  readFileSync(new URL(`../../app/migrations/${name}`, import.meta.url), "utf8"),
)

const toInput = (value: SqlValue): SQLInputValue =>
  value instanceof ArrayBuffer ? new Uint8Array(value) : value
const fromOutput = (value: SQLOutputValue): SqlValue => {
  if (typeof value === "bigint") return Number(value)
  return value instanceof Uint8Array ? new Uint8Array(value).buffer : value
}
const toRow = (row: Record<string, SQLOutputValue>): SqlRow =>
  Object.fromEntries(Object.entries(row).map(([key, value]) => [key, fromOutput(value)]))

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
  const store = yield* EpicStore
  const { epicId, taskIds } = yield* store.createEpic({
    title: "epic",
    goal: "goal",
    tasks: [{ title: "task", fileScope: [] }],
  })
  const taskId = taskIds[0] ?? ""
  return { epicId, taskId }
})

export const sign = (body: string, secret: string): string =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`
