import {
  array,
  json,
  type MutationContext,
  number,
  object,
  type Operation,
  string,
  workflow,
  type WorkflowContext,
} from "apps"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { EpicStoppedError, InvalidInputError, NotFoundError, StoreError } from "./errors"
import type { requirements } from "./requirements"
import { StageView } from "./schema"
import { EpicStore } from "./store"

const Text = Schema.String
const Tag = <K extends string>(kind: K) => Schema.Literal(kind)

/** Every move an epic can make. Plain data, so a workflow can carry it as JSON. */
export const LifecycleEvent = Schema.Union([
  Schema.Struct({ kind: Tag("plan_published"), planUrl: Text }),
  Schema.Struct({ kind: Tag("council_round"), blockers: Schema.Number, revised: Schema.optional(Schema.Boolean) }),
  Schema.Struct({ kind: Tag("approve_plan") }),
  Schema.Struct({ kind: Tag("log_decision"), decision: Text, reason: Text, rejected: Text }),
  Schema.Struct({ kind: Tag("attempt_failed"), evidence: Text }),
  Schema.Struct({ kind: Tag("record_premise"), premise: Text }),
  Schema.Struct({ kind: Tag("hard_gate"), summary: Text, recommendation: Text }),
  Schema.Struct({ kind: Tag("blocked"), reason: Text }),
  Schema.Struct({ kind: Tag("wave_done") }),
  Schema.Struct({ kind: Tag("pause"), reason: Schema.optional(Text) }),
  Schema.Struct({ kind: Tag("resume"), note: Schema.optional(Text) }),
  Schema.Struct({ kind: Tag("abort"), reason: Schema.optional(Text) }),
])
export type LifecycleEvent = typeof LifecycleEvent.Type
const decodeEvent = Schema.decodeUnknownEffect(LifecycleEvent)

const Strings = Schema.Record(Schema.String, Schema.String)
const decodeStrings = Schema.decodeUnknownOption(Schema.fromJsonString(Strings))

const StateRow = Schema.Struct({
  rev: Schema.Number,
  stage: Schema.String,
  status: Schema.String,
  mode: Schema.String,
  paused: Schema.Number,
  aborted: Schema.Number,
  attempt_count: Schema.Number,
  premise: Schema.NullOr(Schema.String),
  wake_reason: Schema.NullOr(Schema.String),
  wake_payload: Schema.String,
  taste_round_id: Schema.NullOr(Schema.String),
})
const EventRow = Schema.Struct({ kind: Schema.String, payload: Schema.String })
const CountRow = Schema.Struct({ n: Schema.Number })
const decodeStates = Schema.decodeUnknownEffect(Schema.Array(StateRow))
const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(EventRow))
const decodeCounts = Schema.decodeUnknownEffect(Schema.Array(CountRow))

/** The mutable part of an epic. A transition maps one of these to the next. */
interface EpicState {
  readonly stage: string
  readonly status: string
  readonly paused: boolean
  readonly aborted: boolean
  readonly attempts: number
  readonly premise: string | null
  readonly wakeReason: string | null
  readonly wakePayload: Readonly<Record<string, string>>
  readonly tasteRoundId: string | null
}

/** What the transition may read besides the state. */
interface Facts {
  readonly mode: string
  readonly uiTasks: number
  readonly openTasks: number
  readonly totalTasks: number
  readonly planUrl: string | null
  /** Blocker counts of the council rounds since the last resume. */
  readonly rounds: ReadonlyArray<number>
  /** Failed attempts since the last recorded premise. */
  readonly failedSincePremise: number
}

interface Logged {
  readonly kind: string
  readonly payload: Readonly<Record<string, string>>
}

/** A refusal is plain data: the Effect shell turns it into a typed error. */
interface Step {
  readonly next?: EpicState
  readonly logs: ReadonlyArray<Logged>
  readonly refuse?: { readonly stopped: boolean; readonly message: string }
}

