import { Context, Effect, Layer, Schema } from "effect"
import type { StoreError } from "./errors"
import { NotFoundError } from "./errors"
import type { EpicListResult, WaveListResult } from "./schema"
import { EpicStore } from "./store"

const EpicRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  mode: Schema.String,
  stage: Schema.String,
  done: Schema.Number,
  total: Schema.Number,
})
const WaveRow = Schema.Struct({ id: Schema.String, ordinal: Schema.Number, status: Schema.String })
const TaskRow = Schema.Struct({
  id: Schema.String,
  wave_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  pr_url: Schema.NullOr(Schema.String),
})
const decodeEpics = Schema.decodeUnknownEffect(Schema.Array(EpicRow))
const decodeWaves = Schema.decodeUnknownEffect(Schema.Array(WaveRow))
const decodeTasks = Schema.decodeUnknownEffect(Schema.Array(TaskRow))

export class EpicViews extends Context.Service<
  EpicViews,
  {
    readonly epics: Effect.Effect<typeof EpicListResult.Type, StoreError>
    /** Waves with their tasks. With no `epicId`, the newest active epic. */
    readonly waves: (
      epicId: string | undefined,
    ) => Effect.Effect<typeof WaveListResult.Type, NotFoundError | StoreError>
  }
>()("jstack/EpicViews") {
  static layer: Layer.Layer<EpicViews, never, EpicStore> = Layer.effect(
    EpicViews,
    Effect.gen(function* () {
      const store = yield* EpicStore

      const epics = Effect.gen(function* () {
        const rows = yield* store.all(
          decodeEpics,
          "SELECT e.id, e.title, e.status, e.mode, e.stage, (SELECT COUNT(*) FROM tasks t WHERE t.epic_id = e.id AND t.status IN ('done', 'merged')) AS done, (SELECT COUNT(*) FROM tasks t WHERE t.epic_id = e.id) AS total FROM epics e ORDER BY e.created_at DESC, e.rowid DESC LIMIT 100",
        )
        return {
          epics: rows.map((r) => ({
            epicId: r.id,
            title: r.title,
            status: r.status,
            mode: r.mode,
            stage: r.stage,
            tasksDone: r.done,
            tasksTotal: r.total,
          })),
        }
      })

      const waves = Effect.fn("jstack.views.waves")(function* (requested: string | undefined) {
        const epicId = requested ?? (yield* store.latestActiveEpic)
        const known = yield* store.all(decodeEpics, "SELECT id, title, status, mode, stage, 0 AS done, 0 AS total FROM epics WHERE id = ?", epicId)
        if (known.length === 0) {
          return yield* new NotFoundError({ entity: "epic", id: epicId, message: `no epic ${epicId}` })
        }
        const waveRows = yield* store.all(
          decodeWaves,
          "SELECT id, ordinal, status FROM waves WHERE epic_id = ? ORDER BY ordinal ASC",
          epicId,
        )
        const taskRows = yield* store.all(
          decodeTasks,
          "SELECT id, wave_id, title, status, pr_url FROM tasks WHERE epic_id = ? ORDER BY created_at ASC, rowid ASC",
          epicId,
        )
        return {
          epicId,
          waves: waveRows.map((w) => ({
            waveId: w.id,
            ordinal: w.ordinal,
            status: w.status,
            tasks: taskRows
              .filter((t) => t.wave_id === w.id)
              .map((t) => ({ id: t.id, title: t.title, status: t.status, prUrl: t.pr_url })),
          })),
        }
      })

      return EpicViews.of({ epics, waves })
    }),
  )
}
