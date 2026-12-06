import { Context, Effect, Layer, Option, Schema } from "effect"
import { type GitHubError, InvalidInputError, NotFoundError, StoreError } from "./errors"
import { type ChangedFiles, GitHubGateway, type PolicyCheck, type PullInfo, type ReviewInfo, verifyGithubSignature } from "./github"
import { lintPrBody } from "./lint-pr"
import {
  type CheckSeen,
  type Classification,
  checkStates,
  classify,
  isSelfRun,
  latestChecks,
  noteRun,
  requiredCheckState,
  type RepoRule,
  type PolicyConfig,
  reviewState,
  ruleFor,
  runState,
  settle,
  type Signals,
} from "./policy"
import { EpicStore } from "./store"

const COLUMNS =
  "id, repo, pr_number, task_id, head_sha, state, checks, review, checks_json, reviews_json, threads_unresolved, base_ref, default_branch, mergeable_state, pr_body, hydrated"

const WatchRow = Schema.Struct({
  id: Schema.String,
  repo: Schema.String,
  pr_number: Schema.Number,
  task_id: Schema.NullOr(Schema.String),
  head_sha: Schema.String,
  state: Schema.String,
  checks: Schema.String,
  review: Schema.String,
  checks_json: Schema.String,
  reviews_json: Schema.String,
  threads_unresolved: Schema.Number,
  base_ref: Schema.NullOr(Schema.String),
  default_branch: Schema.NullOr(Schema.String),
  mergeable_state: Schema.NullOr(Schema.String),
  pr_body: Schema.String,
  hydrated: Schema.Number,
})
type WatchRow = typeof WatchRow.Type
const decodeWatchRows = Schema.decodeUnknownEffect(Schema.Array(WatchRow))

const SeenCodec = Schema.Record(Schema.String, Schema.Struct({ id: Schema.Number, state: Schema.String }))
const decodeSeen = Schema.decodeUnknownOption(Schema.fromJsonString(SeenCodec))
const decodeReviews = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))
/** A standing `changes_requested` always counts; an approval counts only for the current head. */
const currentReviews = (list: ReadonlyArray<ReviewInfo>, head: string): Readonly<Record<string, string>> =>
  Object.fromEntries(list.filter((r) => r.state === "changes_requested" || r.commitId === head).map((r) => [r.login, r.state]))
const encodeJson = (value: unknown): string => JSON.stringify(value)

const AppRef = Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Number })))
const PullRefs = Schema.optional(Schema.Array(Schema.Struct({ number: Schema.Number })))
const Payload = Schema.Struct({
  action: Schema.optional(Schema.String),
  repository: Schema.Struct({ full_name: Schema.String }),
  pull_request: Schema.optional(
    Schema.Struct({
      number: Schema.Number,
      merged: Schema.optional(Schema.Boolean),
      head: Schema.Struct({ sha: Schema.String }),
    }),
  ),
  changes: Schema.optional(Schema.Struct({ body: Schema.optional(Schema.Unknown), base: Schema.optional(Schema.Unknown) })),
  check_run: Schema.optional(
    Schema.Struct({
      id: Schema.Number,
      name: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      head_sha: Schema.String,
      app: AppRef,
      pull_requests: PullRefs,
    }),
  ),
  check_suite: Schema.optional(
    Schema.Struct({ id: Schema.Number, head_sha: Schema.String, app: AppRef, pull_requests: PullRefs }),
  ),
  review: Schema.optional(
    Schema.Struct({
      state: Schema.String,
      commit_id: Schema.optional(Schema.NullOr(Schema.String)),
      user: Schema.optional(Schema.NullOr(Schema.Struct({ login: Schema.String }))),
    }),
  ),
})
const decodePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(Payload))

/** Everything the policy knows about one PR head. */
export interface Assessment {
  readonly repo: string
  readonly prNumber: number
  readonly headSha: string
  readonly pull: PullInfo
  readonly rule: RepoRule | undefined
  readonly signals: Signals
  readonly classification: Classification
  readonly state: string
  readonly nextAction: string
  readonly watchId: string
  readonly taskId: string | null
}

export interface WatchOutcome extends Assessment {
  /** The Tier 2 gate for this head, when one is open or cleared. */
  readonly decisionId: string | undefined
  readonly checkPosted: boolean
}

/** A webhook's result. `prNumber` and `headSha` are `null` when the event named neither. */
export interface IngestOutcome {
  readonly state: string
  readonly nextAction: string
  readonly repo: string
  readonly prNumber: number | null
  readonly headSha: string | null
}

