import { Context, Effect, Layer, Ref, Schema } from "effect"
import {
  type ClimbStatusView,
  type EpicOption,
  type EpicSummary,
  type GateItem,
  type GateOutcome,
  type HindsightView,
  type LeaseView,
  type SteerNote,
  type TasteRoundView,
  type WaveView,
} from "./logic/types"

/** The one failure a page ever sees. The transport's own errors never cross it. */
export class ClientError extends Schema.TaggedError<ClientError>()("ClientError", {
  message: Schema.String,
}) {}

export interface PickTasteInput {
  readonly epicId: string
  readonly roundId: string
  readonly variantKey: string
  readonly steer: string
}

export interface ResolveGateInput {
  readonly id: string
  readonly outcome: GateOutcome
  readonly note: string
}

export interface SteerInput {
  readonly epicId: string
  readonly rev: number
  readonly note: string
}

/** What the server answers to a steer: the epic and its new rev. */
export interface SteerAck {
  readonly epicId: string
  readonly rev: number
}

/**
 * Everything the pages read and write, in view types. Logic modules depend on
 * this tag alone, so the browser, the terminal and the tests share them and
 * swap only the Layer.
 */
export class ExecutorAppClient extends Context.Service<
  ExecutorAppClient,
  {
    /** The newest active epic, or null when there is none. */
    readonly epic: Effect.Effect<EpicSummary | null, ClientError>
    /** Epics a human can act on, newest first: not done, or still holding a pending gate. */
    readonly epics: Effect.Effect<ReadonlyArray<EpicOption>, ClientError>
    /** One epic by id, or null when the server does not know it. */
    readonly epicStatus: (epicId: string) => Effect.Effect<EpicSummary | null, ClientError>
    readonly inbox: Effect.Effect<ReadonlyArray<GateItem>, ClientError>
    readonly tasteRound: (epicId: string) => Effect.Effect<TasteRoundView | null, ClientError>
    readonly waves: (epicId: string) => Effect.Effect<ReadonlyArray<WaveView>, ClientError>
    readonly leases: Effect.Effect<ReadonlyArray<LeaseView>, ClientError>
    readonly hindsight: Effect.Effect<ReadonlyArray<HindsightView>, ClientError>
    /** One climb, or the newest active one when `climbId` is omitted. Null when there is none. */
    readonly climbStatus: (climbId?: string) => Effect.Effect<ClimbStatusView | null, ClientError>
    readonly resolveGate: (input: ResolveGateInput) => Effect.Effect<void, ClientError>
    readonly pickTaste: (input: PickTasteInput) => Effect.Effect<TasteRoundView, ClientError>
    readonly steer: (input: SteerInput) => Effect.Effect<SteerAck, ClientError>
  }
>()("jstack/ui/ExecutorAppClient") {}


/* ------------------------------------------------------------------ demo */

interface DemoState {
  readonly stage: string
  readonly rev: number
  readonly notes: ReadonlyArray<SteerNote>
  readonly gates: ReadonlyArray<GateItem>
  readonly round: TasteRoundView
  readonly picked: boolean
}

const FAMILIES = ["Gemini", "Claude", "Qwen", "GPT"] as const
const DIRECTIONS = ["Stacked cards", "Dense list", "Split pane", "Timeline rail"] as const
// A fixed shuffle, so a screenshot is the same every run and no slot names a model.
const SLOT_ORDER = [2, 0, 3, 1] as const

const demoRound = (picked: string | null): TasteRoundView => ({
  roundId: "round-1",
  epicId: "epic-demo",
  round: 1,
  status: picked === null ? "open" : "picked",
  brief: "A quiet inbox that asks for one decision at a time.",
  pickedKey: picked,
  cards: SLOT_ORDER.map((slot, i) => {
    const key = `v${String(i + 1).padStart(2, "0")}`
    return {
      key,
      direction: DIRECTIONS[i] ?? "",
      verified: true,
      chosen: picked === key,
      family: picked === null ? null : (FAMILIES[slot] ?? null),
      preview: "",
    }
  }),
})

