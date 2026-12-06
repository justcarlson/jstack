import type { SqlValue } from "apps"
import { Context, Effect, Layer, Schema } from "effect"
import { InvalidInputError, NotFoundError, type StoreError } from "./errors"
import { decodeIds, EpicStore } from "./store"

export const LANES = ["structural", "systems", "simplification", "crossover"] as const
const Direction = Schema.Literals(["maximize", "minimize"])
const Mode = Schema.Literals(["ratchet", "pareto_island", "two_timescale"])
const Lane = Schema.Literals(LANES)
const Outcome = Schema.Literals(["kept", "reverted", "infra_error"])
const Verdict = Schema.Literals(["pass", "fail"])
const isDirection = Schema.is(Direction)
const isMode = Schema.is(Mode)
const isLane = Schema.is(Lane)
const isOutcome = Schema.is(Outcome)
const isVerdict = Schema.is(Verdict)

/** A climb in one of these states takes no more rungs. */
const STOPPED = ["goodhart_alert", "completed", "aborted", "budget_cap"]
const FINISHED = ["completed", "aborted"]
const SIMPLIFY_EVERY = 6

const Metrics = Schema.Record(Schema.String, Schema.Number)
const encodeMetrics = Schema.encodeSync(Schema.fromJsonString(Metrics))

const ClimbRow = Schema.Struct({
  id: Schema.String,
  epic_id: Schema.NullOr(Schema.String),
  title: Schema.String,
  charter_hash: Schema.String,
  goal: Schema.String,
  metric_name: Schema.String,
  metric_direction: Direction,
  mode: Schema.String,
  budget_rungs: Schema.Number,
  holdout_cadence: Schema.Number,
  status: Schema.String,
  stall_count: Schema.Number,
  kept_since_holdout: Schema.Number,
  kept_since_simplify: Schema.Number,
})
const RungRow = Schema.Struct({
  id: Schema.String,
  rung_index: Schema.Number,
  lane: Schema.String,
  hypothesis: Schema.String,
  parent_rung_id: Schema.NullOr(Schema.String),
  dev_score: Schema.Number,
  dev_delta: Schema.Number,
  secondary_metrics_json: Schema.fromJsonString(Metrics),
  complexity_delta: Schema.Number,
  outcome: Schema.String,
  reason: Schema.String,
})
const HoldoutRow = Schema.Struct({
  rung_id: Schema.String,
  dev_delta: Schema.Number,
  holdout_delta: Schema.Number,
  goodhart_gap: Schema.Number,
  goodhart_alert: Schema.Number,
  critic_verdict: Schema.String,
  notes: Schema.String,
  created_at: Schema.String,
})
const OutcomeCount = Schema.Struct({ outcome: Schema.String, n: Schema.Number })

const decodeClimbs = Schema.decodeUnknownEffect(Schema.Array(ClimbRow))
const decodeRungs = Schema.decodeUnknownEffect(Schema.Array(RungRow))
const decodeHoldouts = Schema.decodeUnknownEffect(Schema.Array(HoldoutRow))
const decodeClimbsSync = Schema.decodeUnknownSync(Schema.Array(ClimbRow))
const decodeOutcomeCountsSync = Schema.decodeUnknownSync(Schema.Array(OutcomeCount))

const CLIMB_COLS =
  "id, epic_id, title, charter_hash, goal, metric_name, metric_direction, mode, budget_rungs, holdout_cadence, status, stall_count, kept_since_holdout, kept_since_simplify"
const RUNG_COLS =
  "id, rung_index, lane, hypothesis, parent_rung_id, dev_score, dev_delta, secondary_metrics_json, complexity_delta, outcome, reason"

type Climb = typeof ClimbRow.Type
type Rung = typeof RungRow.Type

/** L1 at 3 non-improving rungs, L2 at 6, L3 at 10. */
export const stallLevelOf = (stall: number): string | null =>
  stall >= 10 ? "L3" : stall >= 6 ? "L2" : stall >= 3 ? "L1" : null