type Failure = InvalidInputError | NotFoundError | StoreError | GitHubError

export class PrBabysitter extends Context.Service<
  PrBabysitter,
  {
    /**
     * Read the live PR, make sure one watch row exists for its head (older heads are dropped),
     * hydrate signals, classify the risk tier, open or void the Tier 2 gate, and post the
     * `jstack/policy` Check Run. Any head the caller names is ignored: the live head wins.
     */
    readonly watch: (input: {
      readonly repo: string
      readonly prNumber: number
      readonly taskId?: string | undefined
      /** Re-read checks, reviews and threads even when the row already holds them. */
      readonly refresh?: boolean
    }) => Effect.Effect<WatchOutcome, Failure>
    /** The stored watch for this PR's newest head, without calling GitHub. */
    readonly view: (
      repo: string,
      prNumber: number,
    ) => Effect.Effect<
      | {
          readonly watchId: string
          readonly headSha: string
          readonly state: string
          readonly checks: string
          readonly review: string
          readonly threadsUnresolved: number
          readonly mergeableState: string | null
          readonly hydrated: boolean
          readonly taskId: string | null
        }
      | undefined,
      StoreError
    >
    /** Apply one GitHub event whose body was already trusted. */
    readonly advance: (event: string, body: string) => Effect.Effect<IngestOutcome, Failure>
    /** Verify the HMAC over the raw body first, then apply the event. */
    readonly ingest: (input: {
      readonly event: string
      readonly body: string
      readonly signature: string | undefined
      readonly secret: string
    }) => Effect.Effect<IngestOutcome, Failure>
  }
