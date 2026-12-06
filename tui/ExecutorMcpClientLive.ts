import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Effect, Layer, Option, Ref, Schema, Semaphore } from "effect"
import { ClientError, DemoExecutorAppClient, ExecutorAppClient } from "../app/ui/ExecutorAppClient"
import { ServerClimbStatus, toClimbView } from "../app/ui/logic/climb"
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
} from "../app/ui/serverView"

/**
 * The terminal's live `ExecutorAppClient`: Executor V2 over MCP Streamable HTTP.
 * It posts JSON-RPC to `<host>/mcp` and reaches the jstack app through
 * Executor's `call` meta-tool, as `tools.jstack.<tool>`. The tool names and
 * view mapping match `app/ui/ExecutorAppClientLive.ts`, the browser's bridge.
 */

const fail = (message: string) => new ClientError({ message })
const FETCH_TIMEOUT_MILLIS = 15_000
const PROTOCOL_VERSION = "2025-06-18"

const parseJson = (text: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
    Effect.mapError(() => fail("Executor answered with text that is not JSON.")),
  )

/* ----------------------------------------------------------------- config */

export type ClientConfig =
  | { readonly kind: "demo" }
  | { readonly kind: "live"; readonly host: string; readonly token: string }

export interface ConfigSources {
  readonly argv: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string | undefined>>
  /** The folder that holds `host`, `config.json` and `token`. */
  readonly configDir: string
  readonly readText: (path: string) => string | null
}

export const defaultSources = (): ConfigSources => ({
  argv: process.argv.slice(2),
  env: process.env,
  configDir: join(homedir(), ".config", "executor"),
  readText: (path) =>
    Effect.try({ try: () => readFileSync(path, "utf8"), catch: () => null }).pipe(
      Effect.orElseSucceed(() => null),
      Effect.runSync,
    ),
})

const flagValue = (argv: ReadonlyArray<string>, name: string): string | undefined => {
  const at = argv.indexOf(name)
  if (at >= 0) return argv[at + 1]
  return argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1)
}

const clean = (value: string | null | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

const HostFile = Schema.fromJsonString(Schema.Struct({ host: Schema.String }))

const hostFromFile = (src: ConfigSources) =>
  Effect.gen(function* () {
    const plain = clean(src.readText(join(src.configDir, "host")))
    if (plain !== undefined) return plain
    const json = src.readText(join(src.configDir, "config.json"))
    if (json === null) return undefined
    const parsed = yield* Schema.decodeUnknownEffect(HostFile)(json).pipe(Effect.option)
    return Option.getOrUndefined(Option.flatMap(parsed, (file) => Option.fromNullishOr(clean(file.host))))
  })

export const NOT_CONFIGURED =
  "No Executor host and token. Pass --host <url> or set EXECUTOR_HOST (or write ~/.config/executor/host), " +
  "and set EXECUTOR_TOKEN (or write ~/.config/executor/token, mode 0600). " +
  "Pass --demo to run on fixed sample data instead."

/** `--demo` is the only road to demo data. A missing host or token is an error, never a silent demo. */
export const resolveClientConfig = (src: ConfigSources): Effect.Effect<ClientConfig, ClientError> =>
  Effect.gen(function* () {
    if (src.argv.includes("--demo")) return { kind: "demo" } as const
    const host = clean(flagValue(src.argv, "--host")) ?? clean(src.env["EXECUTOR_HOST"]) ?? (yield* hostFromFile(src))
    const token =
      clean(src.env["EXECUTOR_TOKEN"]) ??
      clean(src.env["EXECUTOR_API_KEY"]) ??
      clean(src.readText(join(src.configDir, "token")))
    if (host === undefined || token === undefined) return yield* fail(NOT_CONFIGURED)
    return { kind: "live", host, token } as const
  })

/** `https://host` and `https://host/mcp` both name the endpoint. */
export const mcpEndpoint = (host: string): string => {
  const base = host.replace(/\/+$/, "")
  return base.endsWith("/mcp") ? base : `${base}/mcp`
}

/* -------------------------------------------------------------- transport */

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

const Envelope = Schema.Struct({
  ok: Schema.Boolean,
  value: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(
    Schema.Struct({ tag: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String) }),
  ),
})
type Envelope = typeof Envelope.Type

