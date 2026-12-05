import { Context, DateTime, Effect, Layer, Option, Schema } from "effect"
import {
  EpicStoppedError,
  InvalidInputError,
  LeaseConflictError,
  LeaseExpiredError,
  NotFoundError,
  type ProofMissingError,
  type ProofShaMismatchError,
  type StoreError,
} from "./errors"
import { ProofVerifier } from "./proof"
import type { LeaseView } from "./schema"
import { EpicStore, type SqlExec, scopesOverlap } from "./store"

const MIN_TTL = 30
const MAX_TTL = 3600

/** Stages where a runner may pull work. Every other stage waits on a plan, a council, a pick or a person. */
const CLAIMABLE = new Set(["wave_running"])

const TaskRow = Schema.Struct({
  id: Schema.String,
  epic_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  file_scope: Schema.String,
  stage: Schema.String,
  paused: Schema.Number,
  aborted: Schema.Number,
})
const LeaseRow = Schema.Struct({
  id: Schema.String,
  task_id: Schema.String,
  epic_id: Schema.String,
  runner_id: Schema.String,
  harness: Schema.String,
  file_scope: Schema.String,
  status: Schema.String,
  lease_expires_at: Schema.String,
})
const decodeLeases = Schema.decodeUnknownEffect(Schema.Array(LeaseRow))
const decodeTaskRows = Schema.decodeUnknownOption(Schema.Array(TaskRow))
const decodeLeaseRows = Schema.decodeUnknownOption(Schema.Array(LeaseRow))
const decodeScope = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
const scopeOf = (raw: string): ReadonlyArray<string> =>
  Option.getOrElse(decodeScope(raw), () => [] as ReadonlyArray<string>)

const TaskState = Schema.Struct({ epic_id: Schema.String, paused: Schema.Number, aborted: Schema.Number })
const decodeTaskStates = Schema.decodeUnknownEffect(Schema.Array(TaskState))

type ClaimOutcome =
  | { readonly kind: "ok"; readonly lease: Lease & { readonly title: string } }
  | { readonly kind: "missing" }
  | { readonly kind: "stopped"; readonly epicId: string }
  | { readonly kind: "stage"; readonly stage: string }
  | { readonly kind: "leased"; readonly taskId: string; readonly scope: ReadonlyArray<string> }
  | { readonly kind: "not_open"; readonly taskId: string; readonly status: string }
  | { readonly kind: "clash"; readonly taskId: string; readonly paths: ReadonlyArray<string> }

type CompleteOutcome =
  | { readonly kind: "done"; readonly status: string }
  | { readonly kind: "stopped" }
  | { readonly kind: "expired"; readonly runnerId: string }
  | { readonly kind: "leased"; readonly scope: ReadonlyArray<string> }

const LEASE_COLUMNS =
  "l.id, l.task_id, t.epic_id, l.runner_id, l.harness, l.file_scope, l.status, l.lease_expires_at FROM task_leases l JOIN tasks t ON t.id = l.task_id"

type Lease = typeof LeaseView.Type
type Row = typeof LeaseRow.Type

const present = (row: Row, now: string): Lease => ({
  leaseId: row.id,
  taskId: row.task_id,
  epicId: row.epic_id,
  runnerId: row.runner_id,
  harness: row.harness,
  fileScope: scopeOf(row.file_scope),
  status: row.status,
  expiresAt: row.lease_expires_at,
  expired: row.status === "active" && row.lease_expires_at <= now,
})

export class PullHarness extends Context.Service<
  PullHarness,
  {
    /** Pull one task. Refuses overlapping file scopes, paused epics and tasks that wait on a human. */
    readonly claim: (input: {
      readonly taskId: string
      readonly runnerId: string
      readonly harness: string
      readonly ttlSeconds: number
    }) => Effect.Effect<
      Lease & { readonly title: string },
      LeaseConflictError | EpicStoppedError | InvalidInputError | NotFoundError | StoreError
    >
    readonly heartbeat: (input: {
      readonly leaseId: string
      readonly runnerId: string
      readonly ttlSeconds: number
    }) => Effect.Effect<Lease, LeaseExpiredError | NotFoundError | StoreError>
    readonly release: (input: {
      readonly leaseId: string
      readonly runnerId: string
    }) => Effect.Effect<{ leaseId: string; status: string }, InvalidInputError | NotFoundError | StoreError>
    /** Live and recent leases. Reads only, so an expired lease shows as `expired` until a claim reclaims it. */
    readonly list: (epicId?: string) => Effect.Effect<ReadonlyArray<Lease>, StoreError>
    /**
     * Finish a task. The proof must cover exactly `headSha`. With a `runnerId` the runner must hold
     * the live lease; a task that holds a live lease refuses a completion that names no runner.
     */
    readonly complete: (input: {
      readonly taskId: string
      readonly headSha: string
      readonly runnerId?: string | undefined
    }) => Effect.Effect<
      { taskId: string; status: string },
      | LeaseExpiredError
      | LeaseConflictError
      | EpicStoppedError
      | ProofMissingError
      | ProofShaMismatchError
      | NotFoundError
      | StoreError
    >
  }