const refuse = (message: string, stopped = false): Step => ({ logs: [], refuse: { stopped, message } })
const move = (next: EpicState, ...logs: Array<Logged>): Step => ({ next, logs })
const blank = (value: string): boolean => value.trim() === ""

const afterPlan = (s: EpicState, f: Facts): string =>
  f.uiTasks > 0 && s.tasteRoundId === null ? "taste_pending" : "wave_running"

const wake = (s: EpicState, reason: string, payload: Record<string, string>): EpicState => ({
  ...s,
  wakeReason: reason,
  wakePayload: payload,
})

const MAX_ROUNDS = 3
const OPENS_WORK = new Set(["wave_running"])

/** Where a resume lands: a wake that parked the epic remembers its stage. */
const resumeStageOf = (s: EpicState): string =>
  s.stage === "needs_user" || s.stage === "blocked" ? (s.wakePayload["resumeStage"] ?? "wave_running") : s.stage

/** The whole state machine, with no I/O. Five wakes exist: plan_ready, taste_pick, needs_user, done, blocked. */
export const transition = (s: EpicState, f: Facts, e: LifecycleEvent): Step => {
  if (s.aborted) return refuse("epic was aborted", true)
  if (s.stage === "done") return refuse("epic is done", true)
  if (e.kind === "abort") {
    return move(
      {
        ...wake(s, "blocked", { reason: "aborted", note: e.reason ?? "" }),
        stage: "aborted",
        status: "aborted",
        paused: true,
        aborted: true,
      },
      { kind: "abort", payload: { reason: e.reason ?? "" } },
    )
  }
  if (e.kind === "pause") {
    return move(
      { ...wake(s, "blocked", { reason: "paused", note: e.reason ?? "", resumeStage: resumeStageOf(s) }), paused: true },
      { kind: "pause", payload: { reason: e.reason ?? "" } },
    )
  }
  if (e.kind === "resume") {
    return move(
      { ...s, stage: resumeStageOf(s), paused: false, wakeReason: null, wakePayload: {} },
      { kind: "resume", payload: { note: e.note ?? "" } },
    )
  }
  // One needs_user wake per gate: a repeat changes nothing, even though the first one paused the epic.
  if (e.kind === "hard_gate" && s.stage === "needs_user") return { next: s, logs: [] }
  if (s.paused) return refuse("epic is paused: resume it first", true)
  if (e.kind === "log_decision") {
    if (blank(e.decision) || blank(e.reason) || blank(e.rejected)) {
      return refuse("a decision needs its choice, its reason and the alternative it rejected")
    }
    return move(s, { kind: "decision", payload: { decision: e.decision, reason: e.reason, rejected: e.rejected } })
  }
  if (e.kind === "plan_published") {
    if (blank(e.planUrl)) return refuse("plan_published needs the plan url")
    const open = f.mode === "full_auto" ? ["planning", "council_pending"] : ["planning"]
    if (!open.includes(s.stage)) return refuse(`a plan cannot be published at stage ${s.stage}`)
    const logged = { kind: "plan_published", payload: { planUrl: e.planUrl } }
    // Default epics stop at the plan. Full auto goes on to the council gate without waking anyone.
    return f.mode === "full_auto"
      ? move({ ...s, stage: "council_pending" }, logged)
      : move({ ...wake(s, "plan_ready", { planUrl: e.planUrl }), stage: "plan_ready" }, logged)
  }
  if (e.kind === "council_round") {
    if (f.mode !== "full_auto") return refuse("the council gate is for full-auto epics only")
    if (s.stage !== "council_pending") return refuse(`no council review at stage ${s.stage}`)
    if (f.planUrl === null) return refuse("publish the plan before the council reviews it")
    const round = f.rounds.length + 1
    const previous = f.rounds.at(-1)
    if (previous !== undefined && previous > 0 && e.revised !== true) {
      return refuse("revise the plan before the next council round")
    }
    const logged = { kind: "council_round", payload: { blockers: String(e.blockers), round: String(round) } }
    if (e.blockers <= 0) return move({ ...s, stage: afterPlan(s, f) }, logged)
    if (round >= MAX_ROUNDS) {
      return move(
        {
          ...wake(s, "needs_user", {
            summary: `council still blocks the plan after ${round} rounds`,
            recommendation: "narrow the scope, then re-review",
            resumeStage: "council_pending",
          }),
          stage: "needs_user",
          paused: true,
        },
        logged,
      )
    }
    return move(s, logged)
  }
  if (e.kind === "approve_plan") {
    if (s.stage !== "plan_ready" && s.stage !== "planning") return refuse(`no plan to approve at stage ${s.stage}`)
    return move(
      { ...s, stage: afterPlan(s, f), wakeReason: null, wakePayload: {} },
      { kind: "approve_plan", payload: {} },
    )
  }
  if (e.kind === "attempt_failed") {
    if (!OPENS_WORK.has(s.stage)) return refuse(`no attempt runs at stage ${s.stage}`)
    const attempts = s.attempts + 1
    // Two failures in a row on one premise put the goal on trial: no next attempt before a new premise.
    const stage = f.failedSincePremise + 1 >= 2 ? "premise_check" : s.stage
    return move({ ...s, attempts, stage }, { kind: "attempt_failed", payload: { evidence: e.evidence, attempt: String(attempts) } })
  }
  if (e.kind === "record_premise") {
    if (s.stage !== "premise_check") return refuse(`no premise check at stage ${s.stage}`)
    if (blank(e.premise)) return refuse("the premise check needs text")
    return move({ ...s, premise: e.premise, stage: "wave_running" }, { kind: "premise", payload: { premise: e.premise } })
  }
  if (e.kind === "hard_gate") {
    if (blank(e.summary) || blank(e.recommendation)) return refuse("a hard gate needs a summary and a recommendation")
    return move(
      {
        ...wake(s, "needs_user", { summary: e.summary, recommendation: e.recommendation, resumeStage: resumeStageOf(s) }),
        stage: "needs_user",
        paused: true,
      },
      { kind: "hard_gate", payload: { summary: e.summary } },
    )
  }
  if (e.kind === "blocked") {
    if (blank(e.reason)) return refuse("blocked needs a reason")
    return move(
      { ...wake(s, "blocked", { reason: e.reason, resumeStage: resumeStageOf(s) }), stage: "blocked", paused: true },
      { kind: "blocked", payload: { reason: e.reason } },
    )
  }
  // wave_done
  if (!OPENS_WORK.has(s.stage)) return refuse(`no wave runs at stage ${s.stage}`)
  if (f.totalTasks === 0 || f.openTasks > 0) return refuse(`${f.openTasks} of ${f.totalTasks} tasks are still open`)
  return move(
    { ...wake(s, "done", { tasks: String(f.totalTasks) }), stage: "done", status: "done" },
    { kind: "done", payload: { tasks: String(f.totalTasks) } },
  )
}

