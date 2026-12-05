import type { SqlRow, SqlValue } from "apps"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import {
  type GateClearance,
  HumanGateRequiredError,
  InvalidInputError,
  mintGateClearance,
  NotFoundError,
  ScopeConflictError,
  StoreError,
} from "./errors"
import type { Finding } from "./schema"

/** The slice of `ctx.sql` the store needs. Both `SqlReader` and `Sql` satisfy it. */
export interface SqlLike {
  exec(query: string, ...bindings: SqlValue[]): { toArray(): ReadonlyArray<SqlRow> }
}

/** What the shell hands the Effect layers. A plain object: no Effect type here. */
export interface ExecutorCtx {
  readonly sql: SqlLike
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  readonly signal: AbortSignal
  readonly accounts: { readonly github: { readonly token: string } }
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
  task_id: Schema.String,
  head_sha: Schema.String,
  verified: Schema.Number,
})
const DecisionRow = Schema.Struct({
  id: Schema.String,
  epic_id: Schema.String,
  task_id: Schema.NullOr(Schema.String),
  kind: Schema.String,
  status: Schema.String,
  note: Schema.String,
})
const CountRow = Schema.Struct({ n: Schema.Number })
const IdRow = Schema.Struct({ id: Schema.String })

const decodeEpics = Schema.decodeUnknownEffect(Schema.Array(EpicRow))
const decodeTasks = Schema.decodeUnknownEffect(Schema.Array(TaskRow))
const decodeProofs = Schema.decodeUnknownEffect(Schema.Array(ProofRow))
const decodeDecisions = Schema.decodeUnknownEffect(Schema.Array(DecisionRow))
const decodeCounts = Schema.decodeUnknownEffect(Schema.Array(CountRow))
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(IdRow))

const normalizeScope = (path: string): string => path.replace(/\/\*{1,2}$/, "").replace(/\/$/, "")

/** Two scopes conflict when one path is the other or sits under it. */
export const scopesOverlap = (a: string, b: string): boolean => {
  const left = normalizeScope(a)
  const right = normalizeScope(b)
  return left === right || right.startsWith(`${left}/`) || left.startsWith(`${right}/`)
}

export interface NewTask {
  readonly title: string
  readonly fileScope: ReadonlyArray<string>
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
    readonly createEpic: (input: {
      readonly title: string
      readonly goal: string
      readonly tasks: ReadonlyArray<NewTask>
    }) => Effect.Effect<
      { epicId: string; waveId: string; taskIds: ReadonlyArray<string> },
      ScopeConflictError | StoreError
    >
    readonly epicStatus: (epicId: string) => Effect.Effect<
      {
        epicId: string
        title: string
        status: string
        rev: number
        tasks: ReadonlyArray<{ id: string; title: string; status: string; prUrl: string | null }>
        pendingDecisions: number
      },
      NotFoundError | StoreError
    >
    readonly steer: (
      epicId: string,
      expectedRev: number,
      note: string,
    ) => Effect.Effect<{ epicId: string; rev: number }, NotFoundError | InvalidInputError | StoreError>
    readonly inbox: Effect.Effect<
      ReadonlyArray<{
        id: string
        kind: string
        epicId: string
        taskId: string | null
        note: string
      }>,
      StoreError
    >
    readonly taskEpic: (taskId: string) => Effect.Effect<string, NotFoundError | StoreError>
    readonly openGate: (input: {
      readonly epicId: string
      readonly taskId: string
      readonly kind: string
      readonly note: string
    }) => Effect.Effect<string, StoreError>
    readonly resolveGate: (
      decisionId: string,
      outcome: "cleared" | "denied",
      note: string,
    ) => Effect.Effect<{ decisionId: string; status: string }, NotFoundError | StoreError>
    /** A gate clears a merge only when a human cleared it for this very task. */
    readonly clearGate: (
      decisionId: string,
      taskId: string,
    ) => Effect.Effect<GateClearance, HumanGateRequiredError | NotFoundError | StoreError>
    readonly report: Effect.Effect<
      {
        epics: number
        tasksDone: number
        tasksTotal: number
        findings: number
        accepted: number
        declined: number
        deferred: number
        verifiedProofs: number
      },
      StoreError
    >
    readonly appendLedger: (
      taskId: string,
      reviewer: string,
      round: number,
      findings: ReadonlyArray<typeof Finding.Type>,
    ) => Effect.Effect<number, StoreError>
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
  const stamp = DateTime.now.pipe(Effect.map(DateTime.formatIso))
  const newId = Effect.sync(() => crypto.randomUUID())

