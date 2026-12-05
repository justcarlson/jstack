import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { InvalidInputError } from "../../app/errors"
import { GitHubGateway } from "../../app/github"

const world = () => {
  const urls: Array<string> = []
  const ctx = {
    signal: new AbortController().signal,
    accounts: { github: { token: "t" } },
    fetch: (input: string | URL | Request) => {
      urls.push(String(input))
      return Promise.resolve(new Response(JSON.stringify({ head: { sha: "abc" } })))
    },
  }
  return { urls, layer: GitHubGateway.live(ctx, "https://api.test") }
}

describe("GitHubGateway paths", () => {
  it.effect("refuses a repo or PR that could rewrite the request path, and sends nothing", () => {
    const { urls, layer } = world()
    return Effect.gen(function* () {
      const github = yield* GitHubGateway
      for (const [repo, pr] of [["o/r/../../x", 7], ["o/..", 7], ["../r", 7], ["o/r?x=1", 7], ["o/r", 0], ["o/r", 1.5]] as const) {
        expect(yield* Effect.flip(github.headSha(repo, pr))).toBeInstanceOf(InvalidInputError)
      }
      expect(urls).toEqual([])
      expect(yield* github.headSha("o/my-repo.js", 7)).toBe("abc")
      expect(urls).toEqual(["https://api.test/repos/o/my-repo.js/pulls/7"])
    }).pipe(Effect.provide(layer))
  })
})
