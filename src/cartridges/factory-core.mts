import { Clock, Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { args, describe, ensure } from "../cli.mts"
import { validServiceUrl } from "../rig.mts"

const Claim = Schema.Struct({
  actorType: Schema.Literals(["agent", "human"]),
  actorId: Schema.NonEmptyString,
  expiresAt: Schema.Int,
})
const Reason = Schema.Literals(["expected_behavior", "cannot_reproduce", "too_risky", "remediated"])
const isReason = Schema.is(Reason)
const Item = Schema.Struct({
  id: Schema.NonEmptyString,
  state: Schema.Literals([
    "Signal",
    "Triaged",
    "Researched",
    "Formalized",
    "Claimed",
    "Building",
    "BlindedReview",
    "Queued",
    "Verifying",
    "Landed",
    "Cutover",
    "Verified",
    "Ejected",
    "Stopped",
  ]),
  repo: Schema.optionalKey(Schema.NullOr(Schema.String)),
  claim: Schema.optionalKey(Claim),
  stopReason: Schema.optionalKey(Reason),
})
const isAdmitted = Schema.is(Item.fields.state.pick(["Claimed", "Building", "BlindedReview"]))
const readList = HttpClientResponse.schemaBodyJson(Schema.Array(Item))
const readDetail = HttpClientResponse.schemaBodyJson(Schema.Struct({ item: Item }))
const readItem = HttpClientResponse.schemaBodyJson(Item)

type Action = "status" | "admit" | "close"
const flags = {
  status: "task-id",
  admit: "task-id coordinator-id ttl-seconds",
  close: "lease-id coordinator-id reason",
}

function request(action: Action, argv: string[]) {
  const a = args(flags[action], "help", argv)
  if (a.has("help"))
    return { action: "help" as const, options: flags[action].split(" ").map((k) => "--" + k) }
  ensure(
    !a.pos.length && !a.tail.length && [...a.multi.values()].every((v) => v.length === 1),
    "unexpected or duplicate factory-core arguments",
  )
  const { FACTORY_CORE_URL: url, FACTORY_CORE_PUSH_TOKEN: push, FACTORY_CORE_READ_TOKEN: read } = process.env
  ensure(url && validServiceUrl(url), "FACTORY_CORE_URL requires HTTPS or loopback HTTP")
  const key = action === "close" ? "lease-id" : "task-id"
  const id = action === "status" && !a.has(key) ? "" : a.need(key)
  ensure(!id || /^[\w-]+$/.test(id), "invalid factory-core work item ID")
  const path = url.replace(/\/$/, "") + "/api/work-items" + (id ? "/" + id : "")
  if (action === "status") {
    ensure(read || push, "missing factory-core credentials")
    const get = HttpClientRequest.get(path)
    return { action, id, http: read ? HttpClientRequest.bearerToken(get, read) : get }
  }
  ensure(push && /^[!-~]+$/.test(push), "missing or invalid FACTORY_CORE_PUSH_TOKEN")
  const actorId = a.get("coordinator-id", process.env.T3CODE_THREAD_ID).trim()
  ensure(actorId, "--coordinator-id or T3CODE_THREAD_ID is required")
  const actor = { actorType: "agent", actorId } as const
  const post = (op: string, body: object) =>
    HttpClientRequest.post(path + "/" + op).pipe(
      HttpClientRequest.bearerToken(push),
      HttpClientRequest.bodyJsonUnsafe(body),
    )
  if (action === "close") {
    const reason = a.need("reason")
    ensure(isReason(reason), "expected --reason expected_behavior, cannot_reproduce, too_risky or remediated")
    return { action, id, reason, http: post("stop", { actor, reason }) }
  }
  const ttl = a.num("ttl-seconds", 900)
  ensure(Number.isInteger(ttl) && ttl > 0 && ttl <= 86400, "invalid --ttl-seconds (1–86400)")
  return { action, id, actorId, http: post("claim", { ...actor, ttlMs: ttl * 1000 }) }
}

export const factoryWave = Effect.fn("factoryWave")(
  function* (action: Action, argv: string[]) {
    const workItemRequest = yield* Effect.try({ try: () => request(action, argv), catch: describe })
    if (workItemRequest.action === "help")
      return { ok: true, backend: "factory-core", options: workItemRequest.options }
    const client = yield* HttpClient.HttpClient
    const response = yield* client
      .execute(workItemRequest.http)
      .pipe(Effect.mapError(() => "factory-core request failed"))
    if (response.status !== 200) {
      const hint = action === "status" && response.status === 401 ? " (check FACTORY_CORE_READ_TOKEN)" : ""
      return { ok: false, code: 3, error: "factory-core HTTP " + response.status + hint }
    }
    const ok = { ok: true, backend: "factory-core" }
    const invalid = () => "invalid factory-core receipt"
    if (!workItemRequest.id) return { ...ok, items: yield* readList(response).pipe(Effect.mapError(invalid)) }
    const item =
      workItemRequest.action === "status"
        ? (yield* readDetail(response).pipe(Effect.mapError(invalid))).item
        : yield* readItem(response).pipe(Effect.mapError(invalid))
    if (item.id !== workItemRequest.id) return yield* Effect.fail(invalid())
    if (workItemRequest.action === "admit") {
      if (
        !isAdmitted(item.state) ||
        item.claim?.actorType !== "agent" ||
        item.claim.actorId !== workItemRequest.actorId ||
        item.claim.expiresAt <= (yield* Clock.currentTimeMillis)
      )
        return yield* Effect.fail(invalid())
      return { ...ok, item, lease_id: item.id }
    }
    if (
      workItemRequest.action === "close" &&
      (item.state !== "Stopped" || item.stopReason !== workItemRequest.reason)
    )
      return yield* Effect.fail(invalid())
    return { ...ok, item }
  },
  Effect.timeout("8 seconds"),
  Effect.catchTag("TimeoutError", () => Effect.fail("factory-core timed out")),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provide(FetchHttpClient.layer),
)
