import { createVerify, generateKeyPairSync } from "node:crypto"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Schema } from "effect"
import { InvalidInputError } from "../../app/errors"
import { GitHubGateway, pemToPkcs8, pkcs1ToPkcs8, signAppJwt } from "../../app/github"

const parts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const PULL = JSON.stringify({ head: { sha: "abc" }, base: { ref: "main", repo: { default_branch: "main" } }, body: null, state: "open" })
const world = (github: { privateKey: string; appId?: string }) => {
  const calls: Array<{ url: string; auth: string }> = []
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const auth = String(new Headers(init?.headers).get("authorization"))
    calls.push({ url, auth })
    return Promise.resolve(new Response(url.endsWith("/installation") ? '{"id":5}' : url.endsWith("/access_tokens") ? '{"token":"inst-token"}' : PULL))
  }
  return { calls, layer: GitHubGateway.live({ signal: new AbortController().signal, fetch, github }, "https://api.test") }
}

describe("GitHubGateway", () => {
  it.effect("refuses a repo or PR that could rewrite the request path, and sends nothing", () => {
    const { calls, layer } = world({ privateKey: "t" })
    return Effect.gen(function* () {
      const github = yield* GitHubGateway
      for (const [repo, pr] of [["o/r/../../x", 7], ["o/..", 7], ["../r", 7], ["o/r?x=1", 7], ["o/r", 0], ["o/r", 1.5]] as const)
        expect(yield* Effect.flip(github.headSha(repo, pr))).toBeInstanceOf(InvalidInputError)
      expect(calls).toEqual([])
      expect(yield* github.headSha("o/my-repo.js", 7)).toBe("abc")
      expect(calls).toEqual([{ url: "https://api.test/repos/o/my-repo.js/pulls/7", auth: "Bearer t" }])
    }).pipe(Effect.provide(layer))
  })

  it.effect("wraps PKCS#1 as PKCS#8 and signs an RS256 JWT a public key verifies", () => Effect.gen(function* () {
      const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
      const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString()
      expect(Buffer.from(pkcs1ToPkcs8(privateKey.export({ type: "pkcs1", format: "der" }))).equals(privateKey.export({ type: "pkcs8", format: "der" }))).toBe(true)
      expect(Option.isSome(pemToPkcs8(pem))).toBe(true)
      expect(Option.isNone(pemToPkcs8("not a key"))).toBe(true)
      expect(Option.isSome(pemToPkcs8(pem.replaceAll("\n", "\\n")))).toBe(true)
      expect(Option.isNone(pemToPkcs8("-----BEGIN PRIVATE KEY-----\n!!!\n-----END PRIVATE KEY-----"))).toBe(true)
      const jwt = yield* signAppJwt({ appId: "42", privateKey: pem, nowMs: 1_700_000_000_000 })
      const [header, payload, signature] = jwt.split(".")
      expect(parts(Buffer.from(header ?? "", "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" })
      expect(parts(Buffer.from(payload ?? "", "base64url").toString())).toEqual({ iat: 1_699_999_940, exp: 1_700_000_540, iss: "42" })
      expect(createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature ?? "", "base64url"))).toBe(true)
    }))

  it.effect("with an app id it trades the JWT for an installation token once, then calls with that token", () => {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    const { calls, layer } = world({ privateKey: pem, appId: "4242" })
    return Effect.gen(function* () {
      const github = yield* GitHubGateway
      yield* github.headSha("o/r", 7)
      yield* github.headSha("o/r", 7)
      expect(calls.map((c) => c.url.replace("https://api.test", ""))).toEqual(["/repos/o/r/installation", "/app/installations/5/access_tokens", "/repos/o/r/pulls/7", "/repos/o/r/pulls/7"])
      expect(calls.map((c) => c.auth.startsWith("Bearer ey"))).toEqual([true, true, false, false])
      expect(calls[3]?.auth).toBe("Bearer inst-token")
    }).pipe(Effect.provide(layer))
  })
})
