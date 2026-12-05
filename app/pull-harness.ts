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
import { EpicStore, scopesOverlap } from "./store"

const MIN_TTL = 30
const MAX_TTL = 3600

/** Stages where a runner may pull work. Every other stage waits on a plan, a council, a pick or a person. */
const CLAIMABLE = new Set(["planning", "wave_running"])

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
const decodeTasks = Schema.decodeUnknownEffect(Schema.Array(TaskRow))
const decodeLeases = Schema.decodeUnknownEffect(Schema.Array(LeaseRow))
const decodeScope = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
const scopeOf = (raw: string): ReadonlyArray<string> =>
  Option.getOrElse(decodeScope(raw), () => [] as ReadonlyArray<string>)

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
        yield* reclaim(now)
        const tasks = yield* store.all(
          decodeTasks,
          "SELECT t.id, t.epic_id, t.title, t.status, t.file_scope, e.stage, e.paused, e.aborted FROM tasks t JOIN epics e ON e.id = t.epic_id WHERE t.id = ?",
          input.taskId,
        )
        const task = tasks[0]
        if (task === undefined) {
          return yield* new NotFoundError({ entity: "task", id: input.taskId, message: `no task ${input.taskId}` })
        }
        if (task.aborted === 1 || task.paused === 1) {
          return yield* new EpicStoppedError({
            epicId: task.epic_id,
            message: "epic is paused or aborted: no new work is handed out",
          })
        }
        if (!CLAIMABLE.has(task.stage)) {
          return yield* new InvalidInputError({ message: `epic waits at stage ${task.stage}: no task can be claimed yet` })
        }
        const scope = scopeOf(task.file_scope)
        // Runners share one repo, so a scope clash counts across epics too.
        const active = yield* store.all(decodeLeases, `SELECT ${LEASE_COLUMNS} WHERE l.status = 'active'`)
        const mine = active.find((l) => l.task_id === task.id)
        if (mine !== undefined) {
          if (mine.runner_id !== input.runnerId) {
            return yield* new LeaseConflictError({
              taskId: task.id,
              paths: scope,
              message: `task ${task.id} is leased to another runner`,
            })
          }
          // The same runner asking again renews its lease.
          const expiresAt = yield* later(input.ttlSeconds)
          yield* store.run("UPDATE task_leases SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ?", now, expiresAt, mine.id)
          return { ...present({ ...mine, lease_expires_at: expiresAt }, now), title: task.title }
        }
        if (task.status !== "open") {
          return yield* new InvalidInputError({ message: `task ${task.id} is ${task.status}, not open` })
        }
        const clash = active.flatMap((l) =>
          scopeOf(l.file_scope).flatMap((a) => scope.filter((b) => scopesOverlap(a, b))),
        )
        if (clash.length > 0) {
          return yield* new LeaseConflictError({
            taskId: task.id,
            paths: clash,
            message: "another runner holds an overlapping file scope",
          })
        }
        const leaseId = yield* store.newId
        const expiresAt = yield* later(input.ttlSeconds)
        const taken = yield* store.transact((tx) => {
          // Re-check inside the transaction: a racing claim of the same task loses here.
          const racing = tx.exec("SELECT id FROM task_leases WHERE task_id = ? AND status = 'active'", task.id).toArray()
          if (racing.length > 0) return false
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
          tx.exec("UPDATE tasks SET status = 'claimed', updated_at = ? WHERE id = ?", now, task.id)
          return true
        })
        if (!taken) {
          return yield* new LeaseConflictError({ taskId: task.id, paths: scope, message: `task ${task.id} was just claimed` })
        }
        return {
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
        }
      })

      const heartbeat = Effect.fn("jstack.lease.heartbeat")(function* (input: {
        readonly leaseId: string
        readonly runnerId: string
        readonly ttlSeconds: number
      }) {
        const row = yield* findLease(input.leaseId)
        const now = yield* store.stamp
        if (row.runner_id !== input.runnerId || row.status !== "active" || row.lease_expires_at <= now) {
          yield* reclaim(now)
          return yield* new LeaseExpiredError({
            taskId: row.task_id,
            message: `lease ${input.leaseId} is no longer yours: claim the task again`,
          })
        }
        const expiresAt = yield* later(input.ttlSeconds)
        yield* store.run("UPDATE task_leases SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ?", now, expiresAt, row.id)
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
        const held = yield* store.all(
          decodeLeases,
          `SELECT ${LEASE_COLUMNS} WHERE l.task_id = ? AND l.status = 'active'`,
          input.taskId,
        )
        const lease = held[0]
        if (input.runnerId !== undefined) {
          if (lease === undefined || lease.runner_id !== input.runnerId) {
            return yield* new LeaseExpiredError({
              taskId: input.taskId,
              message: `runner ${input.runnerId} holds no live lease on task ${input.taskId}`,
            })
          }
        } else if (lease !== undefined) {
          return yield* new LeaseConflictError({
            taskId: input.taskId,
            paths: scopeOf(lease.file_scope),
            message: `task ${input.taskId} is leased: pass the runner_id that holds it`,
          })
        }
        yield* verifier.verify(input.taskId, input.headSha)
        yield* store.transact((tx) => {
          tx.exec("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?", now, input.taskId)
          tx.exec(
            "UPDATE task_leases SET status = 'completed', released_at = ? WHERE task_id = ? AND status = 'active'",
            now,
            input.taskId,
          )
        })
        return { taskId: input.taskId, status: "done" }
      })

      return PullHarness.of({ claim, heartbeat, release, list, complete })
    }),
  )
}

/** The live pull-harness layer. It needs the store and the proof verifier. */
export const PullHarnessLayer = PullHarness.layer
