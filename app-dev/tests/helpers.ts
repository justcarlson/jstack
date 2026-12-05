import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite"
import type { SqlRow, SqlValue } from "apps"
import { Effect } from "effect"
import { EpicStore, type SqlLike } from "../../app/store"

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
  return {
    exec: (query, ...bindings) => ({ toArray: () => db.prepare(query).all(...bindings.map(toInput)).map(toRow) }),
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