const present = (epicId: string, s: EpicState, councilRounds: number): typeof StageView.Type => ({
  epicId,
  stage: s.stage,
  status: s.status,
  paused: s.paused,
  aborted: s.aborted,
  attemptCount: s.attempts,
  councilRounds,
  wakeReason: s.wakeReason,
  wakePayload: s.wakePayload,
})

export class EpicLifecycle extends Context.Service<
  EpicLifecycle,
  {
    /** Apply one event. `event` is untrusted JSON until it decodes. */
    readonly advance: (
      epicId: string,
      event: unknown,
    ) => Effect.Effect<typeof StageView.Type, InvalidInputError | NotFoundError | EpicStoppedError | StoreError>
    readonly view: (epicId: string) => Effect.Effect<typeof StageView.Type, NotFoundError | StoreError>
  }
>()("jstack/EpicLifecycle") {
  static layer: Layer.Layer<EpicLifecycle, never, EpicStore> = Layer.effect(
    EpicLifecycle,
    Effect.gen(function* () {
      const store = yield* EpicStore

      const load = Effect.fn("jstack.lifecycle.load")(function* (epicId: string) {
        const rows = yield* store.all(
          decodeStates,
          "SELECT rev, stage, status, mode, paused, aborted, attempt_count, premise, wake_reason, wake_payload, taste_round_id FROM epics WHERE id = ?",
          epicId,
        )
        const row = rows[0]
        if (row === undefined) {
          return yield* new NotFoundError({ entity: "epic", id: epicId, message: `no epic ${epicId}` })
        }
        const count = (query: string) =>
          store.all(decodeCounts, query, epicId).pipe(Effect.map((counts) => counts[0]?.n ?? 0))
        const events = yield* store.all(
          decodeEvents,
          "SELECT kind, payload FROM epic_events WHERE epic_id = ? AND kind IN ('council_round', 'plan_published', 'resume', 'attempt_failed', 'premise') ORDER BY rowid",
          epicId,
        )
        let planUrl: string | null = null
        let rounds: number[] = []
        let failedSincePremise = 0
        for (const event of events) {
          const payload = Option.getOrElse(decodeStrings(event.payload), () => ({}) as Record<string, string>)
          if (event.kind === "plan_published") planUrl = payload["planUrl"] ?? null
          else if (event.kind === "resume") rounds = []
          else if (event.kind === "attempt_failed") failedSincePremise += 1
          else if (event.kind === "premise") failedSincePremise = 0
          else rounds.push(Number(payload["blockers"] ?? "0"))
        }
        const state: EpicState = {
          stage: row.stage,
          status: row.status,
          paused: row.paused === 1,
          aborted: row.aborted === 1,
          attempts: row.attempt_count,
          premise: row.premise,
          wakeReason: row.wake_reason,
          wakePayload: Option.getOrElse(decodeStrings(row.wake_payload), () => ({}) as Record<string, string>),
          tasteRoundId: row.taste_round_id,
        }
        const facts: Facts = {
          mode: row.mode,
          uiTasks: yield* count("SELECT COUNT(*) AS n FROM tasks WHERE epic_id = ? AND surface = 'ui'"),
          openTasks: yield* count("SELECT COUNT(*) AS n FROM tasks WHERE epic_id = ? AND status NOT IN ('done', 'merged')"),
          totalTasks: yield* count("SELECT COUNT(*) AS n FROM tasks WHERE epic_id = ?"),
          planUrl,
          rounds,
          failedSincePremise,
        }
        return { state, facts, rev: row.rev }
      })

      const view = Effect.fn("jstack.lifecycle.view")(function* (epicId: string) {
        const { state, facts } = yield* load(epicId)
        return present(epicId, state, facts.rounds.length)
      })

      const advance = Effect.fn("jstack.lifecycle.advance")(function* (epicId: string, raw: unknown) {
        const event = yield* decodeEvent(raw).pipe(
          Effect.mapError(() => new InvalidInputError({ message: "event is not a known lifecycle event" })),
        )
        const { state, facts, rev } = yield* load(epicId)
        const step = transition(state, facts, event)
        if (step.refuse !== undefined) {
          return step.refuse.stopped
            ? yield* new EpicStoppedError({ epicId, message: step.refuse.message })
            : yield* new InvalidInputError({ message: step.refuse.message })
        }
        const next = step.next ?? state
        const now = yield* store.stamp
        const ids: string[] = []
        for (const _log of step.logs) ids.push(yield* store.newId)
        const applied = yield* store.transact((tx) => {
          // The guard is a compare-and-swap on the state this decision read.
          const saved = tx.exec(
            "UPDATE epics SET stage = ?, status = ?, paused = ?, aborted = ?, attempt_count = ?, premise = ?, wake_reason = ?, wake_payload = ?, taste_round_id = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ? AND stage = ? AND paused = ? AND aborted = ? AND attempt_count = ? RETURNING id",
            next.stage,
            next.status,
            next.paused ? 1 : 0,
            next.aborted ? 1 : 0,
            next.attempts,
            next.premise,
            next.wakeReason,
            JSON.stringify(next.wakePayload),
            next.tasteRoundId,
            now,
            epicId,
            rev,
            state.stage,
            state.paused ? 1 : 0,
            state.aborted ? 1 : 0,
            state.attempts,
          )
          if (saved.toArray().length !== 1) return false
          for (const [i, log] of step.logs.entries()) {
            tx.exec(
              "INSERT INTO epic_events (id, epic_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)",
              ids[i] ?? "",
              epicId,
              log.kind,
              JSON.stringify(log.payload),
              now,
            )
          }
          if (next.aborted && !state.aborted) {
            // An abort stops the runners: their leases end and their tasks reopen.
            tx.exec(
              "UPDATE task_leases SET status = 'released', released_at = ? WHERE status = 'active' AND task_id IN (SELECT id FROM tasks WHERE epic_id = ?)",
              now,
              epicId,
            )
            tx.exec("UPDATE tasks SET status = 'open', updated_at = ? WHERE epic_id = ? AND status = 'claimed'", now, epicId)
          }
          return true
        })
        if (!applied) return yield* new StoreError({ message: `epic ${epicId} moved while this step ran: retry` })
        const rounds = event.kind === "council_round" ? facts.rounds.length + 1 : facts.rounds.length
        return present(epicId, next, event.kind === "resume" ? 0 : rounds)
      })

      return EpicLifecycle.of({ advance, view })
    }),
  )
}

