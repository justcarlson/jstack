import type { SqlRow, SqlValue } from "apps"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { InvalidInputError, NotFoundError, ScopeConflictError, StoreError } from "./errors"

/** One statement runner. A transaction hands out this slice of `ctx.sql`. */
export interface SqlExec {
  exec(
    query: string,
    ...bindings: SqlValue[]
  ): { toArray(): ReadonlyArray<SqlRow> }
}

/** The slice of `ctx.sql` the store needs. `Sql` satisfies it; a read-only `SqlReader` has no `transaction`. */
export interface SqlLike extends SqlExec {
  transaction?<T>(work: (tx: SqlExec) => T): T
}

/** Where minted installation tokens wait. The shell adapts Executor's `ctx.cache` to this. */
export interface TokenCache {
  readonly read: (key: { readonly kind: string; readonly slot: string }) => Promise<string | undefined>
  readonly write: (
    key: { readonly kind: string; readonly slot: string },
    value: string,
    ttlMs: number,
  ) => Promise<void>
}

/**
 * GitHub credentials. `privateKey` is the App's raw PEM. Without `appId` it is used as a plain
 * bearer token (a PAT or a ready installation token), which keeps a standalone install simple.
 */
export interface GithubAuth {
  readonly privateKey: string
  readonly appId?: string
  readonly installationId?: string
  readonly cache?: TokenCache
}

/** What the shell hands the Effect layers. A plain object: no Effect type here. */
export interface ExecutorCtx {
  readonly sql: SqlLike
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  readonly signal: AbortSignal
  readonly github: GithubAuth
}

const EpicRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  rev: Schema.Number,
})
const TaskRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  pr_url: Schema.NullOr(Schema.String),
  file_scope: Schema.String,
})
export const ProofRow = Schema.Struct({
  id: Schema.String,
  task_id: Schema.NullOr(Schema.String),
  head_sha: Schema.String,
  verified: Schema.Number,
})
const CountRow = Schema.Struct({ n: Schema.Number })
const IdRow = Schema.Struct({ id: Schema.String })

const LifecycleRow = Schema.Struct({
  mode: Schema.String,
  stage: Schema.String,
  paused: Schema.Number,
  aborted: Schema.Number,
  wake_reason: Schema.NullOr(Schema.String),
})
const NoteRow = Schema.Struct({ id: Schema.String, note: Schema.String, created_at: Schema.String })
const decodeNotes = Schema.decodeUnknownEffect(Schema.Array(NoteRow))
const decodeLifecycle = Schema.decodeUnknownEffect(Schema.Array(LifecycleRow))
const decodeEpics = Schema.decodeUnknownEffect(Schema.Array(EpicRow))
const decodeTasks = Schema.decodeUnknownEffect(Schema.Array(TaskRow))
const decodeProofs = Schema.decodeUnknownEffect(Schema.Array(ProofRow))
const decodeCounts = Schema.decodeUnknownEffect(Schema.Array(CountRow))
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(IdRow))

const normalizeScope = (path: string): string => path.replace(/\/\*{1,2}$/, "").replace(/\/$/, "")

/** Two scopes conflict when one path is the other or sits under it. */
export const scopesOverlap = (a: string, b: string): boolean => {
  const left = normalizeScope(a)
  const right = normalizeScope(b)
  return left === right || right.startsWith(`${left}/`) || left.startsWith(`${right}/`)
}

/** T3 thread ids an epic may carry; the lifecycle uses them to notify the right threads. */
export interface EpicThreads {
  readonly orchestratorThreadId?: string
  readonly mainThreadId?: string
  readonly environmentId?: string
}

export interface NewTask {
  readonly title: string
  readonly fileScope: ReadonlyArray<string>
  /** `ui` tasks trigger a taste showcase before their wave opens. */
  readonly surface?: "ui" | "backend"
}

/** The paths where two tasks of one wave overlap. Empty means the scopes are disjoint. */
export const findScopeClash = (
  tasks: ReadonlyArray<NewTask>,
): { readonly paths: ReadonlyArray<string>; readonly left: string; readonly right: string } | undefined => {
  for (const [i, left] of tasks.entries()) {
    for (const right of tasks.slice(i + 1)) {
      const paths = left.fileScope.flatMap((a) => right.fileScope.filter((b) => scopesOverlap(a, b)))
      if (paths.length > 0) return { paths, left: left.title, right: right.title }
    }
  }
  return undefined
}

