import { Context, DateTime, Effect, Layer, Schema } from "effect"
import type { StoreError } from "./errors"
import type { DigestView, ReportResult } from "./schema"
import { decodeCounts, EpicStore } from "./store"
import { LANES } from "./climb"

const TOP_CATEGORIES = 5
const MAX_WINDOW_DAYS = 90

const CategoryRow = Schema.Struct({ category: Schema.String, n: Schema.Number })
const decodeCategories = Schema.decodeUnknownEffect(Schema.Array(CategoryRow))
const DigestRow = Schema.Struct({
  id: Schema.String,
  window_days: Schema.Number,
  epics: Schema.Number,
  tasks_done: Schema.Number,
  tasks_total: Schema.Number,
  findings: Schema.Number,
  verified_proofs: Schema.Number,
  active_leases: Schema.Number,
  top_categories_json: Schema.String,
  summary: Schema.String,
  created_at: Schema.String,
})
const LaneCountRow = Schema.Struct({ lane: Schema.String, outcome: Schema.String, n: Schema.Number })
const decodeLaneCounts = Schema.decodeUnknownEffect(Schema.Array(LaneCountRow))
const decodeDigests = Schema.decodeUnknownEffect(Schema.Array(DigestRow))
const Categories = Schema.Array(Schema.Struct({ category: Schema.String, count: Schema.Number }))
const decodeStoredCategories = Schema.decodeUnknownEffect(Schema.fromJsonString(Categories))
const encodeCategories = Schema.encodeSync(Schema.fromJsonString(Categories))

type Digest = typeof DigestView.Type
type Report = typeof ReportResult.Type

export class HindsightService extends Context.Service<
  HindsightService,
  {
    /** Whole-history counts plus live leases, the loudest finding categories and the newest digest. */
    readonly report: Effect.Effect<Report, StoreError>
    /** Record one digest per UTC day. A second call on the same day returns the stored digest. */
    readonly recordDigest: (windowDays: number) => Effect.Effect<Digest, StoreError>
  }
