import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite"
import type { SqlRow, SqlValue } from "apps"
import { Effect } from "effect"
import { EpicStore, type SqlExec, type SqlLike } from "../../app/store"

const migration = readFileSync(
  new URL("../../app/migrations/0001_jstack_core.sql", import.meta.url),
  "utf8",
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
  db.exec(migration)
  const exec: SqlExec["exec"] = (query, ...bindings) => {
    const statement = db.prepare(query)
    const args = bindings.map(toInput)
    if (statement.columns().length === 0) {
      const rowsWritten = Number(statement.run(...args).changes)
      return { toArray: () => [], rowsWritten }
    }
    const rows = statement.all(...args).map(toRow)
    return { toArray: () => rows, rowsWritten: /^\s*(insert|update|delete)/i.test(query) ? rows.length : 0 }
  }
  return {
    exec,
    transaction: (work) => {
      db.exec("BEGIN")
      // oxlint-disable-next-line executor/no-try-catch-or-throw -- the sync transaction adapter must roll back
      try {
        const result = work({ exec })
        db.exec("COMMIT")
        return result
        // oxlint-disable-next-line executor/no-try-catch-or-throw -- adapter boundary
      } catch (error) {
        db.exec("ROLLBACK")
        // oxlint-disable-next-line executor/no-try-catch-or-throw -- rethrow after rollback
        throw error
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