export class EpicStore extends Context.Service<
  EpicStore,
  {
    readonly all: <A>(
      decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>,
      query: string,
      ...bindings: SqlValue[]
    ) => Effect.Effect<A, StoreError>
    readonly run: (query: string, ...bindings: SqlValue[]) => Effect.Effect<void, StoreError>
    readonly stamp: Effect.Effect<string>
    readonly newId: Effect.Effect<string>
    /** Run synchronous statements as one atomic unit. A throw rolls every statement back. */
    readonly transact: <T>(work: (tx: SqlExec) => T) => Effect.Effect<T, StoreError>
    readonly createEpic: (input: {
      readonly title: string
      readonly goal: string
      readonly mode?: "default" | "full_auto"
      readonly tasks: ReadonlyArray<NewTask>
      readonly threads?: EpicThreads
    }) => Effect.Effect<
      { epicId: string; waveId: string; taskIds: ReadonlyArray<string> },
      ScopeConflictError | StoreError
    >
    /** Record the T3 thread ids of an epic. A field left out keeps its value. */
    readonly setEpicThreads: (epicId: string, threads: EpicThreads) => Effect.Effect<void, StoreError>
    readonly epicStatus: (epicId: string) => Effect.Effect<
      {
        epicId: string
        title: string
        status: string
        rev: number
        tasks: ReadonlyArray<{ id: string; title: string; status: string; prUrl: string | null }>
        pendingDecisions: number
        mode: string
        stage: string
        paused: boolean
        aborted: boolean
        wakeReason: string | null
        notes: ReadonlyArray<{ id: string; note: string; createdAt: string }>
      },
      NotFoundError | StoreError
    >
    /** The newest epic that is neither done nor aborted. */
    readonly latestActiveEpic: Effect.Effect<string, NotFoundError | StoreError>
    readonly steer: (
      epicId: string,
      expectedRev: number,
      note: string,
    ) => Effect.Effect<{ epicId: string; rev: number }, NotFoundError | InvalidInputError | StoreError>
    readonly taskEpic: (taskId: string) => Effect.Effect<string, NotFoundError | StoreError>
  }
>()("jstack/EpicStore") {
  static layer = (sql: SqlLike): Layer.Layer<EpicStore> => Layer.succeed(EpicStore, makeStore(sql))
}

