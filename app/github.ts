import { Context, Effect, Layer, Schema } from "effect"
import { GitHubError, InvalidInputError } from "./errors"
import type { VerifiedProof } from "./proof"
import type { ExecutorCtx, GateClearance } from "./store"

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** Only `owner/name` and a positive PR number may reach a request path. */
const pullPath = (repo: string, pr: number): Effect.Effect<string, InvalidInputError> =>
  REPO.test(repo) && !repo.split("/").some((part) => part === "." || part === "..")
    ? Number.isInteger(pr) && pr > 0
      ? Effect.succeed(`/repos/${repo}/pulls/${pr}`)
      : Effect.fail(new InvalidInputError({ message: "pull request number must be a positive integer" }))
    : Effect.fail(new InvalidInputError({ message: "repo must look like owner/name" }))

const PullResponse = Schema.Struct({ head: Schema.Struct({ sha: Schema.String }) })
const MergeResponse = Schema.Struct({ sha: Schema.String })
const decodePull = Schema.decodeUnknownEffect(Schema.fromJsonString(PullResponse))
const decodeMerge = Schema.decodeUnknownEffect(Schema.fromJsonString(MergeResponse))

export class GitHubGateway extends Context.Service<
  GitHubGateway,
  {
    readonly headSha: (
      repo: string,
      pr: number,
    ) => Effect.Effect<string, GitHubError | InvalidInputError>
    /** Merging demands a verified proof and a cleared gate: neither can be built outside this app. */
    readonly merge: (
      repo: string,
      pr: number,
      proof: VerifiedProof,
      gate: GateClearance,
    ) => Effect.Effect<{ readonly sha: string }, GitHubError | InvalidInputError>
  }
>()("jstack/GitHubGateway") {
  static live = (
    ctx: Pick<ExecutorCtx, "fetch" | "signal" | "accounts">,
    apiBase: string,
  ): Layer.Layer<GitHubGateway> => {
    const request = (method: string, path: string, body?: string) =>
      Effect.tryPromise({
        try: () =>
          ctx.fetch(`${apiBase}${path}`, {
            method,
            signal: ctx.signal,
            headers: {
              accept: "application/vnd.github+json",
              authorization: `Bearer ${ctx.accounts.github.token}`,
              "content-type": "application/json",
              "user-agent": "jstack",
            },
            ...(body === undefined ? {} : { body }),
          }).then(async (response) => ({ status: response.status, text: await response.text() })),
        catch: () => new GitHubError({ status: 0, message: "github request failed" }),
      }).pipe(
        Effect.flatMap((reply) =>
          reply.status >= 200 && reply.status < 300
            ? Effect.succeed(reply.text)
            : Effect.fail(
                new GitHubError({ status: reply.status, message: `github answered ${reply.status}` }),
              ),
        ),
      )
    const badBody = () => new GitHubError({ status: 502, message: "github sent an unreadable body" })
    return Layer.succeed(
      GitHubGateway,
      GitHubGateway.of({
        headSha: Effect.fn("jstack.github.headSha")(function* (repo: string, pr: number) {
          const path = yield* pullPath(repo, pr)
          const text = yield* request("GET", path)
          const pull = yield* decodePull(text).pipe(Effect.mapError(badBody))
          return pull.head.sha
        }),
        merge: Effect.fn("jstack.github.merge")(function* (
          repo: string,
          pr: number,
          proof: VerifiedProof,
          _gate: GateClearance,
        ) {
          // GitHub refuses the merge itself when the head moved after the proof.
          const path = yield* pullPath(repo, pr)
          const text = yield* request(
            "PUT",
            `${path}/merge`,
            JSON.stringify({ sha: proof.headSha, merge_method: "squash" }),
          )
          const merged = yield* decodeMerge(text).pipe(Effect.mapError(badBody))
          return { sha: merged.sha }
        }),
      }),
    )
  }

  /** In-memory gateway for tests. `merges` records every accepted merge. */
  static fake = (state: {
    readonly headSha: string
    readonly merges: Array<{ repo: string; pr: number; sha: string }>
  }): Layer.Layer<GitHubGateway> =>
    Layer.succeed(
      GitHubGateway,
      GitHubGateway.of({
        headSha: () => Effect.succeed(state.headSha),
        merge: (repo, pr, proof) =>
          Effect.sync(() => {
            state.merges.push({ repo, pr, sha: proof.headSha })
            return { sha: proof.headSha }
          }),
      }),
    )
}

const encoder = new TextEncoder()
const SIGNATURE = /^sha256=([0-9a-f]{64})$/i

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2))
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** Verify `X-Hub-Signature-256` with Web Crypto. `subtle.verify` compares in constant time. */
export const verifyGithubSignature = Effect.fn("jstack.verifyGithubSignature")(function* (
  body: string,
  header: string | undefined,
  secret: string,
) {
  const match = header === undefined ? null : SIGNATURE.exec(header)
  if (match === null || match[1] === undefined) {
    return yield* new InvalidInputError({ message: "missing or malformed webhook signature" })
  }
  const signature = hexToBytes(match[1])
  const valid = yield* Effect.tryPromise({
    try: async () => {
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      )
      return crypto.subtle.verify("HMAC", key, signature, encoder.encode(body))
    },
    catch: () => new InvalidInputError({ message: "webhook signature check failed" }),
  })
  if (!valid) return yield* new InvalidInputError({ message: "webhook signature does not match" })
})