>()("jstack/HindsightService") {
  static layer: Layer.Layer<HindsightService, never, EpicStore> = Layer.effect(
    HindsightService,
    Effect.gen(function* () {
      const store = yield* EpicStore
      const count = (query: string, ...bindings: string[]) =>
        store.all(decodeCounts, query, ...bindings).pipe(Effect.map((rows) => rows[0]?.n ?? 0))

      const activeLeases = Effect.gen(function* () {
        const now = yield* store.stamp
        return yield* count(
          "SELECT COUNT(*) AS n FROM task_leases WHERE status = 'active' AND lease_expires_at > ?",
          now,
        )
      })

      const topCategories = (since: string) =>
        store
          .all(
            decodeCategories,
            `SELECT category, COUNT(*) AS n FROM review_ledger WHERE created_at >= ? GROUP BY category ORDER BY n DESC, category ASC LIMIT ${TOP_CATEGORIES}`,
            since,
          )
          .pipe(Effect.map((rows) => rows.map((r) => ({ category: r.category, count: r.n }))))

      const climbTelemetry = Effect.gen(function* () {
        const lanes = yield* store.all(
          decodeLaneCounts,
          "SELECT lane, outcome, COUNT(*) AS n FROM climb_rungs GROUP BY lane, outcome",
        )
        const of = (lane: string, outcome: string) =>
          lanes.find((r) => r.lane === lane && r.outcome === outcome)?.n ?? 0
        return {
          totalClimbs: yield* count("SELECT COUNT(*) AS n FROM climbs"),
          activeClimbs: yield* count("SELECT COUNT(*) AS n FROM climbs WHERE status = 'active'"),
          totalRungs: lanes.reduce((sum, r) => sum + r.n, 0),
          keptRungs: lanes.filter((r) => r.outcome === "kept").reduce((sum, r) => sum + r.n, 0),
          goodhartAlerts: yield* count("SELECT COUNT(*) AS n FROM climb_holdouts WHERE goodhart_alert = 1"),
          laneSuccessRates: LANES.map((lane) => {
            const kept = of(lane, "kept")
            const reverted = of(lane, "reverted")
            const infraError = of(lane, "infra_error")
            return {
              lane,
              total: kept + reverted + infraError,
              kept,
              reverted,
              infraError,
              keepRate: kept + reverted > 0 ? kept / Math.max(1, kept + reverted) : 0,
            }
          }),
        }
      })

      const report = Effect.gen(function* () {
        const base = yield* store.report
        const latest = yield* store.all(
          decodeDigests,
          "SELECT id, window_days, epics, tasks_done, tasks_total, findings, verified_proofs, active_leases, top_categories_json, summary, created_at FROM hindsight_digests ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        const newest = latest[0]
        return {
          ...base,
          activeLeases: yield* activeLeases,
          topCategories: yield* topCategories(""),
          latestDigest:
            newest === undefined
              ? null
              : { digestId: newest.id, createdAt: newest.created_at, summary: newest.summary },
          climbTelemetry: yield* climbTelemetry,
        }
      })

      const recordDigest = Effect.fn("jstack.hindsight.recordDigest")(function* (windowDays: number) {
        const days = Math.min(MAX_WINDOW_DAYS, Math.max(1, Math.trunc(windowDays)))
        const now = yield* DateTime.now
        const today = DateTime.formatIso(now).slice(0, 10)
        const same = yield* store.all(
          decodeDigests,
          "SELECT id, window_days, epics, tasks_done, tasks_total, findings, verified_proofs, active_leases, top_categories_json, summary, created_at FROM hindsight_digests WHERE substr(created_at, 1, 10) = ? ORDER BY created_at DESC LIMIT 1",
          today,
        )
        const existing = same[0]
        if (existing !== undefined) {
          const categories = yield* decodeStoredCategories(existing.top_categories_json).pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<{ category: string; count: number }>),
          )
          return {
            digestId: existing.id,
            windowDays: existing.window_days,
            epics: existing.epics,
            tasksDone: existing.tasks_done,
            tasksTotal: existing.tasks_total,
            findings: existing.findings,
            verifiedProofs: existing.verified_proofs,
            activeLeases: existing.active_leases,
            topCategories: categories,
            summary: existing.summary,
            createdAt: existing.created_at,
            created: false,
          }
        }
        const since = DateTime.formatIso(DateTime.subtract(now, { days }))
        const epics = yield* count("SELECT COUNT(*) AS n FROM epics WHERE created_at >= ?", since)
        const tasksDone = yield* count(
          "SELECT COUNT(*) AS n FROM tasks WHERE status IN ('done', 'merged') AND updated_at >= ?",
          since,
        )
        const tasksTotal = yield* count("SELECT COUNT(*) AS n FROM tasks WHERE created_at >= ?", since)
        const findings = yield* count("SELECT COUNT(*) AS n FROM review_ledger WHERE created_at >= ?", since)
        const verifiedProofs = yield* count(
          "SELECT COUNT(*) AS n FROM proof_packets WHERE verified = 1 AND created_at >= ?",
          since,
        )
        const leases = yield* activeLeases
        const categories = yield* topCategories(since)
        const lead = categories[0]
        const summary = `last ${days}d: ${epics} epics, ${tasksDone}/${tasksTotal} tasks done, ${findings} findings${
          lead === undefined ? "" : `, top category ${lead.category} (${lead.count})`
        }, ${leases} live leases`
        const digestId = yield* store.newId
        const createdAt = yield* store.stamp
        yield* store.run(
          "INSERT INTO hindsight_digests (id, window_days, epics, tasks_done, tasks_total, findings, accepted, declined, deferred, verified_proofs, active_leases, top_categories_json, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?)",
          digestId,
          days,
          epics,
          tasksDone,
          tasksTotal,
          findings,
          verifiedProofs,
          leases,
          encodeCategories(categories),
          summary,
          createdAt,
        )
        return {
          digestId,
          windowDays: days,
          epics,
          tasksDone,
          tasksTotal,
          findings,
          verifiedProofs,
          activeLeases: leases,
          topCategories: categories,
          summary,
          createdAt,
          created: true,
        }
      })

      return HindsightService.of({ report, recordDigest })
    }),
  )
}
