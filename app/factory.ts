import { defineApp, mutation, object, query, router, string, withApprovals } from "apps"
import { never } from "apps/operations/approval"
import { Duration, Effect, Layer, Schema } from "effect"
import { PrBabysitter } from "./babysit"
import { ClimbService } from "./climb"
import { EpicLifecycle, epicLifecycleWorkflow } from "./epic-lifecycle"
import { InvalidInputError } from "./errors"
import { verifyGithubSignature } from "./github"
import { lintPrBody } from "./lint-pr"
import { ingestAndMerge, mergeGuarded as mergeGuardedFlow } from "./merge"
import type { ModelClient } from "./model-client"
import { makePolicy, type RepoRule } from "./policy"
import { type ProofFile, ProofVerifier } from "./proof"
import { type AppWrites, type Hook, type Reads, requirements, type Writes } from "./requirements"
import {
  AdvanceEpicInput,
  ClimbStatusInput,
  ClimbStatusResult,
  Envelope,
  HoldoutResult,
  LaunchTasteInput,
  LintPrInput,
  LintResult,
  MergeGuardedInput,
  MergeOutcome,
  PickTasteInput,
  ProofResult,
  RecordRungInput,
  RecordRungResult,
  SelectFrontierInput,
  SelectFrontierResult,
  StageView,
  StartClimbInput,
  StartClimbResult,
  StartEpicInput,
  StartEpicResult,
  StatusInput,
  StatusResult,
  SteerInput,
  SteerResult,
  SubmitProofInput,
  TasteRoundView,
  TriggerHoldoutInput,
  WebhookResult,
} from "./schema"
import { liveLayer, runJson, type JstackServices } from "./shell"
import { type EpicThreads, type ExecutorCtx, EpicStore, type TokenCache } from "./store"
import { TasteFanout, tasteFanoutWorkflow } from "./taste-fanout"
import { statusView } from "./status"

/** What a model-client builder may read. A fleet overlay with an extra account narrows it itself. */
export interface ModelContext {
  readonly fetch: ExecutorCtx["fetch"]
  readonly signal: AbortSignal
  readonly app: { readonly accounts: Readonly<Record<string, unknown>> }
}

export interface JstackOptions {
  /** GitHub API root. Tests point it at a fake. */
  readonly githubApi: string
  /** Base URL of an OpenAI-compatible gateway the taste showcase calls. */
  readonly modelBase: string
  /** The GitHub App's numeric id. Without it the `githubApp` secret is used as a plain bearer token. */
  readonly githubAppId?: string
  /** The App's installation id. Without it the installation is found per repository. */
  readonly githubInstallationId?: string
  /** Replaces the HTTP model client, such as a private model hub. */
  readonly models?: (ctx: ModelContext) => Layer.Layer<ModelClient>
  /** Required-check rules per `owner/repo` or `owner/*` wildcard (exact beats wildcard), added to the public default. Unknown owners fail closed to Tier 2. */
  readonly repoRules?: Readonly<Record<string, RepoRule>>
  /** Protected path globs added to the public set. A private overlay supplies its own. */
  readonly extraProtectedGlobs?: ReadonlyArray<string>
}

// Annotations, as the MCP gateway spec reads them.
const reads = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const records = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
const upserts = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const asksModel = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
const merges = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }

const MAX_WEBHOOK_BYTES = 256 * 1024
const WATCHED_EVENTS = new Set(["pull_request", "pull_request_review", "check_suite", "check_run"])
const VerifiedResult = Schema.Struct({ verified: Schema.Boolean })

const threadsOf = (input: {
  readonly orchestrator_thread_id?: string | undefined
  readonly main_thread_id?: string | undefined
  readonly environment_id?: string | undefined
}): EpicThreads => ({
  ...(input.orchestrator_thread_id === undefined ? {} : { orchestratorThreadId: input.orchestrator_thread_id }),
  ...(input.main_thread_id === undefined ? {} : { mainThreadId: input.main_thread_id }),
  ...(input.environment_id === undefined ? {} : { environmentId: input.environment_id }),
})