export interface Transport {
  /** One `tools/call` of Executor's `call` meta-tool. Answers jstack's `{ ok, value | error }`. */
  readonly callTool: (tool: string, input: object) => Effect.Effect<Envelope, ClientError>
}

const RpcMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.optionalKey(Schema.String) })),
})

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const eventData = (event: string): string =>
  event
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n")

/** Reads the JSON-RPC answer from a JSON body or from the `data:` lines of an event stream. */
const readRpc = (response: Response, id: number) =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise({ try: () => response.text(), catch: () => fail("Executor closed the answer early.") })
    const stream = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    const bodies = stream ? text.split(/\r?\n\r?\n/).map(eventData).filter((d) => d.trim() !== "") : [text]
    const messages = (yield* Effect.forEach(bodies, parseJson)).flatMap((m) => (Array.isArray(m) ? m : [m]))
    const answer = messages.find((m) => isRecord(m) && m["id"] === id)
    if (answer === undefined) return yield* fail("Executor sent no answer to the request.")
    return yield* Schema.decodeUnknownEffect(RpcMessage)(answer).pipe(Effect.mapError(() => fail("Executor answered in an unknown shape.")))
  })

const textOf = (result: Record<string, unknown>): string | undefined => {
  const content = result["content"]
  if (!Array.isArray(content)) return undefined
  const part = content.find((c): c is { text: string } => isRecord(c) && typeof c["text"] === "string")
  return part?.text
}

const messageOf = (value: unknown): string | undefined =>
  typeof value === "string"
    ? value
    : isRecord(value)
      ? typeof value["message"] === "string"
        ? value["message"]
        : tagOf(value)
      : undefined

/** Untyped wire JSON, not Effect data: a host error may carry only a `_tag`. */
const tagOf = (value: Record<string, unknown>): string | undefined => {
  const tag: unknown = Reflect.get(value, "_tag")
  return typeof tag === "string" ? tag : undefined
}

/**
 * Peels Executor's `{ path, ok, value }` layer, then returns jstack's own envelope.
 * Executor's failures fail with a `ClientError`; a jstack `ok: false` stays data, so a
 * caller can read its tag (an epic with no showcase answers NotFoundError).
 */
export const unwrapToolResult = (result: unknown): Effect.Effect<Envelope, ClientError> =>
  Effect.gen(function* () {
    if (!isRecord(result)) return yield* fail("Executor answered in an unknown shape.")
    const text = textOf(result)
    const parsed: unknown =
      result["structuredContent"] ?? (text === undefined ? undefined : yield* parseJson(text).pipe(Effect.orElseSucceed(() => undefined)))
    if (result["isError"] === true) return yield* fail(messageOf(parsed) ?? text ?? "Executor refused the call.")
    let payload: unknown = Array.isArray(parsed) ? parsed[0] : parsed
    // Executor V2 wraps the call in `{ status, execution: { ok, value | error } }`.
    if (isRecord(payload) && (payload["status"] !== undefined || isRecord(payload["execution"]))) {
      const status = payload["status"]
      if (status === "approval-required" || status === "input-required") {
        return yield* fail(`Executor needs ${status === "approval-required" ? "approval" : "input"} for this call.`)
      }
      const execution = payload["execution"]
      if (isRecord(execution)) {
        if (execution["ok"] === false) return yield* fail(messageOf(execution["error"]) ?? "Executor refused the call.")
        payload = execution["value"]
        if (Array.isArray(payload)) payload = payload[0]
      }
    }
    if (isRecord(payload) && typeof payload["path"] === "string") {
      if (payload["ok"] !== true) return yield* fail(messageOf(payload["error"]) ?? "Executor refused the call.")
      payload = payload["value"]
    }
    return yield* Schema.decodeUnknownEffect(Envelope)(payload).pipe(Effect.mapError(() => fail("The server answered in an unknown shape.")))
  })

