import type { SqlRow, SqlValue } from "apps"
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect"
import {
  HumanGateRequiredError,
  InvalidInputError,
  NotFoundError,
  ScopeConflictError,
  StoreError,
} from "./errors"

/**
 * Capability token: `GitHubGateway.squashMerge` demands one (or a `PolicyClearance`), so a caller
 * cannot merge without passing through `EpicStore.clearGate`. The schema is private to this module,
 * so nothing else can mint it.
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
const DecisionRow = Schema.Struct({
  id: Schema.String,
  epic_id: Schema.NullOr(Schema.String),
  task_id: Schema.NullOr(Schema.String),
  kind: Schema.String,
  status: Schema.String,
  note: Schema.String,
  repo: Schema.NullOr(Schema.String),
  pr_number: Schema.NullOr(Schema.Number),
  head_sha: Schema.NullOr(Schema.String),
  base_ref: Schema.NullOr(Schema.String),
  risk_tier: Schema.Number,
  protected_paths_json: Schema.String,
  cleared_by: Schema.NullOr(Schema.String),
  auto_merge_pending: Schema.Number,
})
const DECISION_COLUMNS =
  "id, epic_id, task_id, kind, status, note, repo, pr_number, head_sha, base_ref, risk_tier, protected_paths_json, cleared_by, auto_merge_pending"
const decodePaths = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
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
  /** When set, a gate is also bound to this base branch: a retarget voids it. */
  readonly baseRef?: string | undefined
}

/**
 * Inside a transaction: void every pending or cleared merge gate of this PR that is not bound to
 * this head (a new head voids every earlier clearance), then reuse the pending or cleared gate for
 * this head or open one. `tier` and `paths` refresh on reuse of a pending gate. Returns the live gate id.
 */
export const bindMergeGate = (
  tx: SqlExec,
  input: GateBinding & {
    readonly newId: string
    readonly now: string
    readonly epicId?: string | null
    readonly taskId?: string | null
    readonly tier?: number
    readonly paths?: ReadonlyArray<string>
  },
): string => {
  tx.exec(
    "UPDATE decisions SET status = 'invalidated', auto_merge_pending = 0, resolved_at = ? WHERE repo = ? AND pr_number = ? AND kind = 'merge' AND status IN ('pending', 'cleared') AND (head_sha IS NOT ? OR (? IS NOT NULL AND base_ref IS NOT ?))",
    input.now,
    input.repo,
    input.prNumber,
    input.headSha,
    input.baseRef ?? null,
    input.baseRef ?? null,
  )
  const existing = tx
    .exec(
      "SELECT id FROM decisions WHERE kind = 'merge' AND status IN ('pending', 'cleared') AND repo = ? AND pr_number = ? AND head_sha = ? AND (? IS NULL OR base_ref IS ?) LIMIT 1",
      input.repo,
      input.prNumber,
      input.headSha,
      input.baseRef ?? null,
      input.baseRef ?? null,
    )
    .toArray()[0]
  const paths = JSON.stringify(input.paths ?? [])
  if (existing !== undefined && typeof existing["id"] === "string") {
    tx.exec(
      "UPDATE decisions SET risk_tier = MAX(risk_tier, ?), protected_paths_json = ? WHERE id = ? AND status = 'pending'",
      input.tier ?? 0,
      paths,
      existing["id"],
    )
    return existing["id"]
  }
  tx.exec(
    "INSERT INTO decisions (id, epic_id, task_id, kind, status, note, repo, pr_number, head_sha, base_ref, risk_tier, protected_paths_json, created_at, resolved_at) VALUES (?, ?, ?, 'merge', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
    input.newId,
    input.epicId ?? null,
    input.taskId ?? null,
    `merge ${input.repo}#${input.prNumber}`,
    input.repo,
    input.prNumber,
    input.headSha,
    input.baseRef ?? null,
    input.tier ?? 0,
    paths,
    input.now,
  )
  return input.newId
}

