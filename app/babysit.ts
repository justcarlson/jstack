import { Context, Effect, Layer, Schema } from "effect"
import { InvalidInputError, NotFoundError, type StoreError } from "./errors"
import { verifyGithubSignature } from "./github"
import { EpicStore } from "./store"

const WatchRow = Schema.Struct({
  id: Schema.String,
  task_id: Schema.String,
  head_sha: Schema.String,
  state: Schema.String,
  checks: Schema.String,
  review: Schema.String,
})
type WatchRow = typeof WatchRow.Type
const decodeWatches = Schema.decodeUnknownEffect(Schema.Array(WatchRow))

const Repo = Schema.Struct({ full_name: Schema.String })
const Pull = Schema.Struct({
  number: Schema.Number,
  merged: Schema.optional(Schema.Boolean),
  head: Schema.Struct({ sha: Schema.String }),
})
const Payload = Schema.Struct({
  action: Schema.optional(Schema.String),
  repository: Repo,
  pull_request: Schema.optional(Pull),
  check_suite: Schema.optional(
    Schema.Struct({
      head_sha: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      pull_requests: Schema.Array(Schema.Struct({ number: Schema.Number })),
    }),
  ),
  review: Schema.optional(Schema.Struct({ state: Schema.String })),
})
const decodePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(Payload))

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
        const watchId = yield* store.newId
        yield* store.run(
          "INSERT INTO pr_watches (id, repo, pr_number, task_id, head_sha, state, checks, review, updated_at) VALUES (?, ?, ?, ?, ?, 'open', 'pending', 'pending', ?) ON CONFLICT (repo, pr_number) DO UPDATE SET task_id = excluded.task_id, head_sha = excluded.head_sha, updated_at = excluded.updated_at",
          watchId,
          input.repo,
          input.prNumber,
          input.taskId,
          input.headSha,
          now,
        )
        const decisionId = yield* store.openGate({
          epicId,
          taskId: input.taskId,
          kind: "merge",
          note: `merge ${input.repo}#${input.prNumber}`,
        })
        return { watchId, decisionId }
      })

      const find = Effect.fn("jstack.babysit.find")(function* (repo: string, prNumber: number) {
        const rows = yield* store.all(
          decodeWatches,
          "SELECT id, task_id, head_sha, state, checks, review FROM pr_watches WHERE repo = ? AND pr_number = ?",
          repo,
          prNumber,
        )
        const row = rows[0]
        if (row === undefined) {
          return yield* new NotFoundError({
            entity: "pr_watch",
            id: `${repo}#${prNumber}`,
            message: `no watch for ${repo}#${prNumber}`,
          })
        }
        return row
      })

      const save = (id: string, patch: { state: string; checks: string; review: string; headSha: string }) =>
        Effect.gen(function* () {
          const now = yield* store.stamp
          yield* store.run(
            "UPDATE pr_watches SET state = ?, checks = ?, review = ?, head_sha = ?, updated_at = ? WHERE id = ?",
            patch.state,
            patch.checks,
            patch.review,
            patch.headSha,
            now,
            id,
          )
        })

      const advance = Effect.fn("jstack.babysit.advance")(function* (event: string, body: string) {
        const payload = yield* decodePayload(body).pipe(
          Effect.mapError(() => new InvalidInputError({ message: "webhook body is not a PR event" })),
        )
        const repo = payload.repository.full_name
        const number =
          payload.pull_request?.number ?? payload.check_suite?.pull_requests[0]?.number
        if (number === undefined) {
          return yield* new InvalidInputError({ message: "event names no pull request" })
        }
        const row = yield* find(repo, number)
        let next = { state: row.state, checks: row.checks, review: row.review, headSha: row.head_sha }
        if (event === "pull_request" && payload.pull_request !== undefined) {
          const pull = payload.pull_request
          if (payload.action === "closed") {
            next = { ...next, state: pull.merged === true ? "merged" : "closed" }
          } else if (pull.head.sha !== row.head_sha) {
            // A new head voids every earlier proof and signal for this task.
            yield* store.run(
              "UPDATE proof_packets SET verified = 0 WHERE task_id = ? AND head_sha <> ?",
              row.task_id,
              pull.head.sha,
            )
            next = { state: "open", checks: "pending", review: "pending", headSha: pull.head.sha }
          }
        } else if (event === "check_suite" && payload.check_suite !== undefined) {
          const suite = payload.check_suite
          if (suite.head_sha === row.head_sha && suite.conclusion !== null) {
            next = { ...next, checks: suite.conclusion === "success" ? "success" : "failure" }
          }
        } else if (event === "pull_request_review" && payload.review !== undefined) {
          const state = payload.review.state.toLowerCase()
          if (state === "approved" || state === "changes_requested") next = { ...next, review: state }
        }
        const settled = settle({ state: next.state, checks: next.checks, review: next.review })
        yield* save(row.id, { ...next, state: settled.state })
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
