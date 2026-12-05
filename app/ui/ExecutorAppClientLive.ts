import type { Operation } from "apps"
import { Effect, Layer, Schema } from "effect"
import { ClientError, ExecutorAppClient } from "./ExecutorAppClient"
import type { TasteRoundView } from "./logic/types"


const Task = Schema.Struct({ id: Schema.String, title: Schema.String, status: Schema.String })
const ServerStatus = Schema.Struct({
  epicId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  stage: Schema.String,
  mode: Schema.String,
  rev: Schema.Number,
  tasks: Schema.Array(Task),
  pendingDecisions: Schema.Number,
})
const ServerEpics = Schema.Struct({
  epics: Schema.Array(Schema.Struct({ epicId: Schema.String, status: Schema.String })),
})
const ServerInbox = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      epicId: Schema.String,
      taskId: Schema.NullOr(Schema.String),
      note: Schema.String,
    }),
  ),
})
const ServerRound = Schema.Struct({
  roundId: Schema.String,
  epicId: Schema.String,
  round: Schema.Number,
  status: Schema.String,
  brief: Schema.String,
  pickedKey: Schema.NullOr(Schema.String),
  variants: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      direction: Schema.String,
      htmlPreview: Schema.String,
      verifiedMobile: Schema.Boolean,
      verifiedDesktop: Schema.Boolean,
      chosen: Schema.Boolean,
      family: Schema.NullOr(Schema.String),
    }),
  ),
})
const ServerWaves = Schema.Struct({
  waves: Schema.Array(
    Schema.Struct({
      waveId: Schema.String,
      ordinal: Schema.Number,
      status: Schema.String,
      tasks: Schema.Array(Task),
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

/** A merged task counts as done: the server moves `done` to `merged` after the PR lands. */
const isDone = (t: { readonly status: string }): boolean => t.status === "done" || t.status === "merged"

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
        catch: () => fail(`Could not read ${name}.`),
      })
    const read = <I extends object, A, E>(name: string, input: I, schema: Schema.Codec<A, E>) =>
      readEnvelope(name, input).pipe(Effect.flatMap((envelope) => unwrap(schema, envelope)))
    const write = <I extends object>(name: string, input: I) =>
      Effect.tryPromise({
        try: () => page.mutate(client.mutationReference<M<I>>(name), input, output),
        catch: () => fail(`Could not run ${name}.`),
      }).pipe(
        Effect.flatMap((envelope) => (envelope.ok ? Effect.void : Effect.fail(fail(envelope.error?.message ?? "The server refused the call.")))),
      )

    const toRound = (round: typeof ServerRound.Type): TasteRoundView => ({
      roundId: round.roundId,
      epicId: round.epicId,
      round: round.round,
      status: round.status,
      brief: round.brief,
      pickedKey: round.pickedKey,
      cards: round.variants.map((v) => ({
        key: v.key,
        direction: v.direction,
        verified: v.verifiedMobile && v.verifiedDesktop,
        chosen: v.chosen,
        family: v.family,
        preview: v.htmlPreview,
      })),
    })

    return ExecutorAppClient.of({
      epic: Effect.gen(function* () {
        const { epics } = yield* read("list_epics", {}, ServerEpics)
        const active = epics.find((e) => e.status !== "done" && e.status !== "aborted")
        if (active === undefined) return null
        const s = yield* read("epic_status", { epic_id: active.epicId }, ServerStatus)
        return {
          epicId: s.epicId,
          title: s.title,
          status: s.status,
          stage: s.stage,
          mode: s.mode,
          rev: s.rev,
          tasksDone: s.tasks.filter(isDone).length,
          tasksTotal: s.tasks.length,
          pendingDecisions: s.pendingDecisions,
        }
      }),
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
      hindsight: read("report", {}, ServerReport).pipe(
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
      resolveGate: ({ id, outcome, note }) => write("resolve_gate", { decision_id: id, outcome, note }),
      pickTaste: (input) =>
        write("pick_taste", {
          epic_id: input.epicId,
          round_id: input.roundId,
          variant_key: input.variantKey,
          steer: input.steer,
        }).pipe(
          Effect.flatMap(() => read("get_taste_round", { epic_id: input.epicId, round_id: input.roundId }, ServerRound)),
          Effect.map(toRound),
        ),
      steer: ({ epicId, rev, note }) => write("steer", { epic_id: epicId, expected_rev: rev, note }),
    })
  }),
)
