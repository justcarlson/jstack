import type { SqlRow, SqlValue } from "apps"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import {
  HumanGateRequiredError,
  InvalidInputError,
  NotFoundError,
  ScopeConflictError,
  StoreError,
} from "./errors"
import type { Finding } from "./schema"

/**
 * Capability token: `GitHubGateway.merge` demands one, so a caller cannot merge without passing
 * through `EpicStore.clearGate`. The schema is private to this module, so nothing else can mint it.
 */
const GateClearanceSchema = Schema.Struct({
  decisionId: Schema.String,
}).pipe(Schema.brand("GateClearance"))

export type GateClearance = typeof GateClearanceSchema.Type

const mintGateClearance = (input: { readonly decisionId: string }): GateClearance =>
  GateClearanceSchema.make(input)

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
  repo: Schema.NullOr(Schema.String),
  pr_number: Schema.NullOr(Schema.Number),
  head_sha: Schema.NullOr(Schema.String),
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

export interface GateBinding {
  readonly repo: string
  readonly prNumber: number
  readonly headSha: string
}

/**
 * Inside a transaction: void every pending or cleared merge gate of the task that is not bound to
 * this PR head, then reuse the pending or cleared gate for this head or open one. Returns the live gate id.
 */
export const bindMergeGate = (
  tx: SqlExec,
  input: GateBinding & {
    readonly newId: string
    readonly now: string
    readonly epicId: string
    readonly taskId: string
  },
): string => {
  tx.exec(
    "UPDATE decisions SET status = 'invalidated', resolved_at = ? WHERE task_id = ? AND kind = 'merge' AND status IN ('pending', 'cleared') AND (repo IS NOT ? OR pr_number IS NOT ? OR head_sha IS NOT ?)",
    input.now,
    input.taskId,
    input.repo,
    input.prNumber,
    input.headSha,
  )
  const existing = tx
    .exec(
      "SELECT id FROM decisions WHERE task_id = ? AND kind = 'merge' AND status IN ('pending', 'cleared') AND repo = ? AND pr_number = ? AND head_sha = ? LIMIT 1",
      input.taskId,
      input.repo,
      input.prNumber,
      input.headSha,
    )
    .toArray()[0]
  if (existing !== undefined && typeof existing["id"] === "string") return existing["id"]
  tx.exec(
    "INSERT INTO decisions (id, epic_id, task_id, kind, status, note, repo, pr_number, head_sha, created_at, resolved_at) VALUES (?, ?, ?, 'merge', 'pending', ?, ?, ?, ?, ?, NULL)",
    input.newId,
    input.epicId,
    input.taskId,
    `merge ${input.repo}#${input.prNumber}`,
    input.repo,
    input.prNumber,
    input.headSha,
    input.now,
  )
  return input.newId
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
      /** A merge gate binds to one PR head, so it cannot clear a merge of any other head. */
      readonly binding?: GateBinding
    }) => Effect.Effect<string, StoreError>
    readonly resolveGate: (
      decisionId: string,
      outcome: "cleared" | "denied",
      note: string,
    ) => Effect.Effect<
      { decisionId: string; status: string },
      InvalidInputError | NotFoundError | StoreError
    >
    /** A gate clears a merge only when a human cleared it for this task, PR and head. */
    readonly clearGate: (
      decisionId: string,
      taskId: string,
      binding: GateBinding,
    ) => Effect.Effect<GateClearance, HumanGateRequiredError | NotFoundError | StoreError>
    /** Mark the task merged and consume its gate in one transaction, so the gate cannot be reused. */
    readonly recordMerge: (input: {
      readonly taskId: string
      readonly decisionId: string
      readonly mergedAt: string
    }) => Effect.Effect<void, HumanGateRequiredError | StoreError>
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
        "INSERT INTO epics (id, title, goal, status, rev, mode, stage, created_at, updated_at) VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?)",
        epicId,
        input.title,
        input.goal,
        mode,
        // Full-auto may not open a wave before its plan passes council.
        mode === "full_auto" ? "council_pending" : "planning",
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

  const inbox = all(
    decodeDecisions,
    "SELECT id, epic_id, task_id, kind, status, note, repo, pr_number, head_sha FROM decisions WHERE status = 'pending' ORDER BY created_at, id",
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
    readonly binding?: GateBinding
  }) {
    const id = yield* newId
    const now = yield* stamp
    yield* run(
      "INSERT INTO decisions (id, epic_id, task_id, kind, status, note, repo, pr_number, head_sha, created_at, resolved_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, NULL)",
      id,
      input.epicId,
      input.taskId,
      input.kind,
      input.note,
      input.binding?.repo ?? null,
      input.binding?.prNumber ?? null,
      input.binding?.headSha ?? null,
      now,
    )
    return id
  })

  const findDecision = Effect.fn("jstack.findDecision")(function* (decisionId: string) {
    const rows = yield* all(
      decodeDecisions,
      "SELECT id, epic_id, task_id, kind, status, note, repo, pr_number, head_sha FROM decisions WHERE id = ?",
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
    // Only a pending gate can be resolved: a spent, voided or denied one stays that way.
    const resolved = yield* all(
      decodeIds,
      "UPDATE decisions SET status = ?, note = CASE WHEN ? = '' THEN note ELSE ? END, resolved_at = ? WHERE id = ? AND status = 'pending' RETURNING id",
      outcome,
      note,
      note,
      now,
      decisionId,
    )
    if (resolved.length !== 1) {
      return yield* new InvalidInputError({ message: `gate ${decisionId} is not pending` })
    }
    return { decisionId, status: outcome }
  })

  const clearGate = Effect.fn("jstack.clearGate")(function* (
    decisionId: string,
    taskId: string,
    binding: GateBinding,
  ) {
    const decision = yield* findDecision(decisionId)
    const bound =
      decision.repo === binding.repo &&
      decision.pr_number === binding.prNumber &&
      decision.head_sha === binding.headSha
    if (
      decision.status !== "cleared" ||
      decision.kind !== "merge" ||
      decision.task_id !== taskId ||
      !bound
    ) {
      return yield* new HumanGateRequiredError({
        decisionId,
        message: `gate ${decisionId} is ${decision.status}; a human must clear it for ${binding.repo}#${binding.prNumber} at ${binding.headSha}`,
      })
    }
    return mintGateClearance({ decisionId })
  })

  const recordMerge = Effect.fn("jstack.recordMerge")(function* (input: {
    readonly taskId: string
    readonly decisionId: string
    readonly mergedAt: string
  }) {
    const consumed = yield* transact((tx) => {
      const spent = tx.exec(
        "UPDATE decisions SET status = 'consumed', resolved_at = ? WHERE id = ? AND status = 'cleared' RETURNING id",
        input.mergedAt,
        input.decisionId,
      )
      if (spent.toArray().length !== 1) return false
      tx.exec(
        "UPDATE tasks SET status = 'merged', updated_at = ? WHERE id = ?",
        input.mergedAt,
        input.taskId,
      )
      // A merged task holds no lease: its file scope frees for the next claim.
      tx.exec(
        "UPDATE task_leases SET status = 'completed', released_at = ? WHERE task_id = ? AND status = 'active'",
        input.mergedAt,
        input.taskId,
      )
      return true
    })
    if (!consumed) {
      return yield* new HumanGateRequiredError({
        decisionId: input.decisionId,
        message: `gate ${input.decisionId} was already used`,
      })
    }
  })

  const appendLedger = Effect.fn("jstack.appendLedger")(function* (
    taskId: string,
    reviewer: string,
    round: number,
    findings: ReadonlyArray<typeof Finding.Type>,
  ) {
    const now = yield* stamp
    const ids: string[] = []
    for (const _finding of findings) ids.push(yield* newId)
    // One transaction: a failed row leaves no half-written ledger.
    yield* transact((tx) => {
      for (const [i, finding] of findings.entries()) {
        const minor = finding.severity === "minor" || finding.severity === "nit"
        tx.exec(
          "INSERT INTO review_ledger (id, task_id, finding_id, finding_text, reviewer, round, severity, category, decision, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          ids[i] ?? "",
          taskId,
          finding.id,
          finding.text,
          reviewer,
          round,
          finding.severity,
          finding.category ?? "uncategorized",
          minor ? "declined" : "deferred",
          minor ? "minor or nit" : "awaiting author triage",
          now,
        )
      }
    })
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
    transact,
    createEpic,
    epicStatus,
    latestActiveEpic,
    steer,
    inbox,
    taskEpic,
    openGate,
    resolveGate,
    clearGate,
    recordMerge,
    report,
    appendLedger,
  })
}

export { decodeProofs, decodeCounts, decodeIds, decodeDecisions }
