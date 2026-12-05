import { Context, Effect, Layer, Option, Schema } from "effect"
import { InvalidInputError, NotFoundError, type StoreError } from "./errors"
import { verifyGithubSignature } from "./github"
import { bindMergeGate, EpicStore } from "./store"

const WatchRow = Schema.Struct({
  id: Schema.String,
  task_id: Schema.String,
  head_sha: Schema.String,
  state: Schema.String,
  checks: Schema.String,
  review: Schema.String,
  checks_json: Schema.String,
  reviews_json: Schema.String,
})
type WatchRow = typeof WatchRow.Type
const decodeWatchRows = Schema.decodeUnknownOption(Schema.Array(WatchRow))

const Repo = Schema.Struct({ full_name: Schema.String })
const Pull = Schema.Struct({
  number: Schema.Number,
  merged: Schema.optional(Schema.Boolean),
  head: Schema.Struct({ sha: Schema.String }),
})
const CheckSignal = Schema.Struct({
  id: Schema.Number,
  head_sha: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  pull_requests: Schema.Array(Schema.Struct({ number: Schema.Number })),
})
const Payload = Schema.Struct({
  action: Schema.optional(Schema.String),
  repository: Repo,
  pull_request: Schema.optional(Pull),
  check_suite: Schema.optional(CheckSignal),
  check_run: Schema.optional(CheckSignal),
  review: Schema.optional(
    Schema.Struct({
      state: Schema.String,
      commit_id: Schema.optional(Schema.NullOr(Schema.String)),
      user: Schema.optional(Schema.NullOr(Schema.Struct({ login: Schema.String }))),
    }),
  ),
})
const decodeChecks = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))
const decodeReviews = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))
const decodePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(Payload))

/** A conclusion that does not block a merge. */
const NON_FAILING = new Set(["success", "neutral", "skipped"])

/** One state for every suite and run seen at this head: any failure blocks, any pending waits. */
export const aggregateChecks = (seen: Readonly<Record<string, string>>): string => {
  const states = Object.values(seen)
  if (states.some((c) => c !== "pending" && !NON_FAILING.has(c))) return "failure"
  return states.length === 0 || states.includes("pending") ? "pending" : "success"
}

/** One review state for the PR: any requested change blocks, else any approval counts. */
export const aggregateReviews = (seen: Readonly<Record<string, string>>): string => {
  const states = Object.values(seen)
  if (states.includes("changes_requested")) return "changes_requested"
  return states.includes("approved") ? "approved" : "pending"
}

/** Reduce the three signals to one state and one next step for the agent. */
export const settle = (
  row: Pick<WatchRow, "state" | "checks" | "review">,
): { state: string; nextAction: string } => {
  if (row.state === "merged" || row.state === "closed") {
    return { state: row.state, nextAction: "none: the PR is finished" }
  }
  if (row.checks === "failure") return { state: "blocked", nextAction: "fix the failing checks, then push and re-prove" }
  if (row.review === "changes_requested") return { state: "blocked", nextAction: "address the requested changes, then push and re-prove" }
  if (row.checks === "success" && row.review === "approved") {
    return { state: "ready", nextAction: "resolve the merge gate, then call merge_guarded" }
  }
  return { state: "open", nextAction: "wait for checks and review" }
}

export class PrBabysitter extends Context.Service<
  PrBabysitter,
  {
    readonly watch: (input: {
      readonly repo: string
      readonly prNumber: number
      readonly taskId: string
      readonly headSha: string
    }) => Effect.Effect<{ watchId: string; decisionId: string }, NotFoundError | StoreError>
    /** Apply one GitHub event whose body was already trusted. */
    readonly advance: (
      event: string,
      body: string,
    ) => Effect.Effect<
      { state: string; nextAction: string },
      InvalidInputError | NotFoundError | StoreError
    >
    /** Verify the HMAC over the raw body first, then apply the event. */
    readonly ingest: (input: {
      readonly event: string
      readonly body: string
      readonly signature: string | undefined
      readonly secret: string
    }) => Effect.Effect<
      { state: string; nextAction: string },
      InvalidInputError | NotFoundError | StoreError
    >
  }
