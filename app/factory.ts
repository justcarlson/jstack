import { appCron, defineApp, mutation, query, router } from "apps"
import { always, never } from "apps/operations/approval"
import { Effect, Layer } from "effect"
import { PrBabysitter } from "./babysit"
import { ClimbService } from "./climb"
import { CouncilEngine } from "./council"
import { mergeWavePr } from "./merge"
import { lintPrBody } from "./lint-pr"
import { epicLifecycleWorkflow, EpicLifecycle } from "./epic-lifecycle"
import { HindsightService } from "./hindsight"
import { ProofVerifier } from "./proof"
import { PullHarness } from "./pull-harness"
import { type AppWrites, type Reads, requirements, type Writes } from "./requirements"
import { TasteFanout, tasteFanoutWorkflow } from "./taste-fanout"
import { EpicViews } from "./views"
import {
  AdvanceEpicInput,
  AdvancePrInput,
  BabysitResult,
  ClaimTaskInput,
  ClaimView,
  ClimbStatusInput,
  ClimbStatusResult,
  CompleteInput,
  CompleteTaskResult,
  CouncilResult,
  CouncilVerdict,
  DigestInput,
  DigestView,
  EmptyInput,
  EpicListResult,
  Envelope,
  GateResult,
  HoldoutResult,
  HeartbeatInput,
  InboxResult,
  LaunchTasteInput,
  LeaseListResult,
  LeaseView,
  LintPrInput,
  LintResult,
  ListLeasesInput,
  MergeGuardedInput,
  MergeResult,
  OptionalEpicInput,
  PickTasteInput,
  ProofResult,
  RecordCouncilInput,
  ReleaseInput,
  RecordRungInput,
  RecordRungResult,
  ReleaseResult,
  ReportResult,
  ResolveGateInput,
  RoundInput,
  RunCouncilInput,
  SelectFrontierInput,
  SelectFrontierResult,
  StageView,
  StartClimbInput,
  StartClimbResult,
  StartEpicInput,
  StartEpicResult,
  StatusResult,
  SteerInput,
  SteerResult,
  SubmitProofInput,
  TasteRoundView,
  TriggerHoldoutInput,
  WaveListResult,
  WatchPrInput,
  WatchResult,
} from "./schema"
import { HumanGateRequiredError, InvalidInputError } from "./errors"
import { verifyHumanOperator } from "./human-gate"
import { Schema } from "effect"
import { liveLayer, runJson, type JstackServices } from "./shell"
import { type ExecutorCtx, EpicStore } from "./store"

export interface JstackOptions {
  /** GitHub API root. Tests point it at a fake. */
  readonly githubApi: string
  /** Base URL of an OpenAI-compatible gateway the council calls. */
  readonly modelBase: string
  /** When set, `advance_pr` demands a valid `X-Hub-Signature-256`. When unset, it asks approval. */
  readonly webhookSecret?: string
}

const decodeVerdictInput = Schema.decodeUnknownEffect(CouncilVerdict)