const demoEpic = (s: DemoState): EpicSummary => ({
  epicId: "epic-demo",
  title: "Soft Linen console",
  status: "active",
  stage: s.stage,
  mode: "full_auto",
  rev: s.rev,
  tasksDone: s.stage === "wave_running" ? 4 : 3,
  tasksTotal: 8,
  pendingDecisions: s.gates.length,
  notes: s.notes,
})

const demoWaves = (): ReadonlyArray<WaveView> => [
  {
    waveId: "wave-0",
    ordinal: 0,
    status: "done",
    tasks: [
      { id: "t-1", title: "Schema and store", status: "done" },
      { id: "t-2", title: "Gate flow", status: "done" },
    ],
    council: { approved: 2, total: 2 },
    ledger: [
      { id: "f-1", reviewer: "reviewer-a", round: 1, severity: "should", decision: "accepted", text: "Lock the controls while a write runs." },
      { id: "f-2", reviewer: "reviewer-b", round: 1, severity: "should", decision: "accepted", text: "Settle on the webhook, not the reply." },
      { id: "f-3", reviewer: "reviewer-a", round: 1, severity: "minor", decision: "declined", text: "Rename a helper." },
      { id: "f-4", reviewer: "reviewer-b", round: 2, severity: "blocker", decision: "accepted", text: "A stale rev must be refused." },
      { id: "f-5", reviewer: "reviewer-a", round: 2, severity: "should", decision: "deferred", text: "Add a replay of old gates." },
    ],
    proof: { state: "verified", proven: "a91c3e2", head: "a91c3e2" },
  },
  {
    waveId: "wave-1",
    ordinal: 1,
    status: "running",
    tasks: [
      { id: "t-3", title: "Taste showcase", status: "done" },
      { id: "t-4", title: "Pull-mode runners", status: "running" },
    ],
    council: { approved: 1, total: 2 },
    ledger: [{ id: "f-6", reviewer: "reviewer-b", round: 1, severity: "should", decision: "open", text: "Heartbeat before the lease ends." }],
    proof: { state: "blocked", proven: "7be40d1", head: "c2d9f08" },
  },
  {
    waveId: "wave-2",
    ordinal: 2,
    status: "queued",
    tasks: [{ id: "t-5", title: "Hindsight digest", status: "queued" }],
    council: null,
    ledger: [],
    proof: null,
  },
]

const demoLeases = (): ReadonlyArray<LeaseView> => [
  { leaseId: "l-1", runnerId: "runner-primary", harness: "generic", taskId: "t-4", status: "active", expiresAt: "in 12 min", expired: false, note: "heartbeat 4s ago" },
  { leaseId: "l-2", runnerId: "runner-secondary", harness: "generic", taskId: "t-5", status: "active", expiresAt: "in 9 min", expired: false, note: "heartbeat 11s ago" },
  { leaseId: "l-3", runnerId: "laptop-node", harness: "generic", taskId: "t-6", status: "released", expiresAt: "asleep", expired: true, note: "asleep, skipped in 2.5s" },
  { leaseId: "l-4", runnerId: "pull-worker", harness: "generic", taskId: "t-7", status: "active", expiresAt: "in 14 min", expired: false, note: "claimed a task" },
]

const demoHindsight = (): ReadonlyArray<HindsightView> => [
  {
    digestId: "d-1",
    createdAt: "last night",
    title: "Nightly digest",
    summary: "Most findings came from tests that read source text instead of behavior.",
    categories: [
      { category: "tests", count: 6 },
      { category: "security", count: 2 },
    ],
  },
  {
    digestId: "d-2",
    createdAt: "two nights ago",
    title: "Runner pulse",
    summary: "Pull mode kept every lease alive; one sleeping node was skipped in 2.5s.",
    categories: [{ category: "runners", count: 3 }],
  },
]