const makeStore = (sql: SqlLike): EpicStore["Service"] => {
  const exec = (query: string, bindings: SqlValue[]) =>
    Effect.try({
      try: () => sql.exec(query, ...bindings).toArray(),
      catch: () => new StoreError({ message: `sql failed: ${query.slice(0, 48)}` }),
    })
  const all = <A>(
    decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>,
    query: string,
    ...bindings: SqlValue[]
  ) =>
    exec(query, bindings).pipe(
      Effect.flatMap((rows) =>
        decode(rows).pipe(
          Effect.mapError(() => new StoreError({ message: `row decode failed: ${query.slice(0, 48)}` })),
        ),
      ),
    )
  const run = (query: string, ...bindings: SqlValue[]) =>
    exec(query, bindings).pipe(Effect.asVoid)
  const transact = <T>(work: (tx: SqlExec) => T): Effect.Effect<T, StoreError> =>
    sql.transaction === undefined
      ? Effect.fail(new StoreError({ message: "sql is read-only here: no transaction" }))
      : Effect.try({
          try: () => sql.transaction?.(work) as T,
          catch: () => new StoreError({ message: "sql transaction failed" }),
        })
  const stamp = DateTime.now.pipe(Effect.map(DateTime.formatIso))
  const newId = Effect.sync(() => crypto.randomUUID())

  const createEpic = Effect.fn("jstack.createEpic")(function* (input: {
    readonly title: string
    readonly goal: string
    readonly mode?: "default" | "full_auto"
    readonly tasks: ReadonlyArray<NewTask>
    readonly threads?: EpicThreads
  }) {
    const clash = findScopeClash(input.tasks)
    if (clash !== undefined) {
      return yield* new ScopeConflictError({
        paths: clash.paths,
        message: `tasks "${clash.left}" and "${clash.right}" overlap in one wave`,
      })
    }
    const mode = input.mode ?? "default"
    const now = yield* stamp
    const epicId = yield* newId
    const waveId = yield* newId
    const taskIds: string[] = []
    for (const _task of input.tasks) taskIds.push(yield* newId)
    yield* transact((tx) => {
      tx.exec(
        "INSERT INTO epics (id, title, goal, status, rev, mode, stage, orchestrator_thread_id, main_thread_id, environment_id, created_at, updated_at) VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?)",
        epicId,
        input.title,
        input.goal,
        mode,
        // Full-auto may not open a wave before its plan passes council.
        mode === "full_auto" ? "council_pending" : "planning",
        input.threads?.orchestratorThreadId ?? null,
        input.threads?.mainThreadId ?? null,
        input.threads?.environmentId ?? null,
        now,
        now,
      )
      tx.exec(
        "INSERT INTO waves (id, epic_id, ordinal, status, created_at) VALUES (?, ?, 1, 'active', ?)",
        waveId,
        epicId,
        now,
      )
      for (const [i, task] of input.tasks.entries()) {
        tx.exec(
          "INSERT INTO tasks (id, epic_id, wave_id, title, status, file_scope, surface, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?)",
          taskIds[i] ?? "",
          epicId,
          waveId,
          task.title,
          JSON.stringify(task.fileScope),
          task.surface ?? "backend",
          now,
          now,
        )
      }
    })
    return { epicId, waveId, taskIds }
  })

  const setEpicThreads = (epicId: string, threads: EpicThreads) =>
    run(
      "UPDATE epics SET orchestrator_thread_id = COALESCE(?, orchestrator_thread_id), main_thread_id = COALESCE(?, main_thread_id), environment_id = COALESCE(?, environment_id) WHERE id = ?",
      threads.orchestratorThreadId ?? null,
      threads.mainThreadId ?? null,
      threads.environmentId ?? null,
      epicId,
    )

  const epicStatus = Effect.fn("jstack.epicStatus")(function* (epicId: string) {
    const epics = yield* all(decodeEpics, "SELECT id, title, status, rev FROM epics WHERE id = ?", epicId)
    const epic = epics[0]
    if (epic === undefined) {
      return yield* new NotFoundError({ entity: "epic", id: epicId, message: `no epic ${epicId}` })
    }
    const tasks = yield* all(
      decodeTasks,
      "SELECT id, title, status, pr_url, file_scope FROM tasks WHERE epic_id = ? ORDER BY created_at, id",
      epicId,
    )
    const pending = yield* all(
      decodeCounts,
      "SELECT COUNT(*) AS n FROM decisions WHERE epic_id = ? AND status = 'pending'",
      epicId,
    )
    const lifecycle = (yield* all(
      decodeLifecycle,
      "SELECT mode, stage, paused, aborted, wake_reason FROM epics WHERE id = ?",
      epicId,
    ))[0]
    const notes = yield* all(
      decodeNotes,
      "SELECT id, note, created_at FROM decisions WHERE epic_id = ? AND kind = 'steer' ORDER BY created_at DESC, rowid DESC LIMIT 20",
      epicId,
    )
    return {
      epicId: epic.id,
      title: epic.title,
      status: epic.status,
      rev: epic.rev,
      tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, prUrl: t.pr_url })),
      pendingDecisions: pending[0]?.n ?? 0,
      mode: lifecycle?.mode ?? "default",
      stage: lifecycle?.stage ?? "planning",
      paused: lifecycle?.paused === 1,
      aborted: lifecycle?.aborted === 1,
      wakeReason: lifecycle?.wake_reason ?? null,
      notes: notes.map((n) => ({ id: n.id, note: n.note, createdAt: n.created_at })),
    }
  })

  const latestActiveEpic = Effect.gen(function* () {
    const rows = yield* all(
      decodeIds,
      "SELECT id FROM epics WHERE status = 'active' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    const row = rows[0]
    if (row === undefined) return yield* new NotFoundError({ entity: "epic", id: "latest", message: "no active epic" })
    return row.id
  })

  const steer = Effect.fn("jstack.steer")(function* (epicId: string, expectedRev: number, note: string) {
    const epics = yield* all(decodeEpics, "SELECT id, title, status, rev FROM epics WHERE id = ?", epicId)
    const epic = epics[0]
    if (epic === undefined) {
      return yield* new NotFoundError({ entity: "epic", id: epicId, message: `no epic ${epicId}` })
    }
    if (epic.rev !== expectedRev) {
      return yield* new InvalidInputError({
        message: `stale rev: epic is at ${epic.rev}, you sent ${expectedRev}`,
      })
    }
    const now = yield* stamp
    const decisionId = yield* newId
    const applied = yield* transact((tx) => {
      // The guarded update is the compare-and-swap: a concurrent steer already moved `rev`.
      // `RETURNING` counts matched rows; `rowsWritten` also counts index writes.
      const bumped = tx.exec(
        "UPDATE epics SET rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ? RETURNING rev",
        now,
        epicId,
        expectedRev,
      )
      if (bumped.toArray().length !== 1) return false
      tx.exec(
        "INSERT INTO decisions (id, epic_id, task_id, kind, status, note, created_at, resolved_at) VALUES (?, ?, NULL, 'steer', 'cleared', ?, ?, ?)",
        decisionId,
        epicId,
        note,
        now,
        now,
      )
      return true
    })
    if (!applied) {
      return yield* new InvalidInputError({
        message: `stale rev: epic moved past ${expectedRev}`,
      })
    }
    return { epicId, rev: expectedRev + 1 }
  })

  const taskEpic = Effect.fn("jstack.taskEpic")(function* (taskId: string) {
    const rows = yield* all(decodeIds, "SELECT epic_id AS id FROM tasks WHERE id = ?", taskId)
    const row = rows[0]
    if (row === undefined) {
      return yield* new NotFoundError({ entity: "task", id: taskId, message: `no task ${taskId}` })
    }
    return row.id
  })

  return EpicStore.of({
    all,
    run,
    stamp,
    newId,
    transact,
    createEpic,
    epicStatus,
    latestActiveEpic,
    steer,
    taskEpic,
    setEpicThreads,
  })
}

export { decodeProofs, decodeCounts, decodeIds }
