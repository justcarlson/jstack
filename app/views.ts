import { Context, Effect, Layer, Schema } from "effect"
import type { StoreError } from "./errors"
import { InvalidInputError, NotFoundError } from "./errors"
import type { EpicListResult, InboxItem, PrWatchView, StatusResult, WaveListResult } from "./schema"
import { EpicStore } from "./store"
import { TasteFanout } from "./taste-fanout"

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
const WatchRow = Schema.Struct({
  id: Schema.String,
  head_sha: Schema.String,
  state: Schema.String,
  checks: Schema.String,
  review: Schema.String,
  threads_unresolved: Schema.Number,
  mergeable_state: Schema.NullOr(Schema.String),
  hydrated: Schema.Number,
  task_id: Schema.NullOr(Schema.String),
})
const ProofRow = Schema.Struct({ verified: Schema.Number })
const decodeEpics = Schema.decodeUnknownEffect(Schema.Array(EpicRow))
const decodeWaves = Schema.decodeUnknownEffect(Schema.Array(WaveRow))
const decodeTasks = Schema.decodeUnknownEffect(Schema.Array(TaskRow))
const decodeWatches = Schema.decodeUnknownEffect(Schema.Array(WatchRow))
const decodeProofs = Schema.decodeUnknownEffect(Schema.Array(ProofRow))

export class EpicViews extends Context.Service<
  EpicViews,
  {
    readonly epics: Effect.Effect<typeof EpicListResult.Type, StoreError>
    /** Waves with their tasks. With no `epicId`, the newest active epic. */
    readonly waves: (
      epicId: string | undefined,
    ) => Effect.Effect<typeof WaveListResult.Type, NotFoundError | StoreError>
    /** Open decisions. A merge gate also says whether its exact head has a verified proof. */
    readonly inbox: Effect.Effect<ReadonlyArray<InboxItem>, StoreError>
    /** The newest stored watch of a PR, its gate and its proof state. No GitHub call. */
    readonly prWatch: (
      repo: string,
      prNumber: number,
      headSha: string | undefined,
    ) => Effect.Effect<typeof PrWatchView.Type | null, StoreError>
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

      const proofStatus = Effect.fn("jstack.views.proofStatus")(function* (repo: string, prNumber: number, headSha: string) {
        const rows = yield* store.all(
          decodeProofs,
          "SELECT verified FROM proof_packets WHERE repo = ? AND pr_number = ? AND head_sha = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
          repo,
          prNumber,
          headSha,
        )
        return rows[0]?.verified === 1 ? "verified" : "missing"
      })

      const inbox = Effect.gen(function* () {
        const items = yield* store.inbox
        return yield* Effect.forEach(items, (item) =>
          Effect.gen(function* () {
            const merge = item.repo !== null && item.prNumber !== null && item.headSha !== null
            const proof = merge ? yield* proofStatus(item.repo ?? "", item.prNumber ?? 0, item.headSha ?? "") : "n/a"
            return { ...item, proofStatus: proof }
          }),
        )
      })

      const prWatch = Effect.fn("jstack.views.prWatch")(function* (
        repo: string,
        prNumber: number,
        headSha: string | undefined,
      ) {
        const rows = yield* store.all(
          decodeWatches,
          "SELECT id, head_sha, state, checks, review, threads_unresolved, mergeable_state, hydrated, task_id FROM pr_watches WHERE repo = ? AND pr_number = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1",
          repo,
          prNumber,
        )
        const row = rows[0]
        if (row === undefined) return null
        const gate = yield* store.mergeDecision({ repo, prNumber, headSha: row.head_sha })
        return {
          repo,
          prNumber,
          watchId: row.id,
          headSha: row.head_sha,
          state: row.state,
          checks: row.checks,
          review: row.review,
          threadsUnresolved: row.threads_unresolved,
          mergeableState: row.mergeable_state,
          hydrated: row.hydrated === 1,
          taskId: row.task_id,
          riskTier: gate?.riskTier ?? 0,
          protectedPaths: gate?.protectedPaths ?? [],
          gateId: gate?.id ?? null,
          gateStatus: gate?.status ?? null,
          autoMergePending: gate?.autoMergePending ?? false,
          proofStatus: yield* proofStatus(repo, prNumber, row.head_sha),
          stale: headSha !== undefined && headSha !== row.head_sha,
        }
      })

      return EpicViews.of({ epics, waves, inbox, prWatch })
    }),
  )
}

const VIEWS = ["epic", "all", "epics", "waves", "inbox", "taste", "pr"] as const

/** The input of `status`. Every field is optional. */
export interface StatusRequest {
  readonly epicId?: string | undefined
  readonly view?: string | undefined
  readonly roundId?: string | undefined
  readonly repo?: string | undefined
  readonly prNumber?: number | undefined
  readonly headSha?: string | undefined
}

const none = {
  epicId: "",
  title: "",
  status: "none",
  rev: 0,
  tasks: [],
  pendingDecisions: 0,
  mode: "default",
  stage: "none",
  paused: false,
  aborted: false,
  wakeReason: null,
  notes: [],
} as const

/**
 * One read for every dashboard. `status({})` and `status({ epic_id })` still answer with the epic.
 * Another view fills its own part (epics, waves, inbox, tasteRound, prWatch); `all` fills every
 * part it can. A part that has nothing to show is empty or `null`, never an error, unless the
 * caller named an epic or round that does not exist.
 */
export const statusView = Effect.fn("jstack.status")(function* (request: StatusRequest) {
  const view = request.view ?? "epic"
  if (!VIEWS.some((known) => known === view)) {
    return yield* new InvalidInputError({ message: `view must be one of ${VIEWS.join(", ")}` })
  }
  const store = yield* EpicStore
  const views = yield* EpicViews
  const fanout = yield* TasteFanout
  const all = view === "all"

  // The epic part is required for `epic`; every other view lists it only when one exists.
  const epicId =
    request.epicId ??
    (yield* store.latestActiveEpic.pipe(
      Effect.map((id): string | undefined => id),
      Effect.catchTag("NotFoundError", (error) =>
        view === "epic" ? Effect.fail(error) : Effect.succeed<string | undefined>(undefined),
      ),
    ))
  const base = epicId === undefined ? none : yield* store.epicStatus(epicId)

  const epics = all || view === "epics" ? (yield* views.epics).epics : []
  const waves =
    (all || view === "waves") && epicId !== undefined ? (yield* views.waves(epicId)).waves : []
  const inbox = all || view === "inbox" ? yield* views.inbox : []
  const tasteRound =
    (all || view === "taste") && epicId !== undefined
      ? yield* fanout.round(epicId, request.roundId).pipe(
          Effect.map((round): StatusResult["tasteRound"] => round),
          // `all` shows a round when there is one; `taste` asks for it and reports the miss.
          Effect.catchTag("NotFoundError", (error) =>
            all && request.roundId === undefined ? Effect.succeed(null) : Effect.fail(error),
          ),
        )
      : null
  const prWatch =
    (all || view === "pr") && request.repo !== undefined && request.prNumber !== undefined
      ? yield* views.prWatch(request.repo, request.prNumber, request.headSha)
      : null
  return { ...base, epics, waves, inbox, tasteRound, prWatch }
})
