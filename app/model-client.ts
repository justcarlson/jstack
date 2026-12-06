import { Context, Effect, Layer, Predicate, Schema } from "effect"
import { ModelCallError } from "./errors"
import type { ExecutorCtx } from "./store"

const FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|[/:])claude/i, "anthropic"],
  [/(^|[/:])gemini/i, "google"],
  [/(^|[/:])(gpt|o\d|codex)/i, "openai"],
  [/(^|[/:])qwen/i, "qwen"],
]

/** Map a model id to its vendor family. An unknown id is its own family. */
export const familyOf = (model: string): string => {
  const id = model.trim()
  return FAMILIES.find(([pattern]) => pattern.test(id))?.[1] ?? id.toLowerCase()
}

const FINAL_ERRORS = new Set(["NetworkRefused", "AbortError"])

/** A transport error that a retry cannot fix: the network refused the call, or the caller aborted it. */
const isFinal = (error: unknown): boolean =>
  Predicate.isObject(error) &&
  ((Predicate.hasProperty(error, "name") && typeof error.name === "string" && FINAL_ERRORS.has(error.name)) ||
    Predicate.isTagged(error, "NetworkRefused"))

const modelHostUnset = (baseUrl: string): boolean => {
  const url = baseUrl.trim()
  return url === "" || /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*\.)?invalid([:/?#]|$)/i.test(url)
}

const ChatReply = Schema.Struct({
  choices: Schema.Array(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) })),
})
const decodeChat = (body: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(ChatReply))(body).pipe(
    Effect.flatMap((reply) => {
      const first = reply.choices[0]
      return first === undefined
        ? Effect.fail(new ModelCallError({ status: 502, retryable: false, message: "model sent no choice" }))
        : Effect.succeed(first.message.content)
    }),
    Effect.catchTag("SchemaError", () =>
      Effect.fail(
        new ModelCallError({ status: 502, retryable: false, message: "model sent an unreadable body" }),
      ),
    ),
  )

export class ModelClient extends Context.Service<
  ModelClient,
  {
    readonly complete: (model: string, prompt: string) => Effect.Effect<string, ModelCallError>
  }
>()("jstack/ModelClient") {
  /** Chat-completions client for an OpenAI-compatible gateway at `baseUrl`. */
  static http = (
    ctx: Pick<ExecutorCtx, "fetch" | "signal">,
    baseUrl: string,
  ): Layer.Layer<ModelClient> =>
    Layer.succeed(
      ModelClient,
      ModelClient.of({
        complete: (model, text) =>
          modelHostUnset(baseUrl)
            ? Effect.fail(
                new ModelCallError({
                  status: 0,
                  retryable: false,
                  message: "model gateway is not configured",
                }),
              )
            : Effect.tryPromise({
            try: async () => {
              const response = await ctx.fetch(`${baseUrl}/chat/completions`, {
                method: "POST",
                signal: ctx.signal,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ model, messages: [{ role: "user", content: text }] }),
              })
              return { status: response.status, body: await response.text() }
            },
            catch: (error) =>
              new ModelCallError({
                status: 0,
                retryable: !isFinal(error),
                message: "model request failed",
              }),
          }).pipe(
            Effect.flatMap((reply) => {
              if (reply.status >= 200 && reply.status < 300) return decodeChat(reply.body)
              return Effect.fail(
                new ModelCallError({
                  status: reply.status,
                  retryable: reply.status === 429 || reply.status >= 500,
                  message: `model answered ${reply.status}`,
                }),
              )
            }),
          ),
      }),
    )

  /** Scripted client for tests: each call takes the next reply, or fails with it. */
  static scripted = (
    replies: Array<string | ModelCallError>,
    calls: { count: number } = { count: 0 },
  ): Layer.Layer<ModelClient> =>
    Layer.succeed(
      ModelClient,
      ModelClient.of({
        complete: () =>
          Effect.suspend(() => {
            calls.count += 1
            const next = replies.shift()
            if (next === undefined) {
              return Effect.fail(
                new ModelCallError({ status: 500, retryable: false, message: "no scripted reply" }),
              )
            }
            return typeof next === "string" ? Effect.succeed(next) : Effect.fail(next)
          }),
      }),
    )
}
