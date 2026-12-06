import type { JsonValue } from "apps"
import { Effect, Layer, Schema } from "effect"
import { ClimbService } from "./climb"
import { GitHubGateway } from "./github"
import { PrBabysitter } from "./babysit"
import { EpicLifecycle } from "./epic-lifecycle"
import { ModelClient } from "./model-client"
import { ProofVerifier } from "./proof"
import { type PolicyConfig, makePolicy } from "./policy"
import { type ExecutorCtx, EpicStore } from "./store"
import { TasteFanout, TasteVerifier } from "./taste-fanout"
import { EpicViews } from "./status"

/** The plain-JSON answer every tool returns. No Effect type crosses this boundary. */
export interface Envelope {
  readonly ok: boolean
  readonly value?: JsonValue
  readonly error?: { readonly tag: string; readonly message: string }
}

/** Check that an encoded value is plain JSON. Schema does the work, so no JSON text is parsed. */
const toJson = Schema.decodeUnknownEffect(Schema.MutableJson)

const failure = (tag: string, message: string): Envelope => ({ ok: false, error: { tag, message } })

/**
 * Run one Effect at the edge. The result is encoded through `codec`; a typed failure becomes
 * `{ ok: false, error }` and a defect becomes `UnknownError`. The promise never rejects on
 * a domain failure, and it aborts when `signal` fires.
 */
export const runJson = <A, I, E extends { readonly _tag: string; readonly message: string }, R>(
  codec: Schema.Codec<A, I>,
  effect: Effect.Effect<A, E, R>,
  layer: Layer.Layer<R>,
  signal: AbortSignal,
): Promise<Envelope> =>
  effect.pipe(
    Effect.flatMap((value) => Schema.encodeUnknownEffect(codec)(value)),
    Effect.flatMap((encoded) => toJson(encoded)),
    Effect.map((value): Envelope => ({ ok: true, value })),
    // Provide first: a layer that fails to build is a defect, and `catchDefect` below must see it.
    Effect.provide(layer),
    Effect.catch((error) =>
      // The edge reports the tag as plain data; no caller branches on it.
      // oxlint-disable-next-line executor/no-manual-tag-check, executor/no-unknown-error-message
      Effect.succeed(failure(error._tag, error.message)),
    ),
    Effect.catchDefect(() => Effect.succeed(failure("UnknownError", "unexpected failure"))),
    (program) => Effect.runPromise(program, { signal }),
  )

export type JstackServices =
  | EpicStore
  | ProofVerifier
  | GitHubGateway
  | PrBabysitter
  | EpicLifecycle
  | TasteFanout
  | ClimbService
  | EpicViews

export interface LiveOptions {
  readonly githubApi: string
  readonly modelBase: string
  /** Replaces the HTTP model client, such as a private model hub. */
  readonly models?: Layer.Layer<ModelClient> | undefined
  /** The numeric id of this GitHub App. The babysitter ignores check runs it made itself. */
  readonly selfAppId?: number | undefined
  /** Required-check rules and protected globs; defaults to the public jstack-only policy. */
  readonly policy?: PolicyConfig | undefined
}

/** Wire every service over one invocation's plain context. */
export const liveLayer = (ctx: ExecutorCtx, options: LiveOptions): Layer.Layer<JstackServices> => {
  const store = EpicStore.layer(ctx.sql)
  const github = GitHubGateway.live(ctx, options.githubApi)
  const models = options.models ?? ModelClient.http(ctx, options.modelBase)
  const base = Layer.merge(store, github)
  return Layer.mergeAll(
    store,
    github,
    ProofVerifier.layer.pipe(Layer.provide(base)),
    PrBabysitter.layer({ selfAppId: options.selfAppId, policy: options.policy ?? makePolicy() }).pipe(Layer.provide(base)),
    EpicLifecycle.layer.pipe(Layer.provide(store)),
    TasteFanout.layer.pipe(Layer.provide(Layer.mergeAll(store, models, TasteVerifier.static))),
    ClimbService.layer.pipe(Layer.provide(store)),
    EpicViews.layer.pipe(Layer.provide(store)),
  )
}