const hasThreads = (threads: EpicThreads): boolean => Object.keys(threads).length > 0

const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })

const ProofEncoding = Schema.Literals(["utf8", "base64"])
const isEncoding = Schema.is(ProofEncoding)

export const createJstackApp = (options: JstackOptions) => {
  /** One invocation's plain context and Effect layer. Only plain JSON crosses the tool boundary. */
  const bind = (ctx: Reads | Writes | AppWrites | Hook): Layer.Layer<JstackServices> => {
    const account = ctx.app.accounts.githubApp
    const scoped = ctx.cache.forAccount(account)
    const cache: TokenCache = {
      read: ({ kind, slot }) => scoped.read(["jstack", kind, slot], string()),
      write: (key, value, ttlMs) =>
        scoped.write([{ key: ["jstack", key.kind, key.slot], value }], Duration.millis(ttlMs)),
    }
    const plain: ExecutorCtx = {
      sql: ctx.sql,
      fetch: ctx.fetch,
      signal: ctx.signal,
      github: {
        privateKey: account.fields.token,
        ...(options.githubAppId === undefined ? {} : { appId: options.githubAppId }),
        ...(options.githubInstallationId === undefined ? {} : { installationId: options.githubInstallationId }),
        cache,
      },
    }
    const selfAppId = Number(options.githubAppId)
    return liveLayer(plain, {
      githubApi: options.githubApi,
      modelBase: options.modelBase,
      models: options.models?.(ctx),
      selfAppId: Number.isInteger(selfAppId) ? selfAppId : undefined,
      policy: makePolicy({ repoRules: options.repoRules, extraProtectedGlobs: options.extraProtectedGlobs }),
    })
  }

  const run = <A, I, E extends { readonly _tag: string; readonly message: string }>(
    ctx: Reads | Writes | AppWrites | Hook,
    codec: Schema.Codec<A, I>,
    effect: Effect.Effect<A, E, JstackServices>,
  ) => runJson(codec, effect, bind(ctx), ctx.signal)

  const startEpic = mutation(
    {
      title: "Start epic",
      description:
        "Create an epic with one wave of tasks. Refuses overlapping file scopes. Mode default stops at a plan; full_auto goes to the council gate. Optional thread ids tell the lifecycle which T3 threads to notify.",
      input: StartEpicInput,
      output: Envelope,
      annotations: records,
    },
    (ctx: Writes, input) =>
      run(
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
          const threads = threadsOf(input)
          return yield* store.createEpic({
            title: input.title,
            goal: input.goal,
            mode,
            tasks: input.tasks.map((task) => ({
              title: task.title,
              fileScope: task.file_scope,
              surface: task.surface === "ui" ? "ui" : "backend",
            })),
            ...(hasThreads(threads) ? { threads } : {}),
          })
        }),
      ),
  )

  const steer = mutation(
    {
      title: "Steer epic",
      description: "Record a steering decision. A stale expected_rev is refused.",
      input: SteerInput,
      output: Envelope,
      annotations: records,
    },
    (ctx: Writes, input) =>
      run(
        ctx,
        SteerResult,
        Effect.gen(function* () {
          const store = yield* EpicStore
          return yield* store.steer(input.epic_id, input.expected_rev, input.note)
        }),
      ),
  )

  const status = query(
    {
      title: "Status",
      description:
        "Read the control plane. Alone it shows the newest active epic with its stage, tasks and steer notes. " +
        "`view` adds a part: epics, waves, taste (a taste round), pr (a PR's watch, risk tier, protected paths and proof; needs repo and pr_number) or all. Read-only.",
      input: StatusInput,
      output: Envelope,
      annotations: reads,
    },
    (ctx: Reads, input) =>
      run(
        ctx,
        StatusResult,
        statusView({
          epicId: input.epic_id,
          view: input.view,
          roundId: input.round_id,
          repo: input.repo,
          prNumber: input.pr_number,
          headSha: input.head_sha,
        }),
      ),
  )

  const lintPr = query(
    {
      title: "Lint PR body",
      description: "Check a PR body against the pr skill shape.",
      input: LintPrInput,
      output: Envelope,
      annotations: reads,
    },
    (ctx: Reads, input) =>
      run(
        ctx,
        LintResult,
        Effect.sync(() => {
          const problems = lintPrBody(input.body)
          return { ok: problems.length === 0, problems }
        }),
      ),
  )

  const toProofFile = (artifact: {
    readonly path: string
    readonly encoding?: string | undefined
    readonly content?: string | undefined
    readonly url?: string | undefined
  }): Effect.Effect<ProofFile, InvalidInputError> => {
    const encoding = artifact.encoding ?? "utf8"
    return isEncoding(encoding)
      ? Effect.succeed({
          path: artifact.path,
          encoding,
          ...(artifact.content === undefined ? {} : { content: artifact.content }),
          ...(artifact.url === undefined ? {} : { url: artifact.url }),
        })
      : Effect.fail(new InvalidInputError({ message: `${artifact.path}: encoding must be utf8 or base64` }))
  }

  const submitProof = mutation(
    {
      title: "Submit proof",
      description:
        "Send a proof packet and its files for one PR head. The server recomputes every digest, as `proof-pack.py verify` does, and pins the packet to the live head. " +
        "It then watches the PR, classifies its risk tier and posts the `jstack/policy` check. Needs no epic.",
      input: SubmitProofInput,
      output: Envelope,
      annotations: records,
    },
    (ctx: Writes, input) =>
      run(
        ctx,
        ProofResult,
        Effect.gen(function* () {
          const verifier = yield* ProofVerifier
          const babysitter = yield* PrBabysitter
          const files = yield* Effect.forEach(input.artifacts, toProofFile)
          const proof = yield* verifier.submit({
            repo: input.repo,
            prNumber: input.pr_number,
            headSha: input.head_sha,
            taskId: input.task_id,
            packJson: input.pack_json,
            files,
          })
          const watch = yield* babysitter.watch({
            repo: input.repo,
            prNumber: input.pr_number,
            taskId: input.task_id,
            refresh: true,
          })
          return {
            ...proof,
            state: watch.state,
            nextAction: watch.nextAction,
            riskTier: watch.classification.tier,
            checkPosted: watch.checkPosted,
            prUrl: `https://github.com/${input.repo}/pull/${input.pr_number}`,
          }
        }),
      ),
  )

  const mergeGuarded = mutation(
    {
      title: "Merge guarded PR",
      description:
        "Try to squash-merge a PR. It re-reads the live PR and classifies its risk tier. Tier 0 and 1 merge on a verified proof for the live head and green required CI. " +
        "Tier 2 (protected paths, a non-default base, `Door: one-way`) never merges here: the answer is requires_human_merge, and a repo admin merges it natively in GitHub. Each failure stops before GitHub merges, and the answer says what to do next.",
      input: MergeGuardedInput,
      output: Envelope,
      annotations: merges,
    },
    (ctx: Writes, input) =>
      run(
        ctx,
        MergeOutcome,
        mergeGuardedFlow({
          repo: input.repo,
          prNumber: input.pr_number,
          taskId: input.task_id,
        }),
      ),
  )

  const advanceEpic = mutation(
    {
      title: "Advance epic",
      description:
        "Apply one lifecycle event (plan_published, council_round, approve_plan, log_decision, attempt_failed, record_premise, hard_gate, blocked, wave_done, pause, resume, abort). Returns the new stage. Optional thread ids update the epic's T3 binding.",
      input: AdvanceEpicInput,
      output: Envelope,
      annotations: upserts,
    },
    (ctx: Writes, input) =>
      run(
        ctx,
        StageView,
        Effect.gen(function* () {
          const store = yield* EpicStore
          const lifecycle = yield* EpicLifecycle
          const threads = threadsOf(input)
          if (hasThreads(threads)) yield* store.setEpicThreads(input.epic_id, threads)
          return yield* lifecycle.advance(input.epic_id, input.event)
        }),
      ),
  )

  const launchTasteShowcase = mutation(
    {
      title: "Launch taste showcase",
      description:
        "Fan a UI brief out across at least two model families, verify each variant at 390x844 and 1280x900, and wake the human to pick blind.",
      input: LaunchTasteInput,
      output: Envelope,
      annotations: asksModel,
    },
    (ctx: Writes, input) =>
      run(
        ctx,
        TasteRoundView,
        Effect.flatMap(TasteFanout, (fanout) =>
          fanout.launch({ epicId: input.epic_id, brief: input.brief, models: input.models, count: input.count }),
        ),
      ),
  )

  const pickTaste = mutation(
    {
      title: "Pick taste",
      description: "Pick one variant by blind key. The families are revealed and the epic opens its wave.",
      input: PickTasteInput,
      output: Envelope,
      annotations: upserts,
    },
    (ctx: Writes, input) =>
      run(
        ctx,
        TasteRoundView,
        Effect.gen(function* () {
          const fanout = yield* TasteFanout
          return yield* fanout.pick({
            epicId: input.epic_id,
            roundId: input.round_id,
            variantKey: input.variant_key,
            steer: input.steer,
          })
        }),
      ),
  )

  const startClimb = mutation(
    {
      title: "Start climb",
      description:
        "Open a hill climb against one locked metric. Mode is ratchet, pareto_island (default) or two_timescale; budget_rungs caps the kept and reverted rungs.",
      input: StartClimbInput,
      output: Envelope,
      annotations: records,
    },
    (ctx: Writes, input) =>
      run(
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
      title: "Record rung",
      description:
        "Record one rung as kept, reverted or infra_error. Returns stall level, holdout and simplify flags, and budgetExceeded. infra_error never counts. A stopped climb refuses rungs.",
      input: RecordRungInput,
      output: Envelope,
      annotations: records,
    },
    (ctx: Writes, input) =>
      run(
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
      title: "Select frontier",
      description:
        "Pick diverse parents from the Pareto frontier of kept rungs and recommend the next lane. Also reports stall, holdout and simplify state.",
      input: SelectFrontierInput,
      output: Envelope,
      annotations: reads,
    },
    (ctx: Reads, input) =>
      run(
        ctx,
        SelectFrontierResult,
        Effect.flatMap(ClimbService, (climbs) =>
          climbs.select({ climbId: input.climb_id, count: input.count, exploration: input.exploration }),
        ),
      ),
  )

  const triggerHoldout = mutation(
    {
      title: "Trigger holdout",
      description:
        "Record a sealed-holdout check for one rung. A wide dev-vs-holdout gap or a failing critic halts the climb with goodhart_alert; a clean check resets the holdout counter.",
      input: TriggerHoldoutInput,
      output: Envelope,
      annotations: records,
    },
    (ctx: Writes, input) =>
      run(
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
      title: "Climb status",
      description:
        "Full snapshot of a climb: score trail, budget, stall, holdout, frontier size and per-lane stats. Omit climb_id for the newest active climb.",
      input: ClimbStatusInput,
      output: Envelope,
      annotations: reads,
    },
    (ctx: Reads, input) =>
      run(
        ctx,
        ClimbStatusResult,
        Effect.flatMap(ClimbService, (climbs) => climbs.status(input.climb_id)),
      ),
  )

  /** GitHub: Settings > Webhooks > Add webhook. Content type application/json, the secret from the webhook account. */
  const handleGithubWebhook = async (
    ctx: Hook,
    { request, account }: { request: Request; account: { fields: { token: string } } },
  ): Promise<Response> => {
    if (request.method !== "POST") return reply(405, { error: "method not allowed" })
    const declared = Number(request.headers.get("Content-Length") ?? 0)
    if (declared > MAX_WEBHOOK_BYTES) return reply(413, { error: "payload too large" })
    const body = await request.text()
    if (new TextEncoder().encode(body).length > MAX_WEBHOOK_BYTES) return reply(413, { error: "payload too large" })
    const event = request.headers.get("X-GitHub-Event") ?? ""
    const signature = request.headers.get("X-Hub-Signature-256") ?? undefined
    const secret = account.fields.token
    if (secret === "") return reply(401, { error: "unauthorized" })
    // The signature is checked over the raw body before the event is read; a bad one never reaches the ledger.
    const verified = await run(
      ctx,
      VerifiedResult,
      Effect.map(verifyGithubSignature(body, signature, secret), () => ({ verified: true })),
    )
    if (!verified.ok) return reply(401, { error: "unauthorized" })
    // Signed, so the sender is GitHub. A ping and any event the watch ignores get a success answer: GitHub need not retry.
    if (event === "ping") return reply(200, { ok: true, event: "ping" })
    if (!WATCHED_EVENTS.has(event)) return reply(202, { ok: true, ignored: true, event })
    const result = await run(ctx, WebhookResult, ingestAndMerge({ event, body, signature, secret }))
    if (result.ok) return reply(200, { ok: true, value: result.value ?? null })
    const tag = result.error?.tag
    const message = result.error?.message ?? "failed"
    if (tag === "InvalidInputError" && /signature/i.test(message)) return reply(401, { error: "unauthorized" })
    // A check suite or run that no PR owns (`pull_requests: []`) is signed and valid but not ours to track.
    if (tag === "InvalidInputError" && /names no pull request/i.test(message)) {
      return reply(202, { ok: true, ignored: true, event })
    }
    if (tag === "InvalidInputError") return reply(400, { error: message })
    // An event for a PR nobody watches changes nothing; GitHub need not retry it.
    if (tag === "NotFoundError") return reply(202, { ok: true, ignored: true })
    return reply(500, { error: "webhook failed" })
  }

  return defineApp(requirements, async () => {
    return {
      tools: router(withApprovals(
        router({
          status,
          lint_pr: lintPr,
          start_epic: startEpic,
          steer,
          submit_proof: submitProof,
          merge_guarded: mergeGuarded,
          advance_epic: advanceEpic,
          launch_taste_showcase: launchTasteShowcase,
          pick_taste: pickTaste,
          start_climb: startClimb,
          record_rung: recordRung,
          select_frontier: selectFrontier,
          trigger_holdout: triggerHoldout,
          climb_status: climbStatus,
        }),
        // One `name === "<tool>" ? never()` per tool: deploy_app.py reads this form. Left out on purpose:
        // `advance_epic` and `launch_taste_showcase` stay raw because `ctx.step.runMutation`
        // (the two workflows) needs the exact, unwrapped operation.
        (_tool, name) =>
          name === "start_epic" ? never()
          : name === "steer" ? never()
          : name === "submit_proof" ? never()
          : name === "merge_guarded" ? never()
          : name === "pick_taste" ? never()
          : name === "start_climb" ? never()
          : name === "record_rung" ? never()
          : name === "trigger_holdout" ? never()
          : undefined,
      ), {
        title: "jstack",
        description:
          "Run epics, prove PR heads, watch CI and reviews, and merge Tier 0/1 PRs through policy. Tier 2 merges natively in GitHub. Use for epic start and steer, proof submission, PR policy checks, merge_guarded and hill-climb rungs.",
      }),
      workflows: {
        epic_lifecycle: epicLifecycleWorkflow(advanceEpic),
        taste_fanout: tasteFanoutWorkflow(launchTasteShowcase),
      },
      webhooks: {
        github: {
          account: { app: "webhookAuth" },
          config: object({}),
          state: object({}),
          setup: {
            instructions:
              "In the GitHub repository open Settings > Webhooks > Add webhook. Set the Payload URL to this callback URL, the content " +
              "type to application/json, and the Secret to the value saved in the jstack webhook secret account. Select the events " +
              "Pull requests, Pull request reviews, Check suites and Check runs. jstack checks X-Hub-Signature-256 over the raw body; " +
              "bodies over 256 KB are refused.",
            signingSecret: "executor",
          },
          handle: handleGithubWebhook,
        },
      },
    }
  })
}