const demoClimb = (): ClimbStatusView => ({
  climbId: "climb-demo",
  title: "Cut cold-start latency",
  mode: "pareto_island",
  status: "active",
  metricName: "p95 cold start (ms)",
  metricDirection: "minimize",
  budgetRungs: 24,
  rungsUsed: 11,
  baselineScore: 820,
  bestScore: 540,
  stallCount: 3,
  stallLevel: "L1",
  holdoutDue: false,
  simplifyDue: false,
  frontierSize: 3,
  scores: [820, 790, 800, 710, 690, 705, 640, 610, 615, 580, 540],
  lanes: [
    { lane: "structural", total: 4, kept: 2, reverted: 2, infraError: 0, keepRate: 0.5 },
    { lane: "systems", total: 4, kept: 3, reverted: 1, infraError: 0, keepRate: 0.75 },
    { lane: "simplification", total: 2, kept: 1, reverted: 1, infraError: 0, keepRate: 0.5 },
    { lane: "crossover", total: 2, kept: 0, reverted: 1, infraError: 1, keepRate: 0 },
  ],
  recent: [
    { rungId: "r-11", rungIndex: 12, lane: "systems", hypothesis: "Pool the warm sockets.", devScore: 540, outcome: "kept" },
    { rungId: "r-10", rungIndex: 11, lane: "crossover", hypothesis: "Merge the lazy-load and pool plans.", devScore: 615, outcome: "reverted" },
  ],
})

const initialDemo = (): DemoState => ({
  stage: "taste_pick",
  rev: 7,
  notes: [],
  gates: [
    {
      id: "gate-1",
      kind: "hard_gate",
      epicId: "epic-demo",
      taskId: "t-2",
      title: "Update production OAuth redirect URI to /v2/callback",
      note: "The new callback ships with this wave. Approve once the old one is retired.",
    },
  ],
  round: demoRound(null),
  picked: false,
})

/**
 * A fixed in-memory app for a standalone preview, a screenshot and the tests.
 * A write answers after `latencyMillis`, so a double click has time to happen.
 */
export const DemoExecutorAppClient = (latencyMillis = 0): Layer.Layer<ExecutorAppClient> =>
  Layer.effect(
    ExecutorAppClient,
    Effect.gen(function* () {
      const state = yield* Ref.make(initialDemo())
      const pause = latencyMillis > 0 ? Effect.sleep(`${latencyMillis} millis`) : Effect.void
      return ExecutorAppClient.of({
        epic: Ref.get(state).pipe(Effect.map(demoEpic)),
        epics: Ref.get(state).pipe(Effect.map((s) => [{ epicId: "epic-demo", title: demoEpic(s).title, status: "active", stage: s.stage }])),
        epicStatus: (epicId) => Ref.get(state).pipe(Effect.map((s) => (epicId === "epic-demo" ? demoEpic(s) : null))),
        inbox: Ref.get(state).pipe(Effect.map((s) => s.gates)),
        tasteRound: () => Ref.get(state).pipe(Effect.map((s) => s.round)),
        waves: () => Effect.succeed(demoWaves()),
        leases: Effect.succeed(demoLeases()),
        hindsight: Effect.succeed(demoHindsight()),
        climbStatus: () => Effect.succeed(demoClimb()),
        resolveGate: ({ id }) =>
          pause.pipe(Effect.andThen(Ref.update(state, (s) => ({ ...s, gates: s.gates.filter((g) => g.id !== id) })))),
        pickTaste: ({ variantKey }) =>
          pause.pipe(
            Effect.andThen(
              Ref.updateAndGet(state, (s) => ({ ...s, stage: "wave_running", picked: true, round: demoRound(variantKey) })),
            ),
            Effect.map((s) => s.round),
          ),
        steer: ({ note }) =>
          pause.pipe(
            Effect.andThen(
              Ref.updateAndGet(state, (s) => ({
                ...s,
                rev: s.rev + 1,
                notes: [{ id: `n-${s.rev + 1}`, note, createdAt: "just now" }, ...s.notes].slice(0, 20),
              })),
            ),
            Effect.map((s) => ({ epicId: "epic-demo", rev: s.rev })),
          ),
      })
    }),
  )