>()("jstack/PrBabysitter") {
  /** `selfAppId` is the jstack GitHub App's id: its own check runs never count as signals. */
  static layer = (config: { readonly selfAppId?: number | undefined; readonly policy: PolicyConfig }): Layer.Layer<PrBabysitter, never, EpicStore | GitHubGateway> =>
    Layer.effect(
      PrBabysitter,
      Effect.gen(function* () {
        const store = yield* EpicStore
        const github = yield* GitHubGateway
        const selfAppId = config.selfAppId
        const policy = config.policy

        const rows = (query: string, ...bindings: ReadonlyArray<string | number>) =>
          store.all(decodeWatchRows, query, ...bindings)

        const seenOf = (row: WatchRow): Readonly<Record<string, CheckSeen>> =>
          Option.getOrElse(decodeSeen(row.checks_json), () => ({}))
        const reviewsOf = (row: WatchRow): Readonly<Record<string, string>> =>
          Option.getOrElse(decodeReviews(row.reviews_json), () => ({}))
        const signalsOf = (row: WatchRow): Signals => ({
          checks: checkStates(seenOf(row)),
          reviews: reviewsOf(row),
          threadsUnresolved: row.threads_unresolved,
          mergeableState: row.mergeable_state ?? "unknown",
        })

        /** Write the signals of one row and derive its state. */
        const save = Effect.fn("jstack.babysit.save")(function* (
          row: WatchRow,
          next: {
            readonly seen: Readonly<Record<string, CheckSeen>>
            readonly reviews: Readonly<Record<string, string>>
            readonly threads: number
            readonly mergeable: string | null
            readonly baseRef?: string | null
            readonly defaultBranch?: string | null
            readonly body?: string
            readonly hydrated: boolean
            readonly state?: string
            readonly draft?: boolean
          },
        ) {
          const rule = ruleFor(policy, row.repo)
          const signals: Signals = {
            checks: checkStates(next.seen),
            reviews: next.reviews,
            threadsUnresolved: next.threads,
            mergeableState: next.mergeable ?? "unknown",
          }
          const settled = settle({ state: next.state ?? row.state, rule, signals, draft: next.draft === true })
          const now = yield* store.stamp
          yield* store.run(
            "UPDATE pr_watches SET state = ?, checks = ?, review = ?, checks_json = ?, reviews_json = ?, threads_unresolved = ?, mergeable_state = ?, base_ref = COALESCE(?, base_ref), default_branch = COALESCE(?, default_branch), pr_body = COALESCE(?, pr_body), hydrated = ?, updated_at = ? WHERE id = ?",
            settled.state,
            rule === undefined ? "pending" : requiredCheckState(rule, signals.checks),
            reviewState(signals.reviews),
            encodeJson(next.seen),
            encodeJson(next.reviews),
            next.threads,
            next.mergeable,
            next.baseRef ?? null,
            next.defaultBranch ?? null,
            next.body ?? null,
            next.hydrated ? 1 : 0,
            now,
            row.id,
          )
          return { state: settled.state, nextAction: settled.nextAction, signals }
        })

        /** One watch row per head. A new head drops every older row of the PR. */
        const ensureRow = Effect.fn("jstack.babysit.ensureRow")(function* (
          repo: string,
          prNumber: number,
          headSha: string,
          taskId: string | undefined,
        ) {
          const now = yield* store.stamp
          const id = yield* store.newId
          const found = yield* store
            .transact((tx) => {
              tx.exec(
                "INSERT INTO pr_watches (id, repo, pr_number, task_id, head_sha, state, updated_at) VALUES (?, ?, ?, ?, ?, 'open', ?) ON CONFLICT (repo, pr_number, head_sha) DO UPDATE SET task_id = COALESCE(excluded.task_id, pr_watches.task_id), state = CASE WHEN pr_watches.state = 'closed' THEN 'open' ELSE pr_watches.state END, updated_at = excluded.updated_at",
                id,
                repo,
                prNumber,
                taskId ?? null,
                headSha,
                now,
              )
              tx.exec("DELETE FROM pr_watches WHERE repo = ? AND pr_number = ? AND head_sha <> ?", repo, prNumber, headSha)
              return tx
                .exec(`SELECT ${COLUMNS} FROM pr_watches WHERE repo = ? AND pr_number = ? AND head_sha = ?`, repo, prNumber, headSha)
                .toArray()
            })
            .pipe(Effect.flatMap((raw) => decodeWatchRows(raw).pipe(Effect.mapError(() => new StoreError({ message: "watch row decode failed" })))))
          const row = found[0]
          return row === undefined ? yield* new StoreError({ message: "watch row was not saved" }) : row
        })

        /** Read live checks, reviews and (where the repo needs them) threads into the row. */
        const hydrate = Effect.fn("jstack.babysit.hydrate")(function* (row: WatchRow, pull: PullInfo) {
          const rule = ruleFor(policy, row.repo)
          const runs = yield* github.listCheckRuns(row.repo, row.head_sha)
          const reviews = yield* github.listReviews(row.repo, row.pr_number)
          const threads =
            rule?.requireConversationResolution === true
              ? (yield* github.listUnresolvedReviewThreads(row.repo, row.pr_number)).length
              : 0
          return yield* save(row, {
            seen: latestChecks(runs.runs, selfAppId),
            reviews: currentReviews(reviews, row.head_sha),
            threads,
            mergeable: pull.mergeableState,
            baseRef: pull.baseRef,
            defaultBranch: pull.defaultBranch,
            body: pull.body,
            hydrated: true,
            draft: pull.draft,
            state: pull.merged ? "merged" : pull.state === "closed" ? "closed" : row.state,
          })
        })

        const classification = Effect.fn("jstack.babysit.classify")(function* (repo: string, prNumber: number, pull: PullInfo) {
          const pullFiles = yield* github.listPullFiles(repo, prNumber)
          const compareFiles = yield* github.compareCommits(repo, pull.defaultBranch, pull.headSha).pipe(
            Effect.map((files): ChangedFiles | undefined => files),
            Effect.orElseSucceed((): ChangedFiles | undefined => undefined),
          )
          return classify({
            policy,
            repo,
            baseRef: pull.baseRef,
            defaultBranch: pull.defaultBranch,
            body: pull.body,
            pullFiles,
            compareFiles,
            lintProblems: lintPrBody(pull.body),
          })
        })

        const post = (repo: string, headSha: string, check: PolicyCheck) =>
          github.postPolicyCheck(repo, headSha, check).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )

        const watch = Effect.fn("jstack.babysit.watch")(function* (input: {
          readonly repo: string
          readonly prNumber: number
          readonly taskId?: string | undefined
          readonly refresh?: boolean
        }) {
          const pull = yield* github.pull(input.repo, input.prNumber)
          const head = pull.headSha
          const row = yield* ensureRow(input.repo, input.prNumber, head, input.taskId)
          const hydrated =
            row.hydrated === 1 && input.refresh !== true
              ? { state: row.state, nextAction: settle({ state: row.state, rule: ruleFor(policy, input.repo), signals: signalsOf(row), draft: pull.draft }).nextAction, signals: signalsOf(row) }
              : yield* hydrate(row, pull)
          const found = yield* classification(input.repo, input.prNumber, pull)
          const binding = { repo: input.repo, prNumber: input.prNumber, headSha: head, baseRef: pull.baseRef }
          const epicId = input.taskId === undefined ? null : yield* store.taskEpic(input.taskId)
          let decisionId: string | undefined
          let checkPosted = false
          if (found.tier === 2) {
            decisionId = yield* store.openTierGate({ binding, tier: 2, paths: found.paths, epicId, taskId: input.taskId ?? row.task_id })
            const gate = yield* store.mergeDecision(binding)
            // A cleared gate has already posted its own success; do not undo it.
            if (gate?.status !== "cleared") {
              checkPosted = yield* post(input.repo, head, {
                state: "action_required",
                title: "Tier 2: a human must approve this merge",
                summary: `${found.reasons.join("; ")}. Approve it with resolve_gate for ${head.slice(0, 7)}.`,
              })
            }
          } else {
            const now = yield* store.stamp
            yield* store.run(
              "UPDATE decisions SET status = 'invalidated', auto_merge_pending = 0, resolved_at = ? WHERE kind = 'merge' AND status IN ('pending', 'cleared') AND repo = ? AND pr_number = ? AND (head_sha IS NOT ? OR base_ref IS NOT ? OR status = 'pending')",
              now,
              input.repo,
              input.prNumber,
              head,
              pull.baseRef,
            )
            checkPosted = yield* post(input.repo, head, {
              state: "in_progress",
              title: `Tier ${found.tier}: waiting on proof and checks`,
              summary: hydrated.nextAction,
            })
          }
          return {
            repo: input.repo,
            prNumber: input.prNumber,
            headSha: head,
            pull,
            rule: ruleFor(policy, input.repo),
            signals: hydrated.signals,
            classification: found,
            state: hydrated.state,
            nextAction: hydrated.nextAction,
            watchId: row.id,
            taskId: input.taskId ?? row.task_id,
            decisionId,
            checkPosted,
          } satisfies WatchOutcome
        })

        const view = Effect.fn("jstack.babysit.view")(function* (repo: string, prNumber: number) {
          const found = yield* rows(
            `SELECT ${COLUMNS} FROM pr_watches WHERE repo = ? AND pr_number = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
            repo,
            prNumber,
          )
          const row = found[0]
          return row === undefined
            ? undefined
            : {
                watchId: row.id,
                headSha: row.head_sha,
                state: row.state,
                checks: row.checks,
                review: row.review,
                threadsUnresolved: row.threads_unresolved,
                mergeableState: row.mergeable_state,
                hydrated: row.hydrated === 1,
                taskId: row.task_id,
              }
        })

        const outcome = (row: WatchRow, state: string, nextAction: string): IngestOutcome => ({
          state,
          nextAction,
          repo: row.repo,
          prNumber: row.pr_number,
          headSha: row.head_sha,
        })

        const notWatched = (repo: string, label: string) =>
          new NotFoundError({ entity: "pr_watch", id: `${repo}${label}`, message: `no watch for ${repo}${label}` })

        const advance = Effect.fn("jstack.babysit.advance")(function* (event: string, body: string) {
          const payload = yield* decodePayload(body).pipe(
            Effect.mapError(() => new InvalidInputError({ message: "webhook body is not a PR event" })),
          )
          const repo = payload.repository.full_name

          if (event === "pull_request" && payload.pull_request !== undefined) {
            const pull = payload.pull_request
            const action = payload.action ?? ""
            if (action === "closed") {
              const now = yield* store.stamp
              const state = pull.merged === true ? "merged" : "closed"
              const touched = yield* rows(
                `UPDATE pr_watches SET state = ?, updated_at = ? WHERE repo = ? AND pr_number = ? RETURNING ${COLUMNS}`,
                state,
                now,
                repo,
                pull.number,
              )
              // A closed, unmerged PR can no longer be cleared by any earlier approval.
              if (pull.merged !== true) {
                yield* store.run(
                  "UPDATE decisions SET status = 'invalidated', auto_merge_pending = 0, resolved_at = ? WHERE kind = 'merge' AND status IN ('pending', 'cleared') AND repo = ? AND pr_number = ?",
                  now,
                  repo,
                  pull.number,
                )
              }
              const row = touched[0]
              if (row === undefined) return yield* notWatched(repo, `#${pull.number}`)
              return outcome(row, state, "none: the PR is finished")
            }
            const reclassify =
              action === "opened" ||
              action === "reopened" ||
              action === "synchronize" ||
              action === "ready_for_review" ||
              (action === "edited" && (payload.changes?.body !== undefined || payload.changes?.base !== undefined))
            if (reclassify) {
              const watched = yield* watch({ repo, prNumber: pull.number, refresh: action !== "edited" })
              return { state: watched.state, nextAction: watched.nextAction, repo, prNumber: pull.number, headSha: watched.headSha }
            }
            const known = yield* view(repo, pull.number)
            if (known === undefined) return yield* notWatched(repo, `#${pull.number}`)
            return { state: known.state, nextAction: "none: nothing changed", repo, prNumber: pull.number, headSha: known.headSha }
          }

          if (event === "check_run" && payload.check_run !== undefined) {
            const run = payload.check_run
            if (isSelfRun(run.app?.id, run.name, selfAppId)) {
              return { state: "ignored", nextAction: "none: the jstack policy check is not a signal", repo, prNumber: null, headSha: run.head_sha }
            }
            const found = yield* rows(`SELECT ${COLUMNS} FROM pr_watches WHERE repo = ? AND head_sha = ?`, repo, run.head_sha)
            if (found.length === 0) return yield* notWatched(repo, `@${run.head_sha.slice(0, 7)}`)
            let last: IngestOutcome | undefined
            for (const row of found) {
              const seen = noteRun(seenOf(row), {
                id: run.id,
                appId: run.app?.id ?? null,
                name: run.name,
                state: runState(run.status, run.conclusion),
              })
              const saved = yield* save(row, {
                seen,
                reviews: reviewsOf(row),
                threads: row.threads_unresolved,
                mergeable: row.mergeable_state,
                hydrated: row.hydrated === 1,
              })
              last = outcome(row, saved.state, saved.nextAction)
            }
            return last ?? (yield* notWatched(repo, `@${run.head_sha.slice(0, 7)}`))
          }

          if (event === "check_suite" && payload.check_suite !== undefined) {
            const suite = payload.check_suite
            if (selfAppId !== undefined && suite.app?.id === selfAppId) {
              return { state: "ignored", nextAction: "none: the jstack app's own suite is not a signal", repo, prNumber: null, headSha: suite.head_sha }
            }
            const found = yield* rows(`SELECT ${COLUMNS} FROM pr_watches WHERE repo = ? AND head_sha = ?`, repo, suite.head_sha)
            const row = found[0]
            if (row === undefined) return yield* notWatched(repo, `@${suite.head_sha.slice(0, 7)}`)
            // A suite names no check, so read the head's runs again rather than guess.
            const pull = yield* github.pull(repo, row.pr_number)
            const saved = yield* hydrate(row, pull)
            return outcome(row, saved.state, saved.nextAction)
          }

          if (event === "pull_request_review" && payload.review !== undefined) {
            const review = payload.review
            const number = payload.pull_request?.number
            if (number === undefined) return yield* new InvalidInputError({ message: "event names no pull request" })
            const reviewed = review.commit_id ?? payload.pull_request?.head.sha
            const found = yield* rows(
              `SELECT ${COLUMNS} FROM pr_watches WHERE repo = ? AND pr_number = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
              repo,
              number,
            )
            const row = found[0]
            if (row === undefined) return yield* notWatched(repo, `#${number}`)
            const state = review.state.toLowerCase()
            // Each reviewer keeps one state; a comment or another reviewer's approval clears nothing.
            const who = (review.user?.login ?? "reviewer").toLowerCase()
            let reviews = { ...reviewsOf(row) }
            if (payload.action === "dismissed" || state === "dismissed") {
              // A dismissal may name an older head: read the live reviews so it never wipes or strands a current one.
              reviews = { ...currentReviews(yield* github.listReviews(repo, number), row.head_sha) }
            } else if (state === "changes_requested" || (state === "approved" && reviewed === row.head_sha)) {
              reviews[who] = state
            }
            const saved = yield* save(row, {
              seen: seenOf(row),
              reviews,
              threads: row.threads_unresolved,
              mergeable: row.mergeable_state,
              hydrated: row.hydrated === 1,
            })
            return outcome(row, saved.state, saved.nextAction)
          }

          return yield* new InvalidInputError({ message: `event ${event} is not a pull request signal` })
        })

        const ingest = Effect.fn("jstack.babysit.ingest")(function* (input: {
          readonly event: string
          readonly body: string
          readonly signature: string | undefined
          readonly secret: string
        }) {
          yield* verifyGithubSignature(input.body, input.signature, input.secret)
          return yield* advance(input.event, input.body)
        })

        return PrBabysitter.of({ watch, view, advance, ingest })
      }),
    )
}