export const createJstackApp = (options: JstackOptions) => {
  const bind = (ctx: Reads | Writes | AppWrites): { ctx: ExecutorCtx; layer: Layer.Layer<JstackServices> } => {
    const account = ctx.app.accounts.github
    const plain: ExecutorCtx = {
      sql: ctx.sql,
      fetch: ctx.fetch,
      signal: ctx.signal,
      accounts: { github: { token: account.fields.token } },
    }
    return { ctx: plain, layer: liveLayer(plain, options) }
  }

  const reads = <A, I, E extends { readonly _tag: string; readonly message: string }>(
    ctx: Reads,
    codec: Schema.Codec<A, I>,
    effect: Effect.Effect<A, E, JstackServices>,
  ) => runJson(codec, effect, bind(ctx).layer, ctx.signal)
  const writes = <A, I, E extends { readonly _tag: string; readonly message: string }>(
    ctx: Writes | AppWrites,
    codec: Schema.Codec<A, I>,
    effect: Effect.Effect<A, E, JstackServices>,
  ) => runJson(codec, effect, bind(ctx).layer, ctx.signal)

  const startEpic = mutation(
    { input: StartEpicInput, output: Envelope, description: "Create an epic with one wave of tasks. Refuses overlapping file scopes. Mode default stops at a plan; full_auto goes to the council gate." },
    (ctx: Writes, input) =>
      writes(
        ctx,
        StartEpicResult,
        Effect.gen(function* () {
          const store = yield* EpicStore
          if (input.mode !== "default" && input.mode !== "full_auto") {
            return yield* new InvalidInputError({ message: "mode must be default or full_auto" })
          }
          const mode = input.mode
          if (input.tasks.some((task) => task.surface !== "ui" && task.surface !== "backend")) {
            return yield* new InvalidInputError({ message: "surface must be ui or backend" })
          }
          return yield* store.createEpic({
            title: input.title,
            goal: input.goal,
            mode,
            tasks: input.tasks.map((task) => ({
              title: task.title,
              fileScope: task.file_scope,
              surface: task.surface === "ui" ? "ui" : "backend",
            })),
          })
        }),
      ),
  )

  const steer = mutation(
    { input: SteerInput, output: Envelope, description: "Record a steering decision. A stale expected_rev is refused." },
    (ctx: Writes, input) =>
      writes(
        ctx,
        SteerResult,
        Effect.flatMap(EpicStore, (store) => store.steer(input.epic_id, input.expected_rev, input.note)),
      ),
  )

  const epicStatus = query(
    {
      input: OptionalEpicInput,
      output: Envelope,
      description: "Show an epic with its stage, tasks, open decisions and recent steer notes. Omit epic_id for the newest active epic.",
    },
    (ctx: Reads, input) =>
      reads(
        ctx,
        StatusResult,
        Effect.gen(function* () {
          const store = yield* EpicStore
          const epicId = input.epic_id ?? (yield* store.latestActiveEpic)
          return yield* store.epicStatus(epicId)
        }),
      ),
  )

  const inbox = query(
    { input: EmptyInput, output: Envelope, description: "List the decisions waiting for a human." },
    (ctx: Reads) =>
      reads(
        ctx,
        InboxResult,
        Effect.flatMap(EpicStore, (store) => Effect.map(store.inbox, (items) => ({ items }))),
      ),
  )

  const report = query(
    {
      input: EmptyInput,
      output: Envelope,
      description: "Count epics, tasks, findings and proofs, plus live leases, top finding categories and the latest digest.",
    },
    (ctx: Reads) => reads(ctx, ReportResult, Effect.flatMap(HindsightService, (hindsight) => hindsight.report)),
  )

  const lintPr = query(
    { input: LintPrInput, output: Envelope, description: "Check a PR body against the pr skill shape." },
    (ctx: Reads, input) =>
      reads(
        ctx,
        LintResult,
        Effect.sync(() => {
          const problems = lintPrBody(input.body)
          return { ok: problems.length === 0, problems }
        }),
      ),
  )

  const runCouncil = mutation(
    {
      input: RunCouncilInput,
      output: Envelope,
      description: "Ask a reviewer from another model family to review a diff. Findings land in the ledger.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        CouncilResult,
        Effect.flatMap(CouncilEngine, (engine) =>
          engine.run({
            taskId: input.task_id,
            authorModel: input.author_model,
            reviewerModel: input.reviewer_model,
            round: input.round,
            diff: input.diff,
          }),
        ),
      ),
  )

  const recordCouncil = mutation(
    {
      input: RecordCouncilInput,
      output: Envelope,
      description: "Record a council verdict that a reviewer produced outside this app.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        CouncilResult,
        Effect.gen(function* () {
          const store = yield* EpicStore
          const verdict = yield* decodeVerdictInput(input.verdict).pipe(
            Effect.mapError(() => new InvalidInputError({ message: "verdict must be { summary, findings }" })),
          )
          const recorded = yield* store.appendLedger(input.task_id, input.reviewer, input.round, verdict.findings)
          return { verdict, recorded }
        }),
      ),
  )

  const watchPr = mutation(
    { input: WatchPrInput, output: Envelope, description: "Watch a PR and open its merge gate." },
    (ctx: Writes, input) =>
      writes(
        ctx,
        WatchResult,
        Effect.flatMap(PrBabysitter, (babysitter) =>
          babysitter.watch({
            repo: input.repo,
            prNumber: input.pr_number,
            taskId: input.task_id,
            headSha: input.head_sha,
          }),
        ),
      ),
  )

  const advancePr = mutation(
    {
      input: AdvancePrInput,
      output: Envelope,
      description: "Apply one GitHub webhook event to a watched PR.",
      approval: options.webhookSecret === undefined ? always() : never(),
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        BabysitResult,
        Effect.flatMap(PrBabysitter, (babysitter) =>
          options.webhookSecret === undefined
            ? babysitter.advance(input.event, input.body)
            : babysitter.ingest({
                event: input.event,
                body: input.body,
                signature: input.signature,
                secret: options.webhookSecret,
              }),
        ),
      ),
  )

  const submitProof = mutation(
    {
      input: SubmitProofInput,
      output: Envelope,
      description: "Record the exit code of proof-pack verify for one head SHA.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        ProofResult,
        Effect.flatMap(ProofVerifier, (verifier) =>
          verifier.submit({
            taskId: input.task_id,
            headSha: input.head_sha,
            verifyExitCode: input.verify_exit_code,
            level: input.level,
            summary: input.summary,
          }),
        ),
      ),
  )

  const completeTask = mutation(
    {
      input: CompleteInput,
      output: Envelope,
      description:
        "Mark a task done. Needs a verified proof for exactly this head SHA. A leased task needs the runner_id that holds the lease.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        CompleteTaskResult,
        Effect.flatMap(PullHarness, (harness) =>
          harness.complete({ taskId: input.task_id, headSha: input.head_sha, runnerId: input.runner_id }),
        ),
      ),
  )

  /**
   * A gate is cleared by a signed-in human only. The caller's personal operator tokens are hashed
   * and compared with the app account `gateVerifier`; anyone else is denied, and a call that still
   * reaches the handler (such as an approval a host left pending before this check existed) is refused there.
   */
  const makeResolveGate = (verifiedHuman: boolean) =>
    mutation(
      {
        input: ResolveGateInput,
        output: Envelope,
        description: "A human clears or denies a gate.",
        approval: () => (verifiedHuman ? "approved" : "denied"),
      },
      (ctx: Writes, input) =>
        writes(
          ctx,
          GateResult,
          Effect.gen(function* () {
            if (!verifiedHuman) {
              return yield* new HumanGateRequiredError({
                decisionId: input.decision_id,
                message: "Only a signed-in human operator can clear or deny a gate.",
              })
            }
            const store = yield* EpicStore
            if (input.outcome !== "cleared" && input.outcome !== "denied") {
              return yield* new InvalidInputError({ message: "outcome must be cleared or denied" })
            }
            return yield* store.resolveGate(input.decision_id, input.outcome, input.note)
          }),
        ),
    )

  const mergeGuarded = mutation(
    {
      input: MergeGuardedInput,
      output: Envelope,
      description: "Squash-merge a PR. Needs a verified proof for the live head and a cleared gate.",
      approval: always(),
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        MergeResult,
        mergeWavePr({
          repo: input.repo,
          prNumber: input.pr_number,
          taskId: input.task_id,
          decisionId: input.decision_id,
        }),
      ),
  )

  const advanceEpic = mutation(
    {
      input: AdvanceEpicInput,
      output: Envelope,
      description:
        "Apply one lifecycle event (plan_published, council_round, approve_plan, log_decision, attempt_failed, record_premise, hard_gate, blocked, wave_done, pause, resume, abort). Returns the new stage.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        StageView,
        Effect.flatMap(EpicLifecycle, (lifecycle) => lifecycle.advance(input.epic_id, input.event)),
      ),
  )

  const launchTasteShowcase = mutation(
    {
      input: LaunchTasteInput,
      output: Envelope,
      description:
        "Fan a UI brief out across at least two model families, verify each variant at 390x844 and 1280x900, and wake the human to pick blind.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        TasteRoundView,
        Effect.flatMap(TasteFanout, (fanout) =>
          fanout.launch({ epicId: input.epic_id, brief: input.brief, models: input.models, count: input.count }),
        ),
      ),
  )

  const pickTaste = mutation(
    {
      input: PickTasteInput,
      output: Envelope,
      description: "Pick one variant by blind key. The families are revealed and the epic opens its wave.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        TasteRoundView,
        Effect.flatMap(TasteFanout, (fanout) =>
          fanout.pick({
            epicId: input.epic_id,
            roundId: input.round_id,
            variantKey: input.variant_key,
            steer: input.steer,
          }),
        ),
      ),
  )

  const getTasteRound = query(
    {
      input: RoundInput,
      output: Envelope,
      description: "Read a taste round. Model families stay hidden until a variant is picked.",
    },
    (ctx: Reads, input) =>
      reads(
        ctx,
        TasteRoundView,
        Effect.flatMap(TasteFanout, (fanout) => fanout.round(input.epic_id, input.round_id)),
      ),
  )

  const listEpics = query(
    { input: EmptyInput, output: Envelope, description: "List epics, newest first, with their stage and task counts." },
    (ctx: Reads) => reads(ctx, EpicListResult, Effect.flatMap(EpicViews, (views) => views.epics)),
  )

  const listWaves = query(
    {
      input: OptionalEpicInput,
      output: Envelope,
      description: "List the waves of an epic with their tasks. Omit epic_id for the newest active epic.",
    },
    (ctx: Reads, input) =>
      reads(ctx, WaveListResult, Effect.flatMap(EpicViews, (views) => views.waves(input.epic_id))),
  )

  const claimTask = mutation(
    {
      input: ClaimTaskInput,
      output: Envelope,
      description:
        "A runner pulls one open task under a lease. Refuses an overlapping file scope and a paused or aborted epic.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        ClaimView,
        Effect.flatMap(PullHarness, (harness) =>
          harness.claim({
            taskId: input.task_id,
            runnerId: input.runner_id,
            harness: input.harness,
            ttlSeconds: input.ttl_seconds,
          }),
        ),
      ),
  )

  const heartbeatLease = mutation(
    {
      input: HeartbeatInput,
      output: Envelope,
      description: "Extend a live lease. An expired lease is refused: claim the task again.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        LeaseView,
        Effect.flatMap(PullHarness, (harness) =>
          harness.heartbeat({ leaseId: input.lease_id, runnerId: input.runner_id, ttlSeconds: input.ttl_seconds }),
        ),
      ),
  )

  const releaseLease = mutation(
    { input: ReleaseInput, output: Envelope, description: "Give a task back. The task opens for another runner." },
    (ctx: Writes, input) =>
      writes(
        ctx,
        ReleaseResult,
        Effect.flatMap(PullHarness, (harness) => harness.release({ leaseId: input.lease_id, runnerId: input.runner_id })),
      ),
  )

  const listLeases = query(
    { input: ListLeasesInput, output: Envelope, description: "List leases, newest first. Expired ones are flagged." },
    (ctx: Reads, input) =>
      reads(
        ctx,
        LeaseListResult,
        Effect.flatMap(PullHarness, (harness) =>
          Effect.map(harness.list(input.epic_id), (leases) => ({ leases })),
        ),
      ),
  )

  // No approval wrapper: the nightly schedule has no human to approve it.
  const recordHindsightDigest = mutation(
    {
      input: DigestInput,
      output: Envelope,
      description: "Record one digest of the last N days. One per UTC day; a repeat returns the stored digest.",
    },
    (ctx: AppWrites, input) =>
      writes(
        ctx,
        DigestView,
        Effect.flatMap(HindsightService, (hindsight) => hindsight.recordDigest(input.window_days)),
      ),
  )

  const startClimb = mutation(
    {
      input: StartClimbInput,
      output: Envelope,
      description:
        "Open a hill climb against one locked metric. Mode is ratchet, pareto_island (default) or two_timescale; budget_rungs caps the kept and reverted rungs.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        StartClimbResult,
        Effect.flatMap(ClimbService, (climbs) =>
          climbs.start({
            title: input.title,
            charterHash: input.charter_hash,
            goal: input.goal,
            metricName: input.metric_name,
            metricDirection: input.metric_direction,
            mode: input.mode,
            budgetRungs: input.budget_rungs,
            holdoutCadence: input.holdout_cadence,
            epicId: input.epic_id,
          }),
        ),
      ),
  )

  const recordRung = mutation(
    {
      input: RecordRungInput,
      output: Envelope,
      description:
        "Record one rung as kept, reverted or infra_error. Returns stall level, holdout and simplify flags, and budgetExceeded. infra_error never counts. A stopped climb refuses rungs.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        RecordRungResult,
        Effect.flatMap(ClimbService, (climbs) =>
          climbs.record({
            climbId: input.climb_id,
            lane: input.lane,
            hypothesis: input.hypothesis,
            devScore: input.dev_score,
            devDelta: input.dev_delta,
            outcome: input.outcome,
            parentRungId: input.parent_rung_id,
            commitSha: input.commit_sha,
            secondaryMetrics: input.secondary_metrics,
            complexityDelta: input.complexity_delta,
            reason: input.reason,
          }),
        ),
      ),
  )

  const selectFrontier = query(
    {
      input: SelectFrontierInput,
      output: Envelope,
      description:
        "Pick diverse parents from the Pareto frontier of kept rungs and recommend the next lane. Also reports stall, holdout and simplify state.",
    },
    (ctx: Reads, input) =>
      reads(
        ctx,
        SelectFrontierResult,
        Effect.flatMap(ClimbService, (climbs) =>
          climbs.select({ climbId: input.climb_id, count: input.count, exploration: input.exploration }),
        ),
      ),
  )

  const triggerHoldout = mutation(
    {
      input: TriggerHoldoutInput,
      output: Envelope,
      description:
        "Record a sealed-holdout check for one rung. A wide dev-vs-holdout gap or a failing critic halts the climb with goodhart_alert; a clean check resets the holdout counter.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        HoldoutResult,
        Effect.flatMap(ClimbService, (climbs) =>
          climbs.holdout({
            climbId: input.climb_id,
            rungId: input.rung_id,
            devDelta: input.dev_delta,
            holdoutDelta: input.holdout_delta,
            goodhartThreshold: input.goodhart_threshold,
            criticVerdict: input.critic_verdict,
            notes: input.notes,
          }),
        ),
      ),
  )

  const climbStatus = query(
    {
      input: ClimbStatusInput,
      output: Envelope,
      description:
        "Full snapshot of a climb: score trail, budget, stall, holdout, frontier size and per-lane stats. Omit climb_id for the newest active climb.",
    },
    (ctx: Reads, input) =>
      reads(
        ctx,
        ClimbStatusResult,
        Effect.flatMap(ClimbService, (climbs) => climbs.status(input.climb_id)),
      ),
  )

  return defineApp(requirements, async (ctx) => {
    // App-scope work (a schedule, a webhook) has no caller, so `user` can be absent.
    const verifiedHuman = await verifyHumanOperator(
      (ctx.user?.accounts.humanOperator ?? []).map((a) => a.fields.token),
      ctx.app.accounts.gateVerifier.fields.token,
    )
    return {
      tools: router({
        start_epic: startEpic,
        steer,
        status: epicStatus,
        inbox,
        hindsight_report: report,
        lint_pr: lintPr,
        run_council: runCouncil,
        record_council: recordCouncil,
        watch_pr: watchPr,
        advance_pr: advancePr,
        submit_proof: submitProof,
        complete_task: completeTask,
        resolve_gate: makeResolveGate(verifiedHuman),
        merge_guarded: mergeGuarded,
        advance_epic: advanceEpic,
        launch_taste_showcase: launchTasteShowcase,
        pick_taste: pickTaste,
        get_taste_round: getTasteRound,
        list_epics: listEpics,
        list_waves: listWaves,
        claim_task: claimTask,
        heartbeat_lease: heartbeatLease,
        release_lease: releaseLease,
        list_leases: listLeases,
        record_hindsight_digest: recordHindsightDigest,
        start_climb: startClimb,
        record_rung: recordRung,
        select_frontier: selectFrontier,
        trigger_holdout: triggerHoldout,
        climb_status: climbStatus,
      }),
      workflows: {
        epic_lifecycle: epicLifecycleWorkflow(advanceEpic),
        taste_fanout: tasteFanoutWorkflow(launchTasteShowcase),
      },
      schedules: {
        hindsight_digest: appCron({ expression: "15 4 * * *", timezone: "UTC" }, recordHindsightDigest, { window_days: 7 }),
      },
    }
  })
}