const signals = (stall: number, keptSinceHoldout: number, cadence: number, keptSinceSimplify: number) => ({
  stallCount: stall,
  stallLevel: stallLevelOf(stall),
  holdoutDue: keptSinceHoldout >= cadence,
  simplifyDue: keptSinceSimplify >= SIMPLIFY_EVERY,
})

const finite = (value: number): boolean => Number.isFinite(value)

/** Higher is better on every axis: the primary score by direction, simpler code, and every shared secondary metric. */
const objectives = (rung: Rung, direction: Climb["metric_direction"], shared: ReadonlyArray<string>) => [
  direction === "maximize" ? rung.dev_score : -rung.dev_score,
  -rung.complexity_delta,
  ...shared.map((key) => rung.secondary_metrics_json[key] ?? 0),
]

const dominates = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): boolean =>
  a.every((x, i) => x >= (b[i] ?? 0)) && a.some((x, i) => x > (b[i] ?? 0))

/** The kept rungs, which of them no other kept rung dominates, and the objective vector of each. */
const archiveOf = (rungs: ReadonlyArray<Rung>, direction: Climb["metric_direction"]) => {
  const kept = rungs.filter((r) => r.outcome === "kept")
  const first = kept[0]
  const shared =
    first === undefined
      ? []
      : Object.keys(first.secondary_metrics_json).filter((key) =>
          kept.every((r) => r.secondary_metrics_json[key] !== undefined),
        )
  const vectors = new Map(kept.map((r) => [r.id, objectives(r, direction, shared)]))
  const front = new Set(
    kept
      .filter((r) => !kept.some((o) => o.id !== r.id && dominates(vectors.get(o.id) ?? [], vectors.get(r.id) ?? [])))
      .map((r) => r.id),
  )
  return { kept, vectors, front }
}

const tally = (rungs: ReadonlyArray<Rung>) => {
  const kept = rungs.filter((r) => r.outcome === "kept").length
  const reverted = rungs.filter((r) => r.outcome === "reverted").length
  return { kept, reverted, infraError: rungs.length - kept - reverted, used: kept + reverted }
}

const laneStatsOf = (rungs: ReadonlyArray<Rung>) =>
  LANES.map((lane) => {
    const t = tally(rungs.filter((r) => r.lane === lane))
    return {
      lane,
      total: t.kept + t.reverted + t.infraError,
      kept: t.kept,
      reverted: t.reverted,
      infraError: t.infraError,
      keepRate: t.used > 0 ? t.kept / Math.max(1, t.used) : 0,
    }
  })

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6