/** A merge gate as the policy and the UI read it. */
export interface MergeDecision {
  readonly id: string
  readonly status: string
  readonly riskTier: number
  readonly protectedPaths: ReadonlyArray<string>
  readonly clearedBy: string | null
  readonly autoMergePending: boolean
  readonly taskId: string | null
  readonly epicId: string | null
  readonly repo: string | null
  readonly prNumber: number | null
  readonly headSha: string | null
  readonly baseRef: string | null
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
    /** The merge gate bound to exactly this PR head, newest first, or none. */
    readonly mergeDecision: (binding: GateBinding) => Effect.Effect<MergeDecision | undefined, StoreError>
    readonly decision: (decisionId: string) => Effect.Effect<MergeDecision & { readonly kind: string }, NotFoundError | StoreError>
    /** Open or reuse the pending merge gate for this PR head. Needs no task or epic. */
    readonly openTierGate: (input: {
      readonly binding: GateBinding
      readonly tier: number
      readonly paths: ReadonlyArray<string>
      readonly epicId?: string | null
      readonly taskId?: string | null
    }) => Effect.Effect<string, StoreError>
    /** Ask the webhook to finish the merge when required CI turns green. */
    readonly setAutoMerge: (decisionId: string, on: boolean) => Effect.Effect<void, StoreError>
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
        epicId: string | null
        taskId: string | null
        note: string
        repo: string | null
        prNumber: number | null
        headSha: string | null
        riskTier: number
        protectedPaths: ReadonlyArray<string>
      }>,
      StoreError
    >
    readonly taskEpic: (taskId: string) => Effect.Effect<string, NotFoundError | StoreError>
    readonly openGate: (input: {
      readonly epicId: string | null
      readonly taskId: string | null
      readonly kind: string
      readonly note: string
      /** A merge gate binds to one PR head, so it cannot clear a merge of any other head. */
      readonly binding?: GateBinding
    }) => Effect.Effect<string, StoreError>
    /** Only a pending gate resolves. `clearedBy` names the human behind a `cleared` outcome. */
    readonly resolveGate: (
      decisionId: string,
      outcome: "cleared" | "denied",
      note: string,
      clearedBy?: string,
    ) => Effect.Effect<
      { decisionId: string; status: string },
      InvalidInputError | NotFoundError | StoreError
    >
    /** A gate clears a merge only when a human cleared it for this PR and exact head. */
    readonly clearGate: (
      decisionId: string,
      binding: GateBinding,
    ) => Effect.Effect<GateClearance, HumanGateRequiredError | NotFoundError | StoreError>
    /** Consume the gate in one transaction (so it cannot be reused) and mark its task merged, if any. */
    readonly recordMerge: (input: {
      readonly taskId: string | null
      readonly decisionId: string
      readonly mergedAt: string
    }) => Effect.Effect<void, HumanGateRequiredError | StoreError>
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

  const toDecision = (r: typeof DecisionRow.Type) => ({
    id: r.id,
    kind: r.kind,
    status: r.status,
    riskTier: r.risk_tier,
    protectedPaths: Option.getOrElse(decodePaths(r.protected_paths_json), () => [] as ReadonlyArray<string>),
    clearedBy: r.cleared_by,
    autoMergePending: r.auto_merge_pending === 1,
    taskId: r.task_id,
    epicId: r.epic_id,
    repo: r.repo,
    prNumber: r.pr_number,
    headSha: r.head_sha,
    baseRef: r.base_ref,
  })

  const mergeDecision = Effect.fn("jstack.mergeDecision")(function* (binding: GateBinding) {
    const rows = yield* all(
      decodeDecisions,
      `SELECT ${DECISION_COLUMNS} FROM decisions WHERE kind = 'merge' AND repo = ? AND pr_number = ? AND head_sha = ? AND (? IS NULL OR base_ref IS ?) AND status IN ('pending', 'cleared') ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      binding.repo,
      binding.prNumber,
      binding.headSha,
      binding.baseRef ?? null,
      binding.baseRef ?? null,
    )
    const row = rows[0]
    return row === undefined ? undefined : toDecision(row)
  })

  const openTierGate = Effect.fn("jstack.openTierGate")(function* (input: {
    readonly binding: GateBinding
    readonly tier: number
    readonly paths: ReadonlyArray<string>
    readonly epicId?: string | null
    readonly taskId?: string | null
  }) {
    const now = yield* stamp
    const fresh = yield* newId
    return yield* transact((tx) =>
      bindMergeGate(tx, {
        ...input.binding,
        newId: fresh,
        now,
        epicId: input.epicId ?? null,
        taskId: input.taskId ?? null,
        tier: input.tier,
        paths: input.paths,
      }),
    )
  })

  const setAutoMerge = (decisionId: string, on: boolean) =>
    run("UPDATE decisions SET auto_merge_pending = ? WHERE id = ?", on ? 1 : 0, decisionId)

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
    `SELECT ${DECISION_COLUMNS} FROM decisions WHERE status = 'pending' ORDER BY created_at, id`,
  ).pipe(
    Effect.map((rows) =>
      rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        epicId: r.epic_id,
        taskId: r.task_id,
        note: r.note,
        repo: r.repo,
        prNumber: r.pr_number,
        headSha: r.head_sha,
        riskTier: r.risk_tier,
        protectedPaths: toDecision(r).protectedPaths,
      })),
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
    readonly epicId: string | null
    readonly taskId: string | null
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
      `SELECT ${DECISION_COLUMNS} FROM decisions WHERE id = ?`,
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

  const decision = Effect.fn("jstack.decision")(function* (decisionId: string) {
    return toDecision(yield* findDecision(decisionId))
  })

  const resolveGate = Effect.fn("jstack.resolveGate")(function* (
    decisionId: string,
    outcome: "cleared" | "denied",
    note: string,
    clearedBy?: string,
  ) {
    yield* findDecision(decisionId)
    const now = yield* stamp
    // Only a pending gate can be resolved: a spent, voided or denied one stays that way.
    const resolved = yield* all(
      decodeIds,
      "UPDATE decisions SET status = ?, note = CASE WHEN ? = '' THEN note ELSE ? END, cleared_by = ?, cleared_at = ?, resolved_at = ? WHERE id = ? AND status = 'pending' RETURNING id",
      outcome,
      note,
      note,
      outcome === "cleared" ? (clearedBy ?? "human") : null,
      outcome === "cleared" ? now : null,
      now,
      decisionId,
    )
    if (resolved.length !== 1) {
      return yield* new InvalidInputError({ message: `gate ${decisionId} is not pending` })
    }
    return { decisionId, status: outcome }
  })

  const clearGate = Effect.fn("jstack.clearGate")(function* (decisionId: string, binding: GateBinding) {
    const found = yield* findDecision(decisionId)
    const bound =
      found.repo === binding.repo &&
      found.pr_number === binding.prNumber &&
      found.head_sha === binding.headSha &&
      (binding.baseRef === undefined || found.base_ref === binding.baseRef)
    if (found.status !== "cleared" || found.kind !== "merge" || !bound) {
      return yield* new HumanGateRequiredError({
        decisionId,
        message: `gate ${decisionId} is ${found.status}; a human must clear it for ${binding.repo}#${binding.prNumber} at ${binding.headSha}`,
      })
    }
    return mintGateClearance({ decisionId })
  })

  const recordMerge = Effect.fn("jstack.recordMerge")(function* (input: {
    readonly taskId: string | null
    readonly decisionId: string
    readonly mergedAt: string
  }) {
    const consumed = yield* transact((tx) => {
      const spent = tx.exec(
        "UPDATE decisions SET status = 'consumed', auto_merge_pending = 0, resolved_at = ? WHERE id = ? AND status = 'cleared' RETURNING id",
        input.mergedAt,
        input.decisionId,
      )
      if (spent.toArray().length !== 1) return false
      if (input.taskId !== null) {
        tx.exec("UPDATE tasks SET status = 'merged', updated_at = ? WHERE id = ?", input.mergedAt, input.taskId)
      }
      return true
    })
    if (!consumed) {
      return yield* new HumanGateRequiredError({
        decisionId: input.decisionId,
        message: `gate ${input.decisionId} was already used`,
      })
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
    setEpicThreads,
    mergeDecision,
    decision,
    openTierGate,
    setAutoMerge,
  })
}

export { decodeProofs, decodeCounts, decodeIds, decodeDecisions }
