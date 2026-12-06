import type { Operation } from "apps"
import { Effect, Layer, Match, Option, Schema } from "effect"
import { ClientError, ExecutorAppClient } from "./ExecutorAppClient"
import { ServerClimbStatus, toClimbView } from "./logic/climb"
import {
  ServerEpics,
  ServerInbox,
  ServerRound,
  ServerStatus,
  ServerSteer,
  ServerTask,
  actionable,
  isDone,
  pickDefault,
  toOption,
  toRound,
  toSummary,
} from "./serverView"

const ServerWaves = Schema.Struct({
  waves: Schema.Array(
    Schema.Struct({
      waveId: Schema.String,
      ordinal: Schema.Number,
      status: Schema.String,
      tasks: Schema.Array(ServerTask),
    }),
  ),
})
const ServerLeases = Schema.Struct({
  leases: Schema.Array(
    Schema.Struct({
      leaseId: Schema.String,
      taskId: Schema.String,
      runnerId: Schema.String,
      harness: Schema.String,
      status: Schema.String,
      expiresAt: Schema.String,
      expired: Schema.Boolean,
    }),
  ),
})
const ServerReport = Schema.Struct({
  topCategories: Schema.Array(Schema.Struct({ category: Schema.String, count: Schema.Number })),
  latestDigest: Schema.NullOr(
    Schema.Struct({ digestId: Schema.String, createdAt: Schema.String, summary: Schema.String }),
  ),
})

interface Envelope {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly tag: string; readonly message: string } | undefined
}
type Q<I> = Operation<I, Envelope, "query">
type M<I> = Operation<I, Envelope, "mutation">

const fail = (message: string) => new ClientError({ message })

/** The tagged failures the host bridge throws. Each names one fix the user can make. */
const UiError = Schema.Union([
  Schema.TaggedStruct("UiUnauthorized", {}),
  Schema.TaggedStruct("UiForbidden", {}),
  Schema.TaggedStruct("UiDeploymentChanged", {}),
  Schema.TaggedStruct("UiFailed", {
    reason: Schema.Literals(["unavailable", "operation_failed", "account_required"]),
  }),
])
const decodeUiError = Schema.decodeUnknownOption(UiError)

const uiMessage = (name: string): ((error: typeof UiError.Type) => string) =>
  Match.type<typeof UiError.Type>().pipe(
    Match.tag("UiForbidden", () => "Only a signed-in human operator can perform this action."),
    Match.tag("UiUnauthorized", () => "Sign in again to continue."),
    Match.tag("UiDeploymentChanged", () => "A newer version of jstack was deployed. Reload the page."),
    Match.tag("UiFailed", ({ reason }) =>
      reason === "account_required"
        ? "Link your operator account in Executor to continue."
        : reason === "unavailable"
          ? "jstack is temporarily unavailable. Try again."
          : `Could not run ${name}.`,
    ),
    Match.exhaustive,
  )

/** A thrown bridge failure as the one error a page sees. An unknown cause keeps the plain fallback. */
const bridgeError = (name: string, fallback: string) => (cause: unknown) =>
  fail(Option.match(decodeUiError(cause), { onNone: () => fallback, onSome: uiMessage(name) }))

/**
 * The live client: `apps/client` over the host bridge. The imports are dynamic,
 * so the pages of a demo or a terminal never load them.
 */
