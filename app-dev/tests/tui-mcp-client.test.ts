import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { ExecutorAppClient } from "../../app/ui/ExecutorAppClient"
import { checkLive, clientLayer, type ConfigSources, type FetchLike, NOT_CONFIGURED, resolveClientConfig } from "../../tui/ExecutorMcpClientLive"

const Call = Schema.Struct({ path: Schema.String, input: Schema.Unknown })
const Body = Schema.fromJsonString(Schema.Struct({ id: Schema.optionalKey(Schema.Number), method: Schema.String, params: Schema.optionalKey(Schema.Struct({ arguments: Schema.optionalKey(Schema.Struct({ calls: Call })) })) }))
const decodeBody = Schema.decodeUnknownSync(Body)
const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...headers } })
const gate = { ok: true, value: { items: [{ id: "g1", kind: "hard_gate", epicId: "e1", taskId: null, note: "Approve it" }] } }
const result = (path: string, ok: boolean, value: unknown) => ({ structuredContent: { status: "completed", execution: { ok: true, value: { path, ok, ...(ok ? { value } : { error: value }) } } } }) // the Executor V2 envelope

/** An Executor stand-in. `answer` shapes each tool result by tool name; `expire` drops the first session once. */
const server = (answer: (tool: string) => unknown, opts: { sse?: boolean; expire?: boolean } = {}) => {
  const seen: Array<{ auth: string | null; session: string | null; method: string; path: string | undefined }> = []
  let expire = opts.expire === true
  const fetchImpl: FetchLike = async (_url, init) => {
    const [h, body] = [new Headers(init.headers), decodeBody(init.body)], path = body.params?.arguments?.calls.path
    seen.push({ auth: h.get("authorization"), session: h.get("mcp-session-id"), method: body.method, path })
    if (body.method === "initialize") return json({ jsonrpc: "2.0", id: body.id, result: {} }, { "mcp-session-id": `s${seen.length}` })
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
    if (expire && h.get("mcp-session-id") === "s1") {
      expire = false
      return new Response("gone", { status: 404 })
    }
    const message = { jsonrpc: "2.0", id: body.id, result: answer(path?.replace("tools.jstack.", "") ?? "") }
    return opts.sse === true ? new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, { headers: { "content-type": "text/event-stream" } }) : json(message)
  }
  return { seen, fetchImpl }
}
const ok = (value: unknown) => (tool: string) => result(tool, true, value)
const live = { kind: "live", host: "https://exec.example/", token: "tok" } as const
const use = <A, E>(fetchImpl: FetchLike, f: (c: typeof ExecutorAppClient.Service) => Effect.Effect<A, E>) =>
  Effect.gen(function* () { return yield* f(yield* ExecutorAppClient) }).pipe(Effect.provide(clientLayer(live, fetchImpl)))

