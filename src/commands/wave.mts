import { intersectGlobs, normalizeGlob } from "../globs.mts"
import { Effect, Result, Match } from "effect"
import { homedir } from "node:os"
import { randomBytes } from "node:crypto"
import { join, resolve } from "node:path"
import {
  args,
  atomic,
  compact,
  describe,
  ensure,
  json,
  load,
  output,
  parse,
  record,
  stat,
  str,
  temporary,
  type Options,
  type Doc,
} from "../cli.mts"
import { locked } from "../lock.mts"
import { profiles, roleProfiles, trip } from "../wave-policy.mts"
import { amount, dec, time, iso, usd } from "../money.mts"
import {
  allowed,
  starts24h,
  policy,
  pools,
  probeSnapshot,
  quota,
  reserve,
  resolveSnapshot,
  routeIdlePool,
  routePlan,
  totals,
  type Snapshot,
  type State,
  type Pool,
  type Lease,
} from "../quota.mts"
import { factoryWave } from "../cartridges/factory-core.mts"
import { gate } from "../gate.mts"
const stateSchema = "jstack.wave-state/1"
const breaker = () => ({
  circuit_open: false,
  circuit_reason: null,
  circuit_opened_at: null,
  transient_errors: [],
})
const fresh = (): State => ({
  schema: stateSchema,
  leases: {},
  idempotency: {},
  ledger: [],
  xai_starts: [],
  openai_starts: [],
  claude_starts: [],
  breakers: { claude: breaker(), gemini: breaker(), metered: breaker(), xai: breaker(), openai: breaker() },
})
type Reply = { ok: boolean; code?: number; lease?: Lease } & Doc
type Action = { _tag: "Status" } | { _tag: "Close" } | { _tag: "Admit" }
function scope(a: Options, kind: string) {
  const goals = join(a.get("repo", "."), ".jstack/goals.json")
  const solo = stat(goals) ? (load(goals).core_solo ?? []) : []
  ensure(Array.isArray(solo) && solo.every((p) => typeof p === "string" && p), "invalid core_solo")
  const paths = [...a.all("path"), ...a.all("glob")].map(normalizeGlob)
  const core_solo =
    kind === "writer" &&
    solo
      .map(normalizeGlob)
      .some((pattern) => !paths.length || paths.some((path) => intersectGlobs(path, pattern)))
  return { paths, core_solo }
}
function capacity(
  p: ReturnType<typeof policy>,
  active: Lease[],
  kind: string,
  solo: boolean,
  preset?: (typeof profiles)[keyof typeof profiles],
) {
  const total = p.max_live_total - active.length
  if (total <= 0) return { seats: 0, reason: "max_live_total reached" }
  if (kind !== "writer") return { seats: total }
  const writers = active.filter((l) => l.kind === "writer")
  if (writers.some((l) => solo || l.core_solo))
    return { seats: 0, reason: "core_solo writer requires exclusive admission" }
  const cap = Math.min(p.max_live_writers, preset && "max_writers" in preset ? preset.max_writers : Infinity)
  if (writers.length >= cap) return { seats: 0, reason: "max_live_writers reached" }
  return { seats: Math.min(total, cap - writers.length, solo ? 1 : Infinity) }
}
function route(
  a: Options,
  plan: ReturnType<typeof routePlan>,
  state: State,
  now: bigint,
  input?: Snapshot,
): Reply {
  const { role } = plan
  const preset = profiles[roleProfiles[role]],
    p = policy(a)
  const active = Object.values(state.leases).filter((l) => l.status === "active" && time(l.expires_at) > now)
  const { seats, reason } = capacity(p, active, preset.kind, scope(a, preset.kind).core_solo, preset)
  const offline = a.has("snapshot") ? load<Doc>(a.need("snapshot")) : undefined
  ensure(
    !a.has("snapshot") || (offline && typeof offline === "object" && !Array.isArray(offline)),
    "invalid snapshot",
    2,
  )
  const metered = offline
    ? Result.succeed({ source: "file", snap: record(offline.metered ?? offline) })
    : input
  const gemini = offline && !a.has("antigravity-cache") ? record(offline.gemini) : undefined
  const cold = reserve(a, p.metered, a.num("max-requests", preset.max_requests))
  const snapshot: Partial<Record<Pool, ReturnType<typeof quota>>> = {}
  for (const pool of pools) {
    if (!allowed(pool, preset, p)) continue
    if (!plan.pools.includes(pool) && !(pool === "metered" && metered)) continue
    const count = active.filter((l) => l.pool === pool).length
    const result = Result.try(() => quota(a, state, p, pool, now, count, cold, metered, gemini))
    if (Result.isSuccess(result)) {
      const detail = result.success
      snapshot[pool] = { ...detail, headroom: Math.min(seats, detail.headroom) }
    }
  }
  const receipt = routeIdlePool(snapshot, plan)
  return { ok: true, ...receipt, reason: reason ?? receipt.reason }
}
function update(a: Options, state: State, now: bigint, action: Action, input?: Snapshot): Reply {
  const stamp = iso(now),
    fenced: string[] = [],
    leases = Object.values(state.leases)
  for (const l of leases)
    if (l.status === "active" && time(l.expires_at) <= now) {
      Object.assign(l, { status: "expired", fenced: true, fenced_at: stamp })
      fenced.push(l.lease_id)
    }
  const status = (): Reply => {
    const counts: Record<string, number> = Object.create(null)
    for (const l of leases) counts[l.status] = (counts[l.status] ?? 0) + 1
    const pool = pools.find((p) => state.breakers[p].circuit_open)
    return {
      ok: true,
      fenced,
      counts,
      metered_24h_committed_usd: usd(totals(state, now, "").daily),
      xai_24h_starts: starts24h(state, "xai", now),
      openai_24h_starts: starts24h(state, "openai", now),
      claude_24h_starts: starts24h(state, "claude", now),
      breakers: state.breakers,
      circuit_open: !!pool,
      circuit_reason: pool ? pool + ": " + state.breakers[pool].circuit_reason : null,
    }
  }
  function close(): Reply {
    const id = a.need("lease-id"),
      lease = state.leases[id],
      status = a.get("status", "closed")
    ensure(Object.hasOwn(state.leases, id) && lease, "unknown lease " + id, 2)
    ensure(["failed", "timeout", "cancelled", "closed"].includes(status), "invalid status", 2)
    if (!["active", "expired"].includes(lease.status))
      return { ok: true, fenced, lease, already_closed: true }
    const measured = a.has("measured-usd") ? dec(a.need("measured-usd")) : undefined
    ensure(!measured || measured.n >= 0n, "measured-usd cannot be negative", 2)
    const cold = BigInt(lease.cold_reserve_micro_cents),
      charge = measured?.ceil() ?? cold,
      retain = !measured || (status === "timeout" && charge < cold)
    const settled = retain ? cold : charge,
      pool = lease.pool,
      b = state.breakers[pool]
    Object.assign(lease, {
      status,
      fenced: true,
      closed_at: stamp,
      settled_micro_cents: amount(settled),
      settled_usd: usd(settled),
      error_class: a.get("error-class") || null,
    })
    for (const e of state.ledger)
      if (e.lease_id === id)
        Object.assign(e, {
          amount_mc: amount(settled),
          settled: true,
          reconciled_at: stamp,
          closed_at: stamp,
        })
    const error = a.get("error-class")
    ensure(
      !error || trip.includes(error) || ["transient", "compaction_disabled"].includes(error),
      "invalid error class",
      2,
    )
    let reason = charge > cold ? "spend_overrun" : ""
    if (trip.includes(error)) reason = error
    if (error === "transient") {
      b.transient_errors = [...b.transient_errors.filter((t) => time(t) > now - 30000000n), stamp]
      if (b.transient_errors.length >= 3) reason = "3_transient_in_30s"
    }
    if (reason) Object.assign(b, { circuit_open: true, circuit_reason: reason, circuit_opened_at: stamp })
    return {
      ok: true,
      fenced,
      lease,
      pool,
      retained_cold_ceiling: retain && cold > 0n,
      circuit_open: b.circuit_open,
      circuit_reason: b.circuit_reason,
    }
  }
  function admit(): Reply {
    const profile = a.get("profile") || null,
      pool = a.need("pool") as Pool
    ensure(
      pools.includes(pool) && (!profile || Object.hasOwn(profiles, profile)),
      "invalid pool or profile",
      2,
    )
    const preset = profile ? profiles[profile as keyof typeof profiles] : undefined
    const p = policy(a)
    if (pool !== "metered" && pool !== "gemini" && p[pool].supported !== true)
      return { ok: false, reason: pool + " disabled by policy", pool, fenced }
    if (preset && !allowed(pool, preset, p))
      return { ok: false, reason: `pool ${pool} is disallowed for profile ${profile}`, profile, pool }
    const coordinator_id = a.get("coordinator-id", process.env.T3CODE_THREAD_ID).trim(),
      conversation_id = a.get("conversation-id", process.env.ANTIGRAVITY_CONVERSATION_ID).trim(),
      options = parse(a.get("options", "{}"))
    ensure(coordinator_id, "--coordinator-id or T3CODE_THREAD_ID is required", 2)
    ensure(
      options && typeof options === "object" && !Array.isArray(options),
      "--options must be a JSON object",
      2,
    )
    const kind = a.get("kind", preset?.kind ?? "reader"),
      isolation = a.get("isolation", preset?.isolation ?? "shared")
    ensure(
      !preset || (kind === preset.kind && isolation === preset.isolation),
      "kind or isolation conflicts with profile " + profile,
      2,
    )
    ensure(
      ["writer", "reader", "judge"].includes(kind) && ["shared", "worktree"].includes(isolation),
      "invalid kind or isolation",
      2,
    )
    const ttl_seconds = a.num("ttl-seconds", preset?.ttl_seconds ?? p.metered.default_lease_ttl_seconds),
      max_requests = a.num("max-requests", preset?.max_requests ?? p.metered.default_max_requests)
    ensure(
      [ttl_seconds, max_requests].every((x) => Number.isSafeInteger(x) && x > 0),
      "--ttl-seconds and --max-requests must be positive",
      2,
    )
    const run_id = a.need("run-id"),
      lane = preset?.lane ?? null,
      key = a.get("idempotency-key", a.has("ticket-out") ? "ticket:" + resolve(a.need("ticket-out")) : "")
    const { paths, core_solo } = scope(a, kind)
    const target = { providerInstanceId: a.need("provider"), model: a.need("model"), options }
    const price =
        pool === "metered" || a.has("cold-reserve-usd") ? reserve(a, p.metered, max_requests) : null,
      cold = pool === "metered" ? price! : 0n
    const common = {
      pool,
      kind,
      run_id,
      wave_id: a.need("wave-id"),
      coordinator_id,
      ...(conversation_id ? { conversation_id } : {}),
      task_id: a.need("task-id"),
      target,
      isolation,
      max_requests,
      ...(paths.length || core_solo ? { paths, core_solo } : {}),
    }
    const sig = {
      ...common,
      seat_id: a.get("seat-id") || null,
      ttl_seconds,
      cold_reserve_usd: price ? usd(price) : null,
      uncertainty_usd: pool === "metered" ? usd(dec(p.metered.uncertainty_usd).ceil()) : null,
      ...(profile ? { profile, lane } : {}),
    }
    const existing = key && Object.hasOwn(state.idempotency, key) && state.idempotency[key]
    if (existing) {
      if (compact(existing.sig) !== compact(sig))
        return {
          ok: false,
          code: 2,
          error: "idempotency key reused with different request parameters",
          fenced,
        }
      const lease = state.leases[existing.lease_id]
      if (!lease || lease.status !== "active" || lease.fenced)
        return { ok: false, error: "idempotency key refers to inactive lease", fenced }
      return { ok: true, idempotent_replay: true, fenced, lease }
    }
    const active = leases.filter((x) => x.status === "active")
    const room = capacity(p, active, kind, core_solo, preset)
    if (room.reason) return { ok: false, reason: room.reason, fenced }
    if (kind === "writer") {
      if (isolation !== "worktree") return { ok: false, reason: "writers require worktree isolation", fenced }
      if (pool === "metered" && !preset)
        return { ok: false, reason: "metered writers require a profile", fenced }
    }
    const verdict = Result.try(() =>
      quota(a, state, p, pool, now, active.filter((x) => x.pool === pool).length, cold, input),
    )
    if (Result.isFailure(verdict)) return { ok: false, reason: describe(verdict.failure), pool, fenced }
    const detail = verdict.success
    if (detail.reason) return { ok: false, ...detail, pool, fenced }
    const lease_id = "lease-" + randomBytes(8).toString("hex"),
      snapshot = detail.snapshot_observed_at ? { snapshot_observed_at: str(detail.snapshot_observed_at) } : {}
    const lease: Lease = {
      ...common,
      schema: "jstack.wave-lease/1",
      lease_id,
      seat_id: sig.seat_id ?? "seat-" + (leases.length + 1),
      profile,
      lane,
      cold_reserve_usd: usd(cold),
      cold_reserve_micro_cents: amount(cold),
      issued_at: stamp,
      expires_at: iso(now + BigInt(ttl_seconds) * 1000000n),
      nonce: randomBytes(12).toString("hex"),
      idempotency_key: key || null,
      status: "active",
      fenced: false,
      ...snapshot,
    }
    state.leases[lease_id] = lease
    if (key) Object.defineProperty(state.idempotency, key, { value: { lease_id, sig }, enumerable: true })
    if (pool === "metered")
      state.ledger.push({
        lease_id,
        run_id,
        pool,
        committed_at: stamp,
        issued_at: stamp,
        amount_mc: amount(cold),
        settled: false,
        ...snapshot,
      })
    if (pool !== "gemini" && pool !== "metered")
      state[`${pool}_starts`].push({ lease_id, run_id, started_at: stamp })
    return { ok: true, pool, fenced, lease, ...detail }
  }
  return Match.value(action).pipe(
    Match.tag("Status", status),
    Match.tag("Close", close),
    Match.tag("Admit", admit),
    Match.exhaustive,
  )
}
const waveValueFlags =
  "state policy profile pool role skill exclude-family snapshot kind isolation run-id wave-id seat-id coordinator-id conversation-id task-id provider model options max-requests ttl-seconds cold-reserve-usd uncertainty-usd metered-snapshot metered-snapshot-url metered-auth-file rig antigravity-cache idempotency-key ticket-out now lease-id measured-usd status error-class repo manifest candidate candidates lease-file lease-dir seed seen-trees path glob key-out"