export class ClimbService extends Context.Service<
  ClimbService,
  {
    readonly start: (input: {
      readonly title: string
      readonly charterHash: string
      readonly goal: string
      readonly metricName: string
      readonly metricDirection: string
      readonly mode: string
      readonly budgetRungs: number
      readonly holdoutCadence: number
      readonly epicId?: string | undefined
    }) => Effect.Effect<
      { climbId: string; status: string; mode: string; budgetRungs: number; holdoutCadence: number },
      InvalidInputError | StoreError
    >
    readonly record: (input: {
      readonly climbId: string
      readonly lane: string
      readonly hypothesis: string
      readonly devScore: number
      readonly devDelta: number
      readonly outcome: string
      readonly parentRungId?: string | undefined
      readonly commitSha?: string | undefined
      readonly secondaryMetrics: Readonly<Record<string, number>>
      readonly complexityDelta: number
      readonly reason: string
    }) => Effect.Effect<
      {
        climbId: string
        rungId: string
        rungIndex: number
        outcome: string
        status: string
        rungsUsed: number
        stallCount: number
        stallLevel: string | null
        holdoutDue: boolean
        simplifyDue: boolean
        budgetExceeded: boolean
      },
      InvalidInputError | NotFoundError | StoreError
    >
    readonly select: (input: {
      readonly climbId: string
      readonly count: number
      readonly exploration: number
    }) => Effect.Effect<
      {
        climbId: string
        parents: ReadonlyArray<{
          rungId: string
          rungIndex: number
          lane: string
          devScore: number
          onFrontier: boolean
          childrenSpawned: number
          score: number
        }>
        frontierSize: number
        recommendedLane: string
        stallCount: number
        stallLevel: string | null
        holdoutDue: boolean
        simplifyDue: boolean
      },
      InvalidInputError | NotFoundError | StoreError
    >
    readonly holdout: (input: {
      readonly climbId: string
      readonly rungId: string
      readonly devDelta: number
      readonly holdoutDelta: number
      readonly goodhartThreshold: number
      readonly criticVerdict: string
      readonly notes: string
    }) => Effect.Effect<
      { climbId: string; holdoutId: string; rungId: string; goodhartGap: number; goodhartAlert: boolean; status: string },
      InvalidInputError | NotFoundError | StoreError
    >
    readonly status: (climbId?: string) => Effect.Effect<
      {
        climbId: string
        epicId: string | null
        title: string
        mode: string
        status: string
        metricName: string
        metricDirection: string
        budgetRungs: number
        rungsUsed: number
        keptCount: number
        revertedCount: number
        infraErrorCount: number
        baselineScore: number | null
        bestScore: number | null
        stallCount: number
        stallLevel: string | null
        holdoutDue: boolean
        simplifyDue: boolean
        frontierSize: number
        laneStats: ReadonlyArray<ReturnType<typeof laneStatsOf>[number]>
        scores: ReadonlyArray<number>
        recentRungs: ReadonlyArray<{
          rungId: string
          rungIndex: number
          lane: string
          hypothesis: string
          devScore: number
          devDelta: number
          outcome: string
          reason: string
        }>
        latestHoldout: {
          rungId: string
          devDelta: number
          holdoutDelta: number
          goodhartGap: number
          goodhartAlert: boolean
          criticVerdict: string
          notes: string
          createdAt: string
        } | null
      },
      NotFoundError | StoreError
    >
  }