describe("the live MCP client", () => {
  it.effect("reads JSON or an event stream with a bearer token, one session and the call meta-tool", () => Effect.gen(function* () {
      const s = server(ok(gate))
      expect(yield* use(s.fetchImpl, (c) => c.inbox)).toEqual([{ id: "g1", kind: "hard_gate", epicId: "e1", taskId: null, title: "Approve it", note: "hard_gate" }])
      expect(s.seen.map((r) => r.method)).toEqual(["initialize", "notifications/initialized", "tools/call"])
      expect(s.seen[2]).toMatchObject({ auth: "Bearer tok", session: "s1", path: "tools.jstack.inbox" })
      expect(yield* use(server(ok(gate), { sse: true }).fetchImpl, (c) => c.inbox)).toHaveLength(1)
    }))

  it.effect("starts a new session once after a 404", () => Effect.gen(function* () {
      const s = server(ok(gate), { expire: true })
      expect(yield* use(s.fetchImpl, (c) => c.inbox)).toHaveLength(1)
      expect(s.seen.filter((r) => r.method === "initialize")).toHaveLength(2)
    }))

  it.effect("a jstack error and an Executor error are ClientErrors; NotFoundError is no round", () => Effect.gen(function* () {
      const stale = server(ok({ ok: false, error: { tag: "NotFoundError", message: "stale rev" } }))
      expect(yield* use(stale.fetchImpl, (c) => c.steer({ epicId: "e1", rev: 1, note: "n" })).pipe(Effect.flip)).toMatchObject({ _tag: "ClientError", message: "stale rev" })
      expect(yield* use(stale.fetchImpl, (c) => c.tasteRound("e1"))).toBeNull()
      const flip = (sc: unknown) => use(server(() => ({ structuredContent: sc })).fetchImpl, (c) => c.inbox).pipe(Effect.flip)
      expect(yield* use(server((tool) => result(tool, false, { message: "no such tool" })).fetchImpl, (c) => c.inbox).pipe(Effect.flip)).toMatchObject({ message: "no such tool" })
      expect(yield* Effect.all([flip({ status: "completed", execution: { ok: false, error: { message: "boom" } } }), flip({ status: "approval-required" })])).toMatchObject([{ message: "boom" }, { message: "Executor needs approval for this call." }])
      expect(yield* use(server((t) => ({ structuredContent: result(t, true, gate).structuredContent.execution.value })).fetchImpl, (c) => c.inbox)).toHaveLength(1) // bare, no `execution`
    }))

  it.effect("reads the epic through `status` and the digest through `hindsight_report`", () => Effect.gen(function* () {
    const values: Record<string, unknown> = {
      list_epics: { epics: [{ epicId: "e1", title: "E", status: "active", stage: "wave_running" }] }, inbox: gate.value,
      status: { epicId: "e1", title: "E", status: "active", stage: "wave_running", mode: "full_auto", rev: 3, tasks: [{ id: "t", title: "T", status: "merged" }], pendingDecisions: 2 },
      hindsight_report: { topCategories: [{ category: "c", count: 2 }], latestDigest: { digestId: "d", createdAt: "now", summary: "s" } },
    }
    const s = server((tool) => result(tool, true, { ok: true, value: values[tool] }))
    expect(yield* use(s.fetchImpl, (c) => c.epic)).toMatchObject({ epicId: "e1", rev: 3, tasksDone: 1, tasksTotal: 1, pendingDecisions: 2 })
    expect(yield* use(s.fetchImpl, (c) => c.hindsight)).toEqual([{ digestId: "d", createdAt: "now", title: "Nightly digest", summary: "s", categories: [{ category: "c", count: 2 }] }])
    expect(s.seen.map((r) => r.path)).toEqual([undefined, undefined, "tools.jstack.list_epics", "tools.jstack.inbox", "tools.jstack.status", undefined, undefined, "tools.jstack.hindsight_report"])
  }))

  it.effect("a refused gate write points to the web UI, and other failures keep their own words", () => Effect.gen(function* () {
      const resolve = (fetchImpl: FetchLike) => use(fetchImpl, (c) => c.resolveGate({ id: "g1", outcome: "cleared", note: "" })).pipe(Effect.flip)
      for (const s of [server(() => ({ structuredContent: { status: "approval-required" } })), server(ok({ ok: false, error: { tag: "HumanGateRequiredError", message: "blocked: not a human" } })), server(ok({ ok: false, error: { tag: "HumanGateRequiredError", message: "Only a signed-in human operator can clear or deny a gate." } })), server(() => ({ structuredContent: { status: "completed", execution: { ok: false, error: { _tag: "HostToolBlocked" } } } }))]) expect(yield* resolve(s.fetchImpl)).toMatchObject({ message: expect.stringContaining("Soft Linen web UI") })
      expect(yield* resolve(server(ok({ ok: false, error: { tag: "NotFoundError", message: "no such gate" } })).fetchImpl)).toMatchObject({ message: "no such gate" })
    }))

  it.effect("--check sums up epic, inbox and digest, and reports a refusal as ok: false", () => Effect.gen(function* () {
      const run = (s: ReturnType<typeof server>) => checkLive.pipe(Effect.provide(clientLayer(live, s.fetchImpl)))
      const values: Record<string, unknown> = { list_epics: { epics: [] }, inbox: gate.value, hindsight_report: { topCategories: [], latestDigest: null } }
      expect(yield* run(server((tool) => result(tool, true, { ok: true, value: values[tool] })))).toEqual({ ok: true, epic: null, inbox: 1, hindsight: 0 })
      expect(yield* run(server(ok({ ok: false, error: { tag: "X", message: "nope" } })))).toEqual({ ok: false, error: "nope" })
    }))
})

describe("client config", () => {
  const src = (over: Partial<ConfigSources>, files: Record<string, string> = {}): ConfigSources => ({ argv: [], env: {}, configDir: "/cfg", readText: (p) => files[p] ?? null, ...over })

  it.effect("fails fast without host and token; only --demo selects demo data", () => Effect.gen(function* () {
      expect(yield* resolveClientConfig(src({})).pipe(Effect.flip)).toMatchObject({ message: NOT_CONFIGURED })
      expect(yield* resolveClientConfig(src({ argv: ["--host", "https://h"] })).pipe(Effect.flip)).toMatchObject({ message: NOT_CONFIGURED })
      expect(yield* resolveClientConfig(src({ argv: ["--demo"] }))).toEqual({ kind: "demo" })
    }))

  it.effect("takes flag, then env, then file, and trims the token", () => Effect.gen(function* () {
      const files = { "/cfg/host": "https://file\n", "/cfg/token": " from-file \n" }, cfg = (host: string, token: string) => ({ kind: "live", host, token })
      expect(yield* resolveClientConfig(src({}, files))).toEqual(cfg("https://file", "from-file"))
      expect(yield* resolveClientConfig(src({ env: { EXECUTOR_API_KEY: "key" }, argv: ["--host=https://flag"] }, files))).toEqual(cfg("https://flag", "key"))
      expect(yield* resolveClientConfig(src({ env: { EXECUTOR_TOKEN: "t" } }, { "/cfg/config.json": '{"host":"https://json"}' }))).toEqual(cfg("https://json", "t"))
    }))
})