  const createEpic = Effect.fn("jstack.createEpic")(function* (input: {
    readonly title: string
    readonly goal: string
    readonly tasks: ReadonlyArray<NewTask>
  }) {
    for (const [i, left] of input.tasks.entries()) {
      for (const right of input.tasks.slice(i + 1)) {
        const clash = left.fileScope.flatMap((a) =>
          right.fileScope.filter((b) => scopesOverlap(a, b)),
        )
        if (clash.length > 0) {
          return yield* new ScopeConflictError({
            paths: clash,
            message: `tasks "${left.title}" and "${right.title}" overlap in one wave`,
          })
        }
      }
    }
    const now = yield* stamp
    const epicId = yield* newId
    const waveId = yield* newId
    yield* run(
      "INSERT INTO epics (id, title, goal, status, rev, created_at, updated_at) VALUES (?, ?, ?, 'active', 1, ?, ?)",
      epicId,
      input.title,
      input.goal,
      now,
      now,
    )
    yield* run(
      "INSERT INTO waves (id, epic_id, ordinal, status, created_at) VALUES (?, ?, 1, 'active', ?)",
      waveId,
      epicId,
      now,
    )
    const taskIds: string[] = []
    for (const task of input.tasks) {
      const taskId = yield* newId
      taskIds.push(taskId)
      yield* run(
        "INSERT INTO tasks (id, epic_id, wave_id, title, status, file_scope, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?, ?)",
        taskId,
        epicId,
        waveId,
        task.title,
        JSON.stringify(task.fileScope),
        now,
        now,
      )
    }
    return { epicId, waveId, taskIds }
  })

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
    return {
      epicId: epic.id,
      title: epic.title,
      status: epic.status,
      rev: epic.rev,
      tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, prUrl: t.pr_url })),
      pendingDecisions: pending[0]?.n ?? 0,
    }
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
    yield* run(
      "UPDATE epics SET rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?",
      now,
      epicId,
      expectedRev,
    )
    yield* run(
      "INSERT INTO decisions (id, epic_id, task_id, kind, status, note, created_at, resolved_at) VALUES (?, ?, NULL, 'steer', 'cleared', ?, ?, ?)",
      decisionId,
      epicId,
      note,
      now,
      now,
    )
    return { epicId, rev: expectedRev + 1 }
  })

  const inbox = all(
    decodeDecisions,
    "SELECT id, epic_id, task_id, kind, status, note FROM decisions WHERE status = 'pending' ORDER BY created_at, id",
  ).pipe(
    Effect.map((rows) =>
      rows.map((r) => ({ id: r.id, kind: r.kind, epicId: r.epic_id, taskId: r.task_id, note: r.note })),
    ),
  )

  const taskEpic = Effect.fn("jstack.taskEpic")(function* (taskId: string) {
    const rows = yield* all(decodeIds, "SELECT epic_id AS id FROM tasks WHERE id = ?", taskId)
    const row = rows[0]
    if (row === undefined) {
      return yield* new NotFoundError({ entity: "task", id: taskId, message: `no task ${taskId}` })
    }
    return row.id
  })

  const openGate = Effect.fn("jstack.openGate")(function* (input: {
    readonly epicId: string
    readonly taskId: string
    readonly kind: string
    readonly note: string
  }) {
    const id = yield* newId
    const now = yield* stamp
    yield* run(
      "INSERT INTO decisions (id, epic_id, task_id, kind, status, note, created_at, resolved_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL)",
      id,
      input.epicId,
      input.taskId,
      input.kind,
      input.note,
      now,
    )
    return id
  })

  const findDecision = Effect.fn("jstack.findDecision")(function* (decisionId: string) {
    const rows = yield* all(
      decodeDecisions,
      "SELECT id, epic_id, task_id, kind, status, note FROM decisions WHERE id = ?",
      decisionId,
    )
    const row = rows[0]
    if (row === undefined) {
      return yield* new NotFoundError({
        entity: "decision",
        id: decisionId,
        message: `no decision ${decisionId}`,
      })
    }
    return row
  })

  const resolveGate = Effect.fn("jstack.resolveGate")(function* (
    decisionId: string,
    outcome: "cleared" | "denied",
    note: string,
  ) {
    yield* findDecision(decisionId)
    const now = yield* stamp
    yield* run(
      "UPDATE decisions SET status = ?, note = CASE WHEN ? = '' THEN note ELSE ? END, resolved_at = ? WHERE id = ?",
      outcome,
      note,
      note,
      now,
      decisionId,
    )
    return { decisionId, status: outcome }
  })

  const clearGate = Effect.fn("jstack.clearGate")(function* (decisionId: string, taskId: string) {
    const decision = yield* findDecision(decisionId)
    if (decision.status !== "cleared" || decision.kind !== "merge" || decision.task_id !== taskId) {
      return yield* new HumanGateRequiredError({
        decisionId,
        message: `gate ${decisionId} is ${decision.status}; a human must clear it`,
      })
    }
    return mintGateClearance({ decisionId })
  })

  const appendLedger = Effect.fn("jstack.appendLedger")(function* (
    taskId: string,
    reviewer: string,
    round: number,
    findings: ReadonlyArray<typeof Finding.Type>,
  ) {
    const now = yield* stamp
    for (const finding of findings) {
      const minor = finding.severity === "minor" || finding.severity === "nit"
      const id = yield* newId
      yield* run(
        "INSERT INTO review_ledger (id, task_id, finding_id, reviewer, round, severity, decision, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        taskId,
        finding.id,
        reviewer,
        round,
        finding.severity,
        minor ? "declined" : "deferred",
        minor ? "minor or nit" : "awaiting author triage",
        now,
      )
    }
    return findings.length
  })

  const report = Effect.gen(function* () {
    const count = (query: string) =>
      all(decodeCounts, query).pipe(Effect.map((rows) => rows[0]?.n ?? 0))
    return {
      epics: yield* count("SELECT COUNT(*) AS n FROM epics"),
      tasksDone: yield* count("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('done', 'merged')"),
      tasksTotal: yield* count("SELECT COUNT(*) AS n FROM tasks"),
      findings: yield* count("SELECT COUNT(*) AS n FROM review_ledger"),
      accepted: yield* count("SELECT COUNT(*) AS n FROM review_ledger WHERE decision = 'accepted'"),
      declined: yield* count("SELECT COUNT(*) AS n FROM review_ledger WHERE decision = 'declined'"),
      deferred: yield* count("SELECT COUNT(*) AS n FROM review_ledger WHERE decision = 'deferred'"),
      verifiedProofs: yield* count("SELECT COUNT(*) AS n FROM proof_packets WHERE verified = 1"),
    }
  })

  return EpicStore.of({
    all,
    run,
    stamp,
    newId,
    createEpic,
    epicStatus,
    steer,
    inbox,
    taskEpic,
    openGate,
    resolveGate,
    clearGate,
    report,
    appendLedger,
  })
}

export { decodeProofs, decodeCounts, decodeIds, decodeDecisions }