>()("jstack/ClimbService") {
  static layer: Layer.Layer<ClimbService, never, EpicStore> = Layer.effect(
    ClimbService,
    Effect.gen(function* () {
      const store = yield* EpicStore

      const loadClimb = Effect.fn("jstack.climb.load")(function* (climbId: string) {
        const rows = yield* store.all(decodeClimbs, `SELECT ${CLIMB_COLS} FROM climbs WHERE id = ?`, climbId)
        const row = rows[0]
        if (row === undefined) return yield* new NotFoundError({ entity: "climb", id: climbId, message: `no climb ${climbId}` })
        return row
      })
      const loadRungs = (climbId: string) =>
        store.all(
          decodeRungs,
          `SELECT ${RUNG_COLS} FROM climb_rungs WHERE climb_id = ? ORDER BY rung_index ASC`,
          climbId,
        )

      const start = Effect.fn("jstack.climb.start")(function* (input: {
        readonly title: string
        readonly charterHash: string
        readonly goal: string
        readonly metricName: string
        readonly metricDirection: string
        readonly mode: string
        readonly budgetRungs: number
        readonly holdoutCadence: number
        readonly epicId?: string | undefined
      }) {
        const blank = [input.title, input.charterHash, input.goal, input.metricName].some((v) => v.trim() === "")
        if (blank) return yield* new InvalidInputError({ message: "title, charter_hash, goal and metric_name must not be blank" })
        if (!isDirection(input.metricDirection)) {
          return yield* new InvalidInputError({ message: "metric_direction must be maximize or minimize" })
        }
        if (!isMode(input.mode)) {
          return yield* new InvalidInputError({ message: "mode must be ratchet, pareto_island or two_timescale" })
        }
        if (!Number.isInteger(input.budgetRungs) || input.budgetRungs < 1) {
          return yield* new InvalidInputError({ message: "budget_rungs must be a positive integer" })
        }
        if (!Number.isInteger(input.holdoutCadence) || input.holdoutCadence < 1) {
          return yield* new InvalidInputError({ message: "holdout_cadence must be a positive integer" })
        }
        const climbId = yield* store.newId
        const now = yield* store.stamp
        yield* store.run(
          "INSERT INTO climbs (id, epic_id, title, charter_hash, goal, metric_name, metric_direction, mode, budget_rungs, holdout_cadence, status, stall_count, kept_since_holdout, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, 0, ?, ?)",
          climbId,
          input.epicId ?? null,
          input.title,
          input.charterHash,
          input.goal,
          input.metricName,
          input.metricDirection,
          input.mode,
          input.budgetRungs,
          input.holdoutCadence,
          now,
          now,
        )
        return {
          climbId,
          status: "active",
          mode: input.mode,
          budgetRungs: input.budgetRungs,
          holdoutCadence: input.holdoutCadence,
        }
      })

      const record = Effect.fn("jstack.climb.record")(function* (input: {
        readonly climbId: string
        readonly lane: string
        readonly hypothesis: string
        readonly devScore: number
        readonly devDelta: number
        readonly outcome: string
        readonly parentRungId?: string | undefined
        readonly commitSha?: string | undefined
        readonly secondaryMetrics: Readonly<Record<string, number>>
        readonly complexityDelta: number
        readonly reason: string
      }) {
        if (!isLane(input.lane)) {
          return yield* new InvalidInputError({ message: "lane must be structural, systems, simplification or crossover" })
        }
        if (!isOutcome(input.outcome)) {
          return yield* new InvalidInputError({ message: "outcome must be kept, reverted or infra_error" })
        }
        if (input.hypothesis.trim() === "") return yield* new InvalidInputError({ message: "hypothesis must not be blank" })
        const numbers = [input.devScore, input.devDelta, input.complexityDelta, ...Object.values(input.secondaryMetrics)]
        if (!numbers.every(finite)) return yield* new InvalidInputError({ message: "scores and metrics must be finite numbers" })
        const { lane, outcome } = input
        const rungId = yield* store.newId
        const now = yield* store.stamp
        const metricsJson = encodeMetrics(input.secondaryMetrics)
        const done = yield* store.transact((tx) => {
          const climb = decodeClimbsSync(
            tx.exec(`SELECT ${CLIMB_COLS} FROM climbs WHERE id = ?`, input.climbId).toArray(),
          )[0]
          if (climb === undefined) return { refused: `no climb ${input.climbId}`, missing: true } as const
          if (STOPPED.includes(climb.status)) {
            return { refused: `climb is ${climb.status}: it takes no more rungs`, missing: false } as const
          }
          if (input.parentRungId !== undefined) {
            const parent = tx
              .exec("SELECT id FROM climb_rungs WHERE id = ? AND climb_id = ?", input.parentRungId, input.climbId)
              .toArray()
            if (parent.length === 0) {
              return { refused: `parent rung ${input.parentRungId} is not on this climb`, missing: false } as const
            }
          }
          const counts = decodeOutcomeCountsSync(
            tx
              .exec("SELECT outcome, COUNT(*) AS n FROM climb_rungs WHERE climb_id = ? GROUP BY outcome", input.climbId)
              .toArray(),
          )
          const of = (name: string) => counts.find((c) => c.outcome === name)?.n ?? 0
          const total = counts.reduce((sum, c) => sum + c.n, 0)
          const used = of("kept") + of("reverted")
          if (outcome !== "infra_error" && used >= climb.budget_rungs) {
            return { refused: "the rung budget is spent", missing: false } as const
          }
          const counted = outcome !== "infra_error"
          const rungsUsed = used + (counted ? 1 : 0)
          const stall = outcome === "kept" ? 0 : outcome === "reverted" ? climb.stall_count + 1 : climb.stall_count
          const sinceHoldout = climb.kept_since_holdout + (outcome === "kept" ? 1 : 0)
          const sinceSimplify =
            lane === "simplification" && outcome !== "infra_error"
              ? 0
              : climb.kept_since_simplify + (outcome === "kept" ? 1 : 0)
          const budgetExceeded = counted && rungsUsed >= climb.budget_rungs
          const status = budgetExceeded ? "budget_cap" : climb.status
          tx.exec(
            "INSERT INTO climb_rungs (id, climb_id, rung_index, lane, hypothesis, parent_rung_id, commit_sha, dev_score, dev_delta, secondary_metrics_json, complexity_delta, outcome, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rungId,
            input.climbId,
            total + 1,
            lane,
            input.hypothesis,
            input.parentRungId ?? null,
            input.commitSha ?? null,
            input.devScore,
            input.devDelta,
            metricsJson,
            input.complexityDelta,
            outcome,
            input.reason,
            now,
          )
          tx.exec(
            "UPDATE climbs SET stall_count = ?, kept_since_holdout = ?, kept_since_simplify = ?, status = ?, updated_at = ? WHERE id = ?",
            stall,
            sinceHoldout,
            sinceSimplify,
            status,
            now,
            input.climbId,
          )
          return {
            refused: undefined,
            result: {
              climbId: input.climbId,
              rungId,
              rungIndex: total + 1,
              outcome,
              status,
              rungsUsed,
              ...signals(stall, sinceHoldout, climb.holdout_cadence, sinceSimplify),
              budgetExceeded,
            },
          } as const
        })
        if (done.refused !== undefined) {
          return done.missing
            ? yield* new NotFoundError({ entity: "climb", id: input.climbId, message: done.refused })
            : yield* new InvalidInputError({ message: done.refused })
        }
        return done.result
      })

      const select = Effect.fn("jstack.climb.select")(function* (input: {
        readonly climbId: string
        readonly count: number
        readonly exploration: number
      }) {
        if (!Number.isInteger(input.count) || input.count < 1) {
          return yield* new InvalidInputError({ message: "count must be a positive integer" })
        }
        if (!(input.exploration >= 0 && input.exploration <= 1)) {
          return yield* new InvalidInputError({ message: "exploration must be between 0 and 1" })
        }
        const climb = yield* loadClimb(input.climbId)
        const rungs = yield* loadRungs(input.climbId)
        const { kept, vectors, front } = archiveOf(rungs, climb.metric_direction)
        const children = new Map<string, number>()
        for (const r of rungs) {
          if (r.outcome !== "infra_error" && r.parent_rung_id !== null) {
            children.set(r.parent_rung_id, (children.get(r.parent_rung_id) ?? 0) + 1)
          }
        }
        const width = vectors.get(kept[0]?.id ?? "")?.length ?? 0
        const spans = Array.from({ length: width }, (_, i) => {
          const values = kept.map((r) => vectors.get(r.id)?.[i] ?? 0)
          return { lo: Math.min(...values), hi: Math.max(...values) }
        })
        const scored = kept.map((r) => {
          const fits = spans.map(({ lo, hi }, i) => (hi > lo ? ((vectors.get(r.id)?.[i] ?? 0) - lo) / (hi - lo) : 0.5))
          const spawned = children.get(r.id) ?? 0
          const fit = fits.reduce((a, b) => a + b, 0) / Math.max(1, fits.length)
          return {
            rung: r,
            spawned,
            onFrontier: front.has(r.id),
            score: (front.has(r.id) ? 1 : 0) + fit + input.exploration / Math.sqrt(1 + spawned),
          }
        })
        // Greedy pick: the best score first, then a penalty for every parent already taken from the same lane.
        const picked: Array<(typeof scored)[number]> = []
        const taken = new Map<string, number>()
        for (let n = 0; n < input.count; n++) {
          const pool = scored.filter((s) => !picked.includes(s))
          const best = pool.reduce<(typeof scored)[number] | undefined>((top, s) => {
            const adjusted = s.score - 0.5 * (taken.get(s.rung.lane) ?? 0)
            const topAdjusted = top === undefined ? -Infinity : top.score - 0.5 * (taken.get(top.rung.lane) ?? 0)
            return adjusted > topAdjusted ? s : top
          }, undefined)
          if (best === undefined) break
          picked.push(best)
          taken.set(best.rung.lane, (taken.get(best.rung.lane) ?? 0) + 1)
        }
        const sig = signals(climb.stall_count, climb.kept_since_holdout, climb.holdout_cadence, climb.kept_since_simplify)
        // Stalled searches rotate which lane leads, as the Wave 1 engine does.
        const offset = Math.trunc(climb.stall_count / 3) % LANES.length
        const rotated = [...LANES.slice(offset), ...LANES.slice(0, offset)]
        const attempts = (lane: string) => rungs.filter((r) => r.lane === lane && r.outcome !== "infra_error").length
        const leastTried = rotated.reduce((a, b) => (attempts(b) < attempts(a) ? b : a))
        return {
          climbId: climb.id,
          parents: picked.map((s) => ({
            rungId: s.rung.id,
            rungIndex: s.rung.rung_index,
            lane: s.rung.lane,
            devScore: s.rung.dev_score,
            onFrontier: s.onFrontier,
            childrenSpawned: s.spawned,
            score: round6(s.score),
          })),
          frontierSize: front.size,
          recommendedLane: sig.simplifyDue ? "simplification" : leastTried,
          ...sig,
        }
      })

      const holdout = Effect.fn("jstack.climb.holdout")(function* (input: {
        readonly climbId: string
        readonly rungId: string
        readonly devDelta: number
        readonly holdoutDelta: number
        readonly goodhartThreshold: number
        readonly criticVerdict: string
        readonly notes: string
      }) {
        if (!isVerdict(input.criticVerdict)) return yield* new InvalidInputError({ message: "critic_verdict must be pass or fail" })
        if (![input.devDelta, input.holdoutDelta, input.goodhartThreshold].every(finite) || input.goodhartThreshold < 0) {
          return yield* new InvalidInputError({ message: "deltas must be finite and goodhart_threshold must not be negative" })
        }
        const climb = yield* loadClimb(input.climbId)
        const onClimb = yield* store.all(
          decodeIds,
          "SELECT id FROM climb_rungs WHERE id = ? AND climb_id = ?",
          input.rungId,
          input.climbId,
        )
        if (onClimb.length === 0) {
          return yield* new NotFoundError({ entity: "rung", id: input.rungId, message: `no rung ${input.rungId} on climb ${input.climbId}` })
        }
        // Deltas are raw signed `new - baseline`; normalize so a positive gain is an improvement on either direction.
        const sign = climb.metric_direction === "maximize" ? 1 : -1
        const devGain = sign * input.devDelta
        const holdoutGain = sign * input.holdoutDelta
        const gap = devGain > 0 ? (devGain - holdoutGain) / Math.max(Math.abs(devGain), 1e-9) : 0
        const alert =
          input.criticVerdict === "fail" || (devGain > 0 && (holdoutGain <= 0 || gap > input.goodhartThreshold))
        const holdoutId = yield* store.newId
        const now = yield* store.stamp
        const status = alert && !FINISHED.includes(climb.status) ? "goodhart_alert" : climb.status
        yield* store.transact((tx) => {
          tx.exec(
            "INSERT INTO climb_holdouts (id, climb_id, rung_id, dev_delta, holdout_delta, goodhart_gap, goodhart_alert, critic_verdict, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            holdoutId,
            input.climbId,
            input.rungId,
            input.devDelta,
            input.holdoutDelta,
            gap,
            alert ? 1 : 0,
            input.criticVerdict,
            input.notes,
            now,
          )
          const reset: SqlValue[] = alert ? [status, now, input.climbId] : [now, input.climbId]
          tx.exec(
            alert
              ? "UPDATE climbs SET status = ?, updated_at = ? WHERE id = ?"
              : "UPDATE climbs SET kept_since_holdout = 0, updated_at = ? WHERE id = ?",
            ...reset,
          )
        })
        return { climbId: input.climbId, holdoutId, rungId: input.rungId, goodhartGap: gap, goodhartAlert: alert, status }
      })

      const resolveClimbId = Effect.fn("jstack.climb.resolve")(function* (climbId: string | undefined) {
        if (climbId !== undefined) return climbId
        const active = yield* store.all(
          decodeIds,
          "SELECT id FROM climbs WHERE status = 'active' ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        const newest = active[0] ?? (yield* store.all(decodeIds, "SELECT id FROM climbs ORDER BY created_at DESC, rowid DESC LIMIT 1"))[0]
        if (newest === undefined) return yield* new NotFoundError({ entity: "climb", id: "latest", message: "no climb yet" })
        return newest.id
      })

      const status = Effect.fn("jstack.climb.status")(function* (climbId?: string) {
        const climb = yield* loadClimb(yield* resolveClimbId(climbId))
        const rungs = yield* loadRungs(climb.id)
        const counted = rungs.filter((r) => r.outcome !== "infra_error")
        const t = tally(rungs)
        const { front, kept } = archiveOf(rungs, climb.metric_direction)
        const keptScores = kept.map((r) => r.dev_score)
        const best = climb.metric_direction === "maximize" ? Math.max(...keptScores) : Math.min(...keptScores)
        const first = counted[0]
        const holdouts = yield* store.all(
          decodeHoldouts,
          "SELECT rung_id, dev_delta, holdout_delta, goodhart_gap, goodhart_alert, critic_verdict, notes, created_at FROM climb_holdouts WHERE climb_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
          climb.id,
        )
        const latest = holdouts[0]
        return {
          climbId: climb.id,
          epicId: climb.epic_id,
          title: climb.title,
          mode: climb.mode,
          status: climb.status,
          metricName: climb.metric_name,
          metricDirection: climb.metric_direction,
          budgetRungs: climb.budget_rungs,
          rungsUsed: t.used,
          keptCount: t.kept,
          revertedCount: t.reverted,
          infraErrorCount: t.infraError,
          baselineScore: first === undefined ? null : first.dev_score - first.dev_delta,
          bestScore: keptScores.length === 0 ? null : best,
          ...signals(climb.stall_count, climb.kept_since_holdout, climb.holdout_cadence, climb.kept_since_simplify),
          frontierSize: front.size,
          laneStats: laneStatsOf(rungs),
          scores: counted.map((r) => r.dev_score),
          recentRungs: rungs
            .slice(-5)
            .reverse()
            .map((r) => ({
              rungId: r.id,
              rungIndex: r.rung_index,
              lane: r.lane,
              hypothesis: r.hypothesis,
              devScore: r.dev_score,
              devDelta: r.dev_delta,
              outcome: r.outcome,
              reason: r.reason,
            })),
          latestHoldout:
            latest === undefined
              ? null
              : {
                  rungId: latest.rung_id,
                  devDelta: latest.dev_delta,
                  holdoutDelta: latest.holdout_delta,
                  goodhartGap: latest.goodhart_gap,
                  goodhartAlert: latest.goodhart_alert === 1,
                  criticVerdict: latest.critic_verdict,
                  notes: latest.notes,
                  createdAt: latest.created_at,
                },
        }
      })

      return ClimbService.of({ start, record, select, holdout, status })
    }),
  )
}
