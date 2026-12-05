import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { InvalidInputError } from "../../app/errors"
import { EpicStore, type SqlLike } from "../../app/store"
import { makeMemorySql, seedTask } from "./helpers"

const racing = (inner: SqlLike): SqlLike => ({
  ...inner,
  exec: (query, ...bindings) => {
    const result = inner.exec(query, ...bindings)
    if (query.startsWith("SELECT id, title, status, rev FROM epics")) inner.exec("UPDATE epics SET rev = rev + 1")
    return result
  },
})

describe("EpicStore.steer", () => {
  it.effect("refuses a stale rev and writes no decision, even when the rev moves mid-call", () => {
    const sql = makeMemorySql()
    return Effect.gen(function* () {
      const store = yield* EpicStore
      const { epicId } = yield* seedTask
      const error = yield* Effect.flip(store.steer(epicId, 1, "lost the race"))
      expect(error).toBeInstanceOf(InvalidInputError)
      expect(sql.exec("SELECT COUNT(*) AS n FROM decisions WHERE kind = 'steer'").toArray()).toEqual([{ n: 0 }])
    }).pipe(Effect.provide(EpicStore.layer(racing(sql))))
  })

  it.effect("epicStatus lists the notes newest first", () => Effect.gen(function* () {
      const [store, { epicId }] = [yield* EpicStore, yield* seedTask]
      const first = yield* store.steer(epicId, 1, "first")
      yield* store.steer(epicId, first.rev, "second")
      expect((yield* store.epicStatus(epicId)).notes.map((n) => n.note)).toEqual(["second", "first"])
    }).pipe(Effect.provide(EpicStore.layer(makeMemorySql()))))
})