export const makeTransport = (config: {
  readonly host: string
  readonly token: string
  readonly fetch?: FetchLike
}): Effect.Effect<Transport> =>
  Effect.gen(function* () {
    const endpoint = mcpEndpoint(config.host)
    const doFetch: FetchLike = config.fetch ?? ((input, init) => globalThis.fetch(input, init))
    const session = yield* Ref.make<string | undefined>(undefined)
    const ready = yield* Ref.make(false)
    const ids = yield* Ref.make(0)
    const lock = yield* Semaphore.make(1)
    const nextId = Ref.updateAndGet(ids, (n) => n + 1)

    const post = (body: object) =>
      Effect.gen(function* () {
        const sid = yield* Ref.get(session)
        return yield* Effect.tryPromise({
          try: () =>
            doFetch(endpoint, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${config.token}`,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                ...(sid === undefined ? {} : { "Mcp-Session-Id": sid }),
              },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MILLIS),
            }),
          catch: () => fail("Could not reach Executor."),
        })
      })

    const drop = (response: Response) => Effect.promise(() => response.body?.cancel() ?? Promise.resolve())

    /** A refused token is the one HTTP failure worth a name of its own. */
    const check = (response: Response, what: string) =>
      response.status === 401 || response.status === 403
        ? fail(`Executor refused the token (HTTP ${response.status}).`)
        : response.ok
          ? undefined
          : fail(`Executor answered HTTP ${response.status} to ${what}.`)

    const initialize = Effect.gen(function* () {
      yield* Ref.set(session, undefined)
      const id = yield* nextId
      const response = yield* post({
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "jstack-tui", version: "0.1.0" } },
      })
      const refused = check(response, "initialize")
      if (refused !== undefined) return yield* refused
      yield* Ref.set(session, response.headers.get("mcp-session-id") ?? undefined)
      const answer = yield* readRpc(response, id)
      if (answer.error !== undefined) return yield* fail(answer.error.message ?? "Executor refused to initialize.")
      const done = yield* post({ jsonrpc: "2.0", method: "notifications/initialized" })
      yield* drop(done)
      const refusedDone = check(done, "initialized")
      if (refusedDone !== undefined) return yield* refusedDone
      yield* Ref.set(ready, true)
    })

    // One initialize at a time: the screens read in parallel on start.
    const ensureReady = Semaphore.withPermit(lock)(
      Ref.get(ready).pipe(Effect.flatMap((isReady) => (isReady ? Effect.void : initialize))),
    )

    const rpc = (method: string, params: object, retried: boolean): Effect.Effect<unknown, ClientError> =>
      Effect.gen(function* () {
        yield* ensureReady
        const id = yield* nextId
        const response = yield* post({ jsonrpc: "2.0", id, method, params })
        if (response.status === 404 && !retried) {
          // The session expired: start a new one, once.
          yield* drop(response)
          yield* Ref.set(ready, false)
          return yield* rpc(method, params, true)
        }
        const refused = check(response, method)
        if (refused !== undefined) return yield* refused
        const answer = yield* readRpc(response, id)
        if (answer.error !== undefined) return yield* fail(answer.error.message ?? "Executor refused the call.")
        return answer.result
      })

    return {
      callTool: (tool, input) =>
        rpc("tools/call", { name: "call", arguments: { calls: { path: `tools.jstack.${tool}`, input } } }, false).pipe(
          Effect.flatMap(unwrapToolResult),
        ),
    }
  })

/* ---------------------------------------------------------------- mapping */

const ServerWaves = Schema.Struct({
  waves: Schema.Array(
    Schema.Struct({ waveId: Schema.String, ordinal: Schema.Number, status: Schema.String, tasks: Schema.Array(ServerTask) }),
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
  latestDigest: Schema.NullOr(Schema.Struct({ digestId: Schema.String, createdAt: Schema.String, summary: Schema.String })),
})

export const makeMcpClient = (transport: Transport) => {
  const call = transport.callTool
  const refused = (envelope: Envelope) => fail(envelope.error?.message ?? "The server refused the call.")
  const unwrap = <A, I>(schema: Schema.Codec<A, I>, envelope: Envelope) =>
    envelope.ok
      ? Schema.decodeUnknownEffect(schema)(envelope.value).pipe(Effect.mapError(() => fail("The server answered in an unknown shape.")))
      : Effect.fail(refused(envelope))
  const read = <A, I>(tool: string, input: object, schema: Schema.Codec<A, I>) =>
    call(tool, input).pipe(Effect.flatMap((envelope) => unwrap(schema, envelope)))
  const run = <A, I>(tool: string, input: object, schema: Schema.Codec<A, I>) =>
    call(tool, input).pipe(Effect.flatMap((envelope) => unwrap(schema, envelope)))
  // Executor denies a gate to any caller without a human operator token. Say where a human clears it.
  const gateRefusal = /blocked|denied|forbidden|not allowed|approval|HumanGateRequiredError/i
  const GATE_GUIDANCE = "Clear gates in the Soft Linen web UI (or use a personal operator token)."
  const statusOf = (epicId: string) =>
    call("status", { epic_id: epicId }).pipe(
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
      Effect.map(({ items }) => items.map((i) => ({ id: i.id, kind: i.kind, epicId: i.epicId, taskId: i.taskId, title: i.note, note: i.kind }))),
    ),
    tasteRound: (epicId) =>
      call("get_taste_round", { epic_id: epicId }).pipe(
        Effect.flatMap((envelope) =>
          // An epic with no showcase answers NotFoundError: that is "no round".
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
                  : { state: done === tasks.length ? ("verified" as const) : ("blocked" as const), proven: null, head: null },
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
          : [{ digestId: latestDigest.digestId, createdAt: latestDigest.createdAt, title: "Nightly digest", summary: latestDigest.summary, categories: topCategories }],
      ),
    ),
    climbStatus: (climbId) =>
      call("climb_status", climbId === undefined ? {} : { climb_id: climbId }).pipe(
        Effect.flatMap((envelope) =>
          // No climb yet answers NotFoundError: that is "no climb", not a failure.
          !envelope.ok && envelope.error?.tag === "NotFoundError"
            ? Effect.succeed(null)
            : unwrap(ServerClimbStatus, envelope).pipe(Effect.map(toClimbView)),
        ),
      ),
    resolveGate: ({ id, outcome, note }) =>
      call("resolve_gate", { decision_id: id, outcome, note }).pipe(
        // A tool-level refusal arrives as a ClientError; an HTTP 401 or 403 never matches the pattern.
        Effect.catchTag("ClientError", (e) => Effect.fail(gateRefusal.test(e.message) ? fail(GATE_GUIDANCE) : e)),
        Effect.flatMap((envelope) =>
          envelope.ok
            ? Effect.void
            : Effect.fail(
                gateRefusal.test(envelope.error?.tag ?? "") || gateRefusal.test(envelope.error?.message ?? "")
                  ? fail(GATE_GUIDANCE)
                  : refused(envelope),
              ),
        ),
      ),
    pickTaste: (input) =>
      run(
        "pick_taste",
        { epic_id: input.epicId, round_id: input.roundId, variant_key: input.variantKey, steer: input.steer },
        ServerRound,
      ).pipe(Effect.map(toRound)),
    steer: ({ epicId, rev, note }) => run("steer", { epic_id: epicId, expected_rev: rev, note }, ServerSteer),
  })
}

/** The live Layer, or the demo Layer only when `--demo` asked for it. */
export const clientLayer = (config: ClientConfig, fetchImpl?: FetchLike): Layer.Layer<ExecutorAppClient> =>
  config.kind === "demo"
    ? DemoExecutorAppClient(150)
    : Layer.effect(
        ExecutorAppClient,
        makeTransport({ host: config.host, token: config.token, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) }).pipe(
          Effect.map(makeMcpClient),
        ),
      )

/* ------------------------------------------------------------------ check */

export interface CheckSummary {
  readonly ok: boolean
  readonly epic?: string | null
  readonly inbox?: number
  readonly hindsight?: number
  readonly error?: string
}

/** `--check`: read an epic, the inbox and the hindsight digest once, for a headless smoke test. */
export const checkLive: Effect.Effect<CheckSummary, never, ExecutorAppClient> = Effect.gen(function* () {
  const client = yield* ExecutorAppClient
  const epic = yield* client.epic
  const inbox = yield* client.inbox
  const hindsight = yield* client.hindsight
  return { ok: true, epic: epic?.epicId ?? null, inbox: inbox.length, hindsight: hindsight.length } satisfies CheckSummary
}).pipe(Effect.catchTag("ClientError", (e) => Effect.succeed({ ok: false, error: e.message } satisfies CheckSummary)))