const waveBoolFlags = "allow-claude deny-claude disjoint help"
const valueFlagSet = new Set([...waveValueFlags.split(" "), "reason"])
const boolFlagSet = new Set(waveBoolFlags.split(" "))
type WaveAction = "status" | "admit" | "close"
type WaveBackend =
  | { readonly _tag: "Local"; readonly argv: string[] }
  | { readonly _tag: "FactoryCore"; readonly action: WaveAction; readonly argv: string[] }
const localOnlyFlags: Record<WaveAction, ReadonlySet<string>> = {
  status: new Set(["state", "now", "policy"]),
  admit: new Set([
    "pool",
    "profile",
    "provider",
    "model",
    "options",
    "run-id",
    "wave-id",
    "seat-id",
    "conversation-id",
    "kind",
    "isolation",
    "max-requests",
    "cold-reserve-usd",
    "uncertainty-usd",
    "metered-snapshot",
    "metered-snapshot-url",
    "metered-auth-file",
    "rig",
    "antigravity-cache",
    "idempotency-key",
    "ticket-out",
    "state",
    "policy",
    "now",
    "repo",
    "path",
    "glob",
    "allow-claude",
    "deny-claude",
  ]),
  close: new Set(["state", "status", "measured-usd", "error-class", "now"]),
}
const factoryOnlyFlags: Record<WaveAction, ReadonlySet<string>> = {
  status: new Set(["task-id"]),
  admit: new Set(),
  close: new Set(["reason"]),
}
const localLeaseId = /^lease-[0-9a-f]{16}$/
const isWaveAction = (action: string | undefined): action is WaveAction =>
  action === "status" || action === "admit" || action === "close"