>()("jstack/PullHarness") {
  static layer: Layer.Layer<PullHarness, never, EpicStore | ProofVerifier> = Layer.effect(
    PullHarness,
    Effect.gen(function* () {
      const store = yield* EpicStore
      const verifier = yield* ProofVerifier

      const ttlFor = (seconds: number) => Math.min(MAX_TTL, Math.max(MIN_TTL, Math.trunc(seconds)))
      const later = Effect.fn("jstack.lease.later")(function* (seconds: number) {
        const now = yield* DateTime.now
        return DateTime.formatIso(DateTime.add(now, { seconds: ttlFor(seconds) }))
      })

      /** Turn every lease past its expiry into `expired` and reopen its task. */
      const reclaim = Effect.fn("jstack.lease.reclaim")(function* (now: string) {
        yield* store.transact((tx) => {
          tx.exec(
            "UPDATE tasks SET status = 'open', updated_at = ? WHERE status = 'claimed' AND id IN (SELECT task_id FROM task_leases WHERE status = 'active' AND lease_expires_at <= ?)",
            now,
            now,
          )
          tx.exec("UPDATE task_leases SET status = 'expired' WHERE status = 'active' AND lease_expires_at <= ?", now)
        })
      })

      const findLease = Effect.fn("jstack.lease.find")(function* (leaseId: string) {
        const rows = yield* store.all(decodeLeases, `SELECT ${LEASE_COLUMNS} WHERE l.id = ?`, leaseId)
        const row = rows[0]
        if (row === undefined) {
          return yield* new NotFoundError({ entity: "lease", id: leaseId, message: `no lease ${leaseId}` })
        }
        return row
      })

      /** The same statements as `reclaim`, for use inside a larger transaction. */
      const reclaimIn = (tx: SqlExec, now: string) => {
        tx.exec(
          "UPDATE tasks SET status = 'open', updated_at = ? WHERE status = 'claimed' AND id IN (SELECT task_id FROM task_leases WHERE status = 'active' AND lease_expires_at <= ?)",
          now,
          now,
        )
        tx.exec("UPDATE task_leases SET status = 'expired' WHERE status = 'active' AND lease_expires_at <= ?", now)
      }

      const claim = Effect.fn("jstack.lease.claim")(function* (input: {
        readonly taskId: string
        readonly runnerId: string
        readonly harness: string
        readonly ttlSeconds: number
      }) {
        if (input.runnerId.trim() === "") {
          return yield* new InvalidInputError({ message: "runner_id must not be empty" })
        }
        const now = yield* store.stamp
        const leaseId = yield* store.newId
        const expiresAt = yield* later(input.ttlSeconds)
        // One transaction: the reclaim, every check and the lease write see the same state.
        const outcome = yield* store.transact((tx): ClaimOutcome => {
          reclaimIn(tx, now)
          const task = Option.getOrUndefined(
            Option.map(
              decodeTaskRows(
                tx
                  .exec(
                    "SELECT t.id, t.epic_id, t.title, t.status, t.file_scope, e.stage, e.paused, e.aborted FROM tasks t JOIN epics e ON e.id = t.epic_id WHERE t.id = ?",
                    input.taskId,
                  )
                  .toArray(),
              ),
              (rows) => rows[0],
            ),
          )
          if (task === undefined) return { kind: "missing" }
          if (task.aborted === 1 || task.paused === 1) return { kind: "stopped", epicId: task.epic_id }
          if (!CLAIMABLE.has(task.stage)) return { kind: "stage", stage: task.stage }
          const scope = scopeOf(task.file_scope)
          // Runners share one repo, so a scope clash counts across epics too.
          const active = Option.getOrElse(
            decodeLeaseRows(tx.exec(`SELECT ${LEASE_COLUMNS} WHERE l.status = 'active'`).toArray()),
            () => [],
          )
          const mine = active.find((l) => l.task_id === task.id)
          if (mine !== undefined) {
            if (mine.runner_id !== input.runnerId) return { kind: "leased", taskId: task.id, scope }
            // The same runner asking again renews its lease.
            tx.exec(
              "UPDATE task_leases SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND status = 'active'",
              now,
              expiresAt,
              mine.id,
            )
            return { kind: "ok", lease: { ...present({ ...mine, lease_expires_at: expiresAt }, now), title: task.title } }
          }
          if (task.status !== "open") return { kind: "not_open", taskId: task.id, status: task.status }
          const clash = active.flatMap((l) =>
            scopeOf(l.file_scope).flatMap((a) => scope.filter((b) => scopesOverlap(a, b))),
          )
          if (clash.length > 0) return { kind: "clash", taskId: task.id, paths: clash }
          const taken = tx.exec(
            "UPDATE tasks SET status = 'claimed', updated_at = ? WHERE id = ? AND status = 'open' RETURNING id",
            now,
            task.id,
          )
          if (taken.toArray().length !== 1) return { kind: "leased", taskId: task.id, scope }
          tx.exec(
            "INSERT INTO task_leases (id, task_id, runner_id, harness, file_scope, claimed_at, heartbeat_at, lease_expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')",
            leaseId,
            task.id,
            input.runnerId,
            input.harness,
            task.file_scope,
            now,
            now,
            expiresAt,
          )
          return {
            kind: "ok",
            lease: {
              leaseId,
              taskId: task.id,
              epicId: task.epic_id,
              runnerId: input.runnerId,
              harness: input.harness,
              fileScope: scope,
              status: "active",
              expiresAt,
              expired: false,
              title: task.title,
            },
          }
        })
        if (outcome.kind === "ok") {
          return outcome.lease
        }
        if (outcome.kind === "missing") {
          return yield* new NotFoundError({ entity: "task", id: input.taskId, message: `no task ${input.taskId}` })
        }
        if (outcome.kind === "stopped") {
          return yield* new EpicStoppedError({
            epicId: outcome.epicId,
            message: "epic is paused or aborted: no new work is handed out",
          })
        }
        if (outcome.kind === "stage") {
          return yield* new InvalidInputError({ message: `epic waits at stage ${outcome.stage}: no task can be claimed yet` })
        }
        if (outcome.kind === "leased") {
          return yield* new LeaseConflictError({
            taskId: outcome.taskId,
            paths: outcome.scope,
            message: `task ${outcome.taskId} is leased to another runner`,
          })
        }
        if (outcome.kind === "not_open") {
          return yield* new InvalidInputError({ message: `task ${outcome.taskId} is ${outcome.status}, not open` })
        }
        return yield* new LeaseConflictError({
          taskId: outcome.taskId,
          paths: outcome.paths,
          message: "another runner holds an overlapping file scope",
        })
      })

      const heartbeat = Effect.fn("jstack.lease.heartbeat")(function* (input: {
        readonly leaseId: string
        readonly runnerId: string
        readonly ttlSeconds: number
      }) {
        const row = yield* findLease(input.leaseId)
        const now = yield* store.stamp
        const expiresAt = yield* later(input.ttlSeconds)
        // The guard is the check: only the holder of a live lease extends it.
        const extended = yield* store.transact(
          (tx) =>
            tx
              .exec(
                "UPDATE task_leases SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND runner_id = ? AND status = 'active' AND lease_expires_at > ? RETURNING id",
                now,
                expiresAt,
                row.id,
                input.runnerId,
                now,
              )
              .toArray().length === 1,
        )
        if (!extended) {
          yield* reclaim(now)
          return yield* new LeaseExpiredError({
            taskId: row.task_id,
            message: `lease ${input.leaseId} is no longer yours: claim the task again`,
          })
        }
        return present({ ...row, lease_expires_at: expiresAt }, now)
      })

      const release = Effect.fn("jstack.lease.release")(function* (input: {
        readonly leaseId: string
        readonly runnerId: string
      }) {
        const row = yield* findLease(input.leaseId)
        if (row.runner_id !== input.runnerId) {
          return yield* new InvalidInputError({ message: "only the runner that holds a lease can release it" })
        }
        if (row.status !== "active") return { leaseId: row.id, status: row.status }
        const now = yield* store.stamp
        yield* store.transact((tx) => {
          tx.exec(
            "UPDATE task_leases SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'",
            now,
            row.id,
          )
          tx.exec("UPDATE tasks SET status = 'open', updated_at = ? WHERE id = ? AND status = 'claimed'", now, row.task_id)
        })
        return { leaseId: row.id, status: "released" }
      })

      const list = Effect.fn("jstack.lease.list")(function* (epicId?: string) {
        const now = yield* store.stamp
        const rows = yield* store.all(
          decodeLeases,
          `SELECT ${LEASE_COLUMNS} ${epicId === undefined ? "" : "WHERE t.epic_id = ?"} ORDER BY l.claimed_at DESC, l.rowid DESC LIMIT 200`,
          ...(epicId === undefined ? [] : [epicId]),
        )
        return rows.map((row) => present(row, now))
      })

      const complete = Effect.fn("jstack.lease.complete")(function* (input: {
        readonly taskId: string
        readonly headSha: string
        readonly runnerId?: string | undefined
      }) {
        const now = yield* store.stamp
        yield* reclaim(now)
        const tasks = yield* store.all(
          decodeTaskStates,
          "SELECT t.epic_id, e.paused, e.aborted FROM tasks t JOIN epics e ON e.id = t.epic_id WHERE t.id = ?",
          input.taskId,
        )
        const task = tasks[0]
        if (task === undefined) {
          return yield* new NotFoundError({ entity: "task", id: input.taskId, message: `no task ${input.taskId}` })
        }
        if (task.aborted === 1 || task.paused === 1) {
          return yield* new EpicStoppedError({ epicId: task.epic_id, message: "epic is paused or aborted: nothing completes" })
        }
        yield* verifier.verify(input.taskId, input.headSha)
        const outcome = yield* store.transact((tx): CompleteOutcome => {
          // Re-check inside the transaction: the lease or the epic may have changed since the proof check.
          const epic = tx.exec("SELECT paused, aborted FROM epics WHERE id = ?", task.epic_id).toArray()[0]
          if (epic === undefined || epic["paused"] !== 0 || epic["aborted"] !== 0) return { kind: "stopped" }
          const held = Option.getOrElse(
            decodeLeaseRows(
              tx.exec(`SELECT ${LEASE_COLUMNS} WHERE l.task_id = ? AND l.status = 'active' AND l.lease_expires_at > ?`, input.taskId, now).toArray(),
            ),
            () => [],
          )
          const lease = held[0]
          if (input.runnerId !== undefined) {
            if (lease === undefined || lease.runner_id !== input.runnerId) return { kind: "expired", runnerId: input.runnerId }
          } else if (lease !== undefined) {
            return { kind: "leased", scope: scopeOf(lease.file_scope) }
          }
          const saved = tx.exec(
            "UPDATE tasks SET status = CASE WHEN status = 'merged' THEN 'merged' ELSE 'done' END, updated_at = ? WHERE id = ? RETURNING status",
            now,
            input.taskId,
          )
          tx.exec(
            "UPDATE task_leases SET status = 'completed', released_at = ? WHERE task_id = ? AND status = 'active'",
            now,
            input.taskId,
          )
          const status = saved.toArray()[0]?.["status"]
          return { kind: "done", status: typeof status === "string" ? status : "done" }
        })
        if (outcome.kind === "done") {
          return { taskId: input.taskId, status: outcome.status }
        }
        if (outcome.kind === "stopped") {
          return yield* new EpicStoppedError({ epicId: task.epic_id, message: "epic is paused or aborted: nothing completes" })
        }
        if (outcome.kind === "expired") {
          return yield* new LeaseExpiredError({
            taskId: input.taskId,
            message: `runner ${outcome.runnerId} holds no live lease on task ${input.taskId}`,
          })
        }
        return yield* new LeaseConflictError({
          taskId: input.taskId,
          paths: outcome.scope,
          message: `task ${input.taskId} is leased: pass the runner_id that holds it`,
        })
      })

      return PullHarness.of({ claim, heartbeat, release, list, complete })
    }),
  )
}

/** The live pull-harness layer. It needs the store and the proof verifier. */
export const PullHarnessLayer = PullHarness.layer