export const ExecutorAppClientLive = Layer.effect(
  ExecutorAppClient,
  Effect.gen(function* () {
    const [client, apps] = yield* Effect.tryPromise({
      try: () => Promise.all([import("apps/client"), import("apps")]),
      catch: () => fail("The app bridge is not available."),
    })
    const page = client.createAppClient()
    yield* Effect.addFinalizer(() => Effect.promise(() => page.dispose()))
    const output = apps.object({
      ok: apps.boolean(),
      value: apps.json().optional(),
      error: apps.object({ tag: apps.string(), message: apps.string() }).optional(),
    })

    // Every tool answers `{ ok, value | error }`; a failed call is an `ok: false`, not a throw.
    const unwrap = <A, I>(schema: Schema.Codec<A, I>, envelope: Envelope) =>
      envelope.ok
        ? Schema.decodeUnknownEffect(schema)(envelope.value).pipe(Effect.mapError(() => fail("The server answered in an unknown shape.")))
        : Effect.fail(fail(envelope.error?.message ?? "The server refused the call."))
    const readEnvelope = <I extends object>(name: string, input: I) =>
      Effect.tryPromise({
        try: () => page.query(client.queryReference<Q<I>>(name), input, output),
        catch: bridgeError(name, `Could not read ${name}.`),
      })
    const read = <I extends object, A, E>(name: string, input: I, schema: Schema.Codec<A, E>) =>
      readEnvelope(name, input).pipe(Effect.flatMap((envelope) => unwrap(schema, envelope)))
    // A mutation answers the same envelope; `schema` decodes the value a caller needs back.
    const write = <I extends object, A, E>(name: string, input: I, schema: Schema.Codec<A, E>) =>
      Effect.tryPromise({
        try: () => page.mutate(client.mutationReference<M<I>>(name), input, output),
        catch: bridgeError(name, `Could not run ${name}.`),
      }).pipe(Effect.flatMap((envelope) => unwrap(schema, envelope)))

    // An epic the server does not know answers NotFoundError: that is "no epic".
    const statusOf = (epicId: string) =>
      readEnvelope("status", { epic_id: epicId }).pipe(
        Effect.flatMap((envelope) =>
          !envelope.ok && envelope.error?.tag === "NotFoundError"
            ? Effect.succeed(null)
            : unwrap(ServerStatus, envelope).pipe(Effect.map(toSummary)),
        ),
      )
    const listed = Effect.all({ list: read("list_epics", {}, ServerEpics), gates: read("inbox", {}, ServerInbox) }).pipe(
      Effect.map(({ list, gates }) => actionable(list.epics, new Set(gates.items.map((i) => i.epicId)))),
    )

    return ExecutorAppClient.of({
      epic: listed.pipe(
        Effect.flatMap((epics) => {
          const pick = pickDefault(epics)
          return pick === undefined ? Effect.succeed(null) : statusOf(pick.epicId)
        }),
      ),
      epics: listed.pipe(Effect.map((epics) => epics.map(toOption))),
      epicStatus: statusOf,
      inbox: read("inbox", {}, ServerInbox).pipe(
        Effect.map(({ items }) =>
          items.map((i) => ({ id: i.id, kind: i.kind, epicId: i.epicId, taskId: i.taskId, title: i.note, note: i.kind })),
        ),
      ),
      tasteRound: (epicId) =>
        readEnvelope("get_taste_round", { epic_id: epicId }).pipe(
          Effect.flatMap((envelope) =>
            // An epic with no showcase answers NotFoundError: that is "no round".
            // Transport, store and decode failures stay failures.
            !envelope.ok && envelope.error?.tag === "NotFoundError"
              ? Effect.succeed(null)
              : unwrap(ServerRound, envelope).pipe(Effect.map(toRound)),
          ),
        ),
      waves: (epicId) =>
        read("list_waves", { epic_id: epicId }, ServerWaves).pipe(
          Effect.map(({ waves }) =>
            waves.map((w) => {
              const tasks = w.tasks.map((t) => ({ ...t, status: isDone(t) ? "done" : t.status }))
              const done = tasks.filter(isDone).length
              return {
                waveId: w.waveId,
                // The server counts waves from 1, the page from 0.
                ordinal: Math.max(0, w.ordinal - 1),
                status: tasks.length > 0 && done === tasks.length ? "done" : w.status === "active" ? "running" : w.status,
                tasks,
                council: null,
                // The server keeps no ledger list here, so each task stands for one review row.
                ledger: tasks.map((t, i) => ({
                  id: t.id,
                  reviewer: "council",
                  round: i + 1,
                  severity: "should",
                  decision: isDone(t) ? "accepted" : "open",
                  text: t.title,
                })),
                proof:
                  tasks.length === 0
                    ? null
                    : { state: done === tasks.length ?("verified" as const) : ("blocked" as const), proven: null, head: null },
              }
            }),
          ),
        ),
      leases: read("list_leases", {}, ServerLeases).pipe(
        Effect.map(({ leases }) =>
          leases.map((l) => ({
            leaseId: l.leaseId,
            runnerId: l.runnerId,
            harness: l.harness,
            taskId: l.taskId,
            status: l.status,
            expiresAt: l.expiresAt,
            expired: l.expired,
            note: l.expired ? "lease expired" : "pulling work",
          })),
        ),
      ),
      hindsight: read("hindsight_report", {}, ServerReport).pipe(
        Effect.map(({ latestDigest, topCategories }) =>
          latestDigest === null
            ? []
            : [
                {
                  digestId: latestDigest.digestId,
                  createdAt: latestDigest.createdAt,
                  title: "Nightly digest",
                  summary: latestDigest.summary,
                  categories: topCategories,
                },
              ],
        ),
      ),
      climbStatus: (climbId) =>
        readEnvelope("climb_status", climbId === undefined ? {} : { climb_id: climbId }).pipe(
          Effect.flatMap((envelope) =>
            // No climb yet answers NotFoundError: that is "no climb", not a failure.
            !envelope.ok && envelope.error?.tag === "NotFoundError"
              ? Effect.succeed(null)
              : unwrap(ServerClimbStatus, envelope).pipe(Effect.map(toClimbView)),
          ),
        ),
      resolveGate: ({ id, outcome, note }) =>
        write("resolve_gate", { decision_id: id, outcome, note }, Schema.Unknown).pipe(Effect.asVoid),
      pickTaste: (input) =>
        write(
          "pick_taste",
          { epic_id: input.epicId, round_id: input.roundId, variant_key: input.variantKey, steer: input.steer },
          ServerRound,
        ).pipe(Effect.map(toRound)),
      steer: ({ epicId, rev, note }) => write("steer", { epic_id: epicId, expected_rev: rev, note }, ServerSteer),
    })
  }),
)