const WorkflowInput = object({
  epic_id: string(),
  events: array(json()),
})
const WorkflowOutput = object({
  epic_id: string(),
  stage: string(),
  wake_reason: string().optional(),
  applied: number(),
  error: string().optional(),
})

const decodeStage = Schema.decodeUnknownOption(StageView)

/** The step operation: a plain-JSON mutation that carries no approval, so a workflow may run it. */
export type AdvanceOperation = Operation<
  { readonly epic_id: string; readonly event: Schema.Json },
  { readonly ok: boolean; readonly value?: Schema.Json | undefined; readonly error?: { readonly tag: string; readonly message: string } | undefined },
  "mutation",
  MutationContext<typeof requirements>
>

/**
 * A durable run of lifecycle events. It stops at the first wake, because a wake hands the epic
 * to a person; it never throws, and a refusal ends the run with its message.
 */
export const epicLifecycleWorkflow = (advance: AdvanceOperation) =>
  workflow(
    {
      input: WorkflowInput,
      output: WorkflowOutput,
      description: "Apply lifecycle events to an epic one durable step at a time. Stops at the first wake.",
    },
    async (ctx: WorkflowContext<typeof requirements>, input) => {
      let applied = 0
      let stage = "unknown"
      let wakeReason: string | undefined
      for (const [i, event] of input.events.entries()) {
        const reply = await ctx.step.runMutation(`advance:${i}`, advance, {
          epic_id: input.epic_id,
          event,
        })
        const view = reply.ok ? decodeStage(reply.value) : Option.none()
        if (Option.isNone(view)) {
          return {
            epic_id: input.epic_id,
            stage,
            applied,
            error: reply.error?.message ?? "step returned no stage",
            ...(wakeReason === undefined ? {} : { wake_reason: wakeReason }),
          }
        }
        applied += 1
        stage = view.value.stage
        wakeReason = view.value.wakeReason ?? undefined
        if (wakeReason !== undefined || view.value.paused || view.value.aborted) break
      }
      return { epic_id: input.epic_id, stage, applied, ...(wakeReason === undefined ? {} : { wake_reason: wakeReason }) }
    },
  )