>()("jstack/PrBabysitter") {
  static layer: Layer.Layer<PrBabysitter, never, EpicStore> = Layer.effect(
    PrBabysitter,
    Effect.gen(function* () {
      const store = yield* EpicStore

      const watch = Effect.fn("jstack.babysit.watch")(function* (input: {
        readonly repo: string
        readonly prNumber: number
        readonly taskId: string
        readonly headSha: string
      }) {
        const epicId = yield* store.taskEpic(input.taskId)
        const now = yield* store.stamp
        const newWatchId = yield* store.newId
        const newGateId = yield* store.newId
        return yield* store.transact((tx) => {
          // A moved head or a closed PR starts the watch over; `RETURNING` hands back the persisted row.
          const saved = tx
            .exec(
              "INSERT INTO pr_watches (id, repo, pr_number, task_id, head_sha, state, checks, review, updated_at) VALUES (?, ?, ?, ?, ?, 'open', 'pending', 'pending', ?) ON CONFLICT (repo, pr_number) DO UPDATE SET task_id = excluded.task_id, state = CASE WHEN pr_watches.head_sha <> excluded.head_sha OR pr_watches.state = 'closed' THEN 'open' ELSE pr_watches.state END, checks = CASE WHEN pr_watches.head_sha <> excluded.head_sha THEN 'pending' ELSE pr_watches.checks END, checks_json = CASE WHEN pr_watches.head_sha <> excluded.head_sha THEN '{}' ELSE pr_watches.checks_json END, reviews_json = CASE WHEN pr_watches.head_sha <> excluded.head_sha THEN '{}' ELSE pr_watches.reviews_json END, review = CASE WHEN pr_watches.head_sha <> excluded.head_sha THEN 'pending' ELSE pr_watches.review END, head_sha = excluded.head_sha, updated_at = excluded.updated_at RETURNING id",
              newWatchId,
              input.repo,
              input.prNumber,
              input.taskId,
              input.headSha,
              now,
            )
            .toArray()[0]
          const watchId = typeof saved?.["id"] === "string" ? saved["id"] : newWatchId
          const decisionId = bindMergeGate(tx, {
            newId: newGateId,
            now,
            epicId,
            taskId: input.taskId,
            repo: input.repo,
            prNumber: input.prNumber,
            headSha: input.headSha,
          })
          return { watchId, decisionId }
        })
      })

      const advance = Effect.fn("jstack.babysit.advance")(function* (event: string, body: string) {
        const payload = yield* decodePayload(body).pipe(
          Effect.mapError(() => new InvalidInputError({ message: "webhook body is not a PR event" })),
        )
        const repo = payload.repository.full_name
        const signal = payload.check_suite ?? payload.check_run
        const number = payload.pull_request?.number ?? signal?.pull_requests[0]?.number
        if (number === undefined) {
          return yield* new InvalidInputError({ message: "event names no pull request" })
        }
        const now = yield* store.stamp
        const gateId = yield* store.newId
        // One transaction from read to write: a racing webhook cannot clobber this one's signals.
        const settled = yield* store.transact((tx) => {
          const row = Option.getOrUndefined(
            Option.map(
              decodeWatchRows(
                tx
                  .exec(
                    "SELECT id, task_id, head_sha, state, checks, review, checks_json, reviews_json FROM pr_watches WHERE repo = ? AND pr_number = ?",
                    repo,
                    number,
                  )
                  .toArray(),
              ),
              (rows) => rows[0],
            ),
          )
          if (row === undefined) return undefined
          let next = {
            state: row.state,
            checks: row.checks,
            review: row.review,
            headSha: row.head_sha,
            checksJson: row.checks_json,
            reviewsJson: row.reviews_json,
          }
          let headMoved = false
          if (event === "pull_request" && payload.pull_request !== undefined) {
            const pull = payload.pull_request
            if (payload.action === "closed") {
              next = { ...next, state: pull.merged === true ? "merged" : "closed" }
            } else {
              if (payload.action === "reopened" && row.state === "closed") next = { ...next, state: "open" }
              if (pull.head.sha !== row.head_sha) {
                // A new head voids every earlier proof, gate and signal for this task.
                headMoved = true
                next = { state: "open", checks: "pending", review: "pending", headSha: pull.head.sha, checksJson: "{}", reviewsJson: "{}" }
              }
            }
          } else if ((event === "check_suite" || event === "check_run") && signal !== undefined) {
            if (signal.head_sha === row.head_sha) {
              // Every suite and run keeps its own conclusion, so a later pass cannot erase a failure.
              const seen = { ...Option.getOrElse(decodeChecks(row.checks_json), () => ({})) }
              seen[`${event}:${signal.id}`] = signal.conclusion ?? "pending"
              next = { ...next, checks: aggregateChecks(seen), checksJson: JSON.stringify(seen) }
            }
          } else if (event === "pull_request_review" && payload.review !== undefined) {
            const state = payload.review.state.toLowerCase()
            const reviewed = payload.review.commit_id ?? payload.pull_request?.head.sha
            // Each reviewer keeps one state; a comment or another reviewer's approval clears nothing.
            const who = (payload.review.user?.login ?? "reviewer").toLowerCase()
            const seen = { ...Option.getOrElse(decodeReviews(row.reviews_json), () => ({})) }
            if (payload.action === "dismissed" || state === "dismissed") {
              // A dismissal of an older head's review must not wipe the review of the current head.
              if (reviewed === undefined || reviewed === row.head_sha) delete seen[who]
            } else if (reviewed === row.head_sha && (state === "approved" || state === "changes_requested")) {
              seen[who] = state
            }
            next = { ...next, review: aggregateReviews(seen), reviewsJson: JSON.stringify(seen) }
          }
          const result = settle({ state: next.state, checks: next.checks, review: next.review })
          if (headMoved) {
            tx.exec("UPDATE proof_packets SET verified = 0 WHERE task_id = ? AND head_sha <> ?", row.task_id, next.headSha)
            const epic = tx.exec("SELECT epic_id FROM tasks WHERE id = ?", row.task_id).toArray()[0]?.["epic_id"]
            bindMergeGate(tx, {
              newId: gateId,
              now,
              epicId: typeof epic === "string" ? epic : "",
              taskId: row.task_id,
              repo,
              prNumber: number,
              headSha: next.headSha,
            })
          }
          tx.exec(
            "UPDATE pr_watches SET state = ?, checks = ?, checks_json = ?, reviews_json = ?, review = ?, head_sha = ?, updated_at = ? WHERE id = ?",
            result.state,
            next.checks,
            next.checksJson,
            next.reviewsJson,
            next.review,
            next.headSha,
            now,
            row.id,
          )
          return result
        })
        if (settled === undefined) {
          return yield* new NotFoundError({
            entity: "pr_watch",
            id: `${repo}#${number}`,
            message: `no watch for ${repo}#${number}`,
          })
        }
        return settled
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

      return PrBabysitter.of({ watch, advance, ingest })
    }),
  )
}