function resolveBackend(argv: string[]): WaveBackend {
  const [action, ...rest] = argv
  if (!isWaveAction(action)) return { _tag: "Local", argv }
  const forwarded: string[] = []
  let explicit: "local" | "factory-core" | undefined
  let hasLocalFlag = false
  let hasFactoryFlag = false
  let leaseId = ""
  const localFlags = localOnlyFlags[action]
  const factoryFlags = factoryOnlyFlags[action]
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!
    const normalized = token === "-h" ? "--help" : token
    if (normalized === "--") {
      forwarded.push(...rest.slice(i))
      break
    }
    if (!normalized.startsWith("--")) {
      forwarded.push(token)
      continue
    }
    const eq = normalized.indexOf("=")
    const key = eq >= 0 ? normalized.slice(2, eq) : normalized.slice(2)
    if (key === "backend") {
      ensure(explicit === undefined, "duplicate --backend", 2)
      const value = eq >= 0 ? normalized.slice(eq + 1) : rest[++i]
      ensure(
        value === "local" || value === "factory-core",
        "invalid --backend (expected local or factory-core)",
        2,
      )
      explicit = value
      continue
    }
    forwarded.push(token)
    if (localFlags.has(key)) hasLocalFlag = true
    if (factoryFlags.has(key)) hasFactoryFlag = true
    if (boolFlagSet.has(key)) continue
    if (valueFlagSet.has(key) && eq < 0 && i + 1 < rest.length) {
      const value = rest[++i]!
      forwarded.push(value)
      if (key === "lease-id") leaseId = value
      continue
    }
    if (key === "lease-id" && eq >= 0) leaseId = normalized.slice(eq + 1)
  }
  const toLocal = (): WaveBackend => ({ _tag: "Local", argv: [action, ...forwarded] })
  const toFactoryCore = (): WaveBackend => ({ _tag: "FactoryCore", action, argv: forwarded })
  if (explicit === "local") return toLocal()
  if (explicit === "factory-core") return toFactoryCore()
  const remote = ["FACTORY_CORE_URL", "FACTORY_CORE_PUSH_TOKEN", "FACTORY_CORE_READ_TOKEN"].some(
    (key) => process.env[key] !== undefined,
  )
  if (!remote) return toLocal()
  ensure(
    !(hasLocalFlag && hasFactoryFlag),
    "conflicting local and factory-core options; pass --backend local or --backend factory-core",
    2,
  )
  return Match.value(action).pipe(
    Match.when("status", () => (hasLocalFlag ? toLocal() : toFactoryCore())),
    Match.when("admit", () => (hasLocalFlag ? toLocal() : toFactoryCore())),
    Match.when("close", () =>
      hasFactoryFlag
        ? toFactoryCore()
        : hasLocalFlag || localLeaseId.test(leaseId)
          ? toLocal()
          : toFactoryCore(),
    ),
    Match.exhaustive,
  )
}
function options(argv: string[]) {
  const a = args(waveValueFlags, waveBoolFlags, argv)
  for (const key of ["metered-snapshot", "metered-snapshot-url", "metered-auth-file", "rig"])
    if (a.has(key)) a.need(key)
  if (a.has("help")) return { ...a, plan: undefined }
  if (a.pos[0] === "status") ensure(!a.has("task-id"), "unknown option --task-id", 2)
  if (a.pos[0] === "route") {
    if (a.has("snapshot")) a.need("snapshot")
    if (a.has("run-id")) a.need("run-id")
    return { ...a, plan: routePlan(a) }
  }
  ensure(!a.has("skill") && !a.has("exclude-family"), "skill and family flags require route", 2)
  return { ...a, plan: undefined }
}
function execute(a: ReturnType<typeof options>, input?: Snapshot): Reply {
  const cmd = a.pos[0],
    now = () => time(a.get("now", new Date().toISOString())),
    statePath = a.get(
      "state",
      process.env.JSTACK_WAVE_STATE?.trim() ||
        join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "jstack/wave/state.json"),
    )
  if (a.has("help"))
    return {
      ok: true,
      ...(cmd === "route"
        ? {
            roles: roleProfiles,
            usage:
              "wave route --role ROLE [--skill NAME --rig FILE] [--exclude-family FAMILY] [--run-id ID] [--snapshot FILE]",
          }
        : {}),
      commands: ["profiles", "snapshot", "route", "admit", "close", "status", "gate", "select", "self-test"],
    }
  if (cmd === "snapshot") {
    const c = policy(a).metered,
      stamp = now()
    const result = Result.try(() => probeSnapshot(input, c, stamp))
    return Result.isSuccess(result) ? result.success : { ok: false, reason: describe(result.failure) }
  }
  if (cmd === "profiles") return { ok: true, profiles }
  if (cmd === "gate" || cmd === "select")
    return gate(
      a,
      a.has("state") || process.env.JSTACK_WAVE_STATE || a.has("lease-file") || a.has("lease-dir")
        ? statePath
        : "",
    )
  if (cmd === "self-test")
    return temporary((tmp) => {
      const main = (argv: string[]) => execute(options(argv))
      const common = ["--state", join(tmp, "state"), "--now", "2026-03-01T00:00:00Z"]
      const params = [
        "admit",
        ...common,
        "--pool",
        "xai",
        "--profile",
        "epic-code",
        "--coordinator-id",
        "a",
        "--task-id",
        "t",
        "--run-id",
        "r",
        "--wave-id",
        "w",
        "--provider",
        "p",
        "--model",
        "m",
        "--idempotency-key",
        "k",
      ]
      const first = main(params)
      ensure(first.lease && main(params).idempotent_replay, "idempotency failed")
      const closed = main(["close", ...common, "--lease-id", first.lease.lease_id, "--error-class", "429"])
      ensure(closed.circuit_open && !main(params).ok, "fencing failed")
      return { ok: true }
    })
  ensure(cmd === "status" || cmd === "admit" || cmd === "close" || cmd === "route", "invalid command", 2)
  const reply = locked(statePath + ".lock", () => {
    const state = stat(statePath) ? load<State>(statePath) : fresh()
    ensure(state.schema === stateSchema, "state file has unexpected schema", 2)
    if (!state.breakers) {
      state.breakers = fresh().breakers
      const legacy = load(statePath)
      for (const k of Object.keys(breaker()))
        if (k in legacy) Object.assign(state.breakers.metered, { [k]: legacy[k] })
    }
    for (const pool of pools) {
      state.breakers[pool] ??= breaker()
      if (pool !== "metered" && pool !== "gemini") state[`${pool}_starts`] ??= []
    }
    if (a.plan) return route(a, a.plan, state, now(), input)
    const ticket = a.has("ticket-out") ? resolve(a.need("ticket-out")) : ""
    ensure(
      !ticket || ![resolve(statePath), resolve(statePath + ".lock")].includes(ticket),
      "ticket conflicts with ledger",
    )
    const ledgerReply = update(
      a,
      state,
      now(),
      {
        _tag: cmd === "status" ? "Status" : cmd === "close" ? "Close" : "Admit",
      },
      input,
    )
    atomic(statePath, json(state))
    if (ledgerReply.lease && ticket) atomic(ticket, json(ledgerReply.lease))
    return ledgerReply
  })
  return reply
}
const localWave = Effect.fnUntraced(function* (argv: string[]) {
  const a = yield* Effect.try({ try: () => options(argv), catch: describe })
  const cmd = a.pos[0]
  const metered =
    cmd === "snapshot" ||
    (a.plan && !a.has("snapshot") && (a.plan.pools.includes("metered") || a.has("metered-snapshot"))) ||
    (cmd === "admit" && a.get("pool") === "metered")
  const input = metered && !a.has("help") ? yield* resolveSnapshot(a) : undefined
  return yield* Effect.try({ try: () => execute(a, input), catch: describe })
})
const command = Effect.gen(function* () {
  const backend = yield* Effect.try({ try: () => resolveBackend(process.argv.slice(2)), catch: describe })
  return yield* Match.value(backend).pipe(
    Match.tag("FactoryCore", ({ action, argv }) => factoryWave(action, argv)),
    Match.tag("Local", ({ argv }) => localWave(argv)),
    Match.exhaustive,
  )
})
const result = await Effect.runPromise(Effect.result(command))
const reply: Reply = Result.isSuccess(result) ? result.success : { ok: false, code: 2, error: result.failure }
output(reply)
process.exitCode = reply.ok ? 0 : (reply.code ?? 3)
