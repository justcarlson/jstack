import {
  bearer,
  defineApp,
  defineProvider,
  mutation,
  type MutationContext,
  object,
  query,
  type QueryContext,
  router,
  secrets,
  string,
} from "apps"
import { always, never } from "apps/operations/approval"
import { Effect, Layer } from "effect"
import { PrBabysitter } from "./babysit"
import { CouncilEngine } from "./council"
import { mergeWavePr } from "./merge"
import { lintPrBody } from "./lint-pr"
import { ProofVerifier } from "./proof"
import {
  AdvancePrInput,
  BabysitResult,
  CompleteTaskResult,
  CouncilResult,
  CouncilVerdict,
  EmptyInput,
  Envelope,
  EpicIdInput,
  GateResult,
  InboxResult,
  LintPrInput,
  LintResult,
  MergeGuardedInput,
  MergeResult,
  ProofResult,
  RecordCouncilInput,
  ReportResult,
  ResolveGateInput,
  RunCouncilInput,
  StartEpicInput,
  StartEpicResult,
  StatusResult,
  SteerInput,
  SteerResult,
  SubmitProofInput,
  TaskIdInput,
  WatchPrInput,
  WatchResult,
} from "./schema"
import { InvalidInputError } from "./errors"
import { Schema } from "effect"
import { liveLayer, runJson, type JstackServices } from "./shell"
import { type ExecutorCtx, EpicStore } from "./store"

const github = defineProvider({
  name: "github",
  hosts: ["api.github.com"],
  auth: {
    token: secrets({
      label: "GitHub token",
      fields: object({
        token: string({ description: "A fine-grained token with pull request write access." }),
      }),
      request: ({ token }) => bearer(token),
    }),
  },
})

const requirements = { app: { accounts: { github } } }

type Reads = QueryContext<typeof requirements>
type Writes = MutationContext<typeof requirements>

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
  const bind = (ctx: Reads | Writes): { ctx: ExecutorCtx; layer: Layer.Layer<JstackServices> } => {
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
    ctx: Writes,
    codec: Schema.Codec<A, I>,
    effect: Effect.Effect<A, E, JstackServices>,
  ) => runJson(codec, effect, bind(ctx).layer, ctx.signal)

  const startEpic = mutation(
    { input: StartEpicInput, output: Envelope, description: "Create an epic with one wave of tasks. Refuses overlapping file scopes." },
    (ctx: Writes, input) =>
      writes(
        ctx,
        StartEpicResult,
        Effect.flatMap(EpicStore, (store) =>
          store.createEpic({
            title: input.title,
            goal: input.goal,
            tasks: input.tasks.map((task) => ({ title: task.title, fileScope: task.file_scope })),
          }),
        ),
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
    { input: EpicIdInput, output: Envelope, description: "Show an epic with its tasks and open decisions." },
    (ctx: Reads, input) =>
      reads(ctx, StatusResult, Effect.flatMap(EpicStore, (store) => store.epicStatus(input.epic_id))),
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
    { input: EmptyInput, output: Envelope, description: "Count epics, tasks, findings and verified proofs." },
    (ctx: Reads) => reads(ctx, ReportResult, Effect.flatMap(EpicStore, (store) => store.report)),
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
      input: TaskIdInput,
      output: Envelope,
      description: "Mark a task done. Needs a verified proof for exactly this head SHA.",
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        CompleteTaskResult,
        Effect.gen(function* () {
          const verifier = yield* ProofVerifier
          const store = yield* EpicStore
          yield* verifier.verify(input.task_id, input.head_sha)
          const now = yield* store.stamp
          yield* store.run("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?", now, input.task_id)
          return { taskId: input.task_id, status: "done" }
        }),
      ),
  )

  const resolveGate = mutation(
    {
      input: ResolveGateInput,
      output: Envelope,
      description: "A human clears or denies a gate.",
      approval: always(),
    },
    (ctx: Writes, input) =>
      writes(
        ctx,
        GateResult,
        Effect.gen(function* () {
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

  return defineApp(requirements, {
    tools: router({
      start_epic: startEpic,
      steer,
      epic_status: epicStatus,
      inbox,
      report,
      lint_pr: lintPr,
      run_council: runCouncil,
      record_council: recordCouncil,
      watch_pr: watchPr,
      advance_pr: advancePr,
      submit_proof: submitProof,
      complete_task: completeTask,
      resolve_gate: resolveGate,
      merge_guarded: mergeGuarded,
    }),
  })
}
