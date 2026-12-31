import { Effect, Result } from "effect"
import { homedir } from "node:os"
import { ensure, fail, load, record, stat, type Options, type Doc } from "./cli.mts"
import { defaults, profiles, roleProfiles } from "./wave-policy.mts"
import { day, dec, time, iso, usd, Fraction } from "./money.mts"
export const pools = ["metered", "gemini", "claude"] as const
export type Pool = (typeof pools)[number]
export type Lease = Doc & {
  lease_id: string
  status: string
  fenced: boolean
  pool: Pool
  expires_at: string
  kind: string
  cold_reserve_micro_cents: number
  conversation_id?: string
  closed_at?: string
  snapshot_observed_at?: string
}
type Breaker = {
  circuit_open: boolean
  circuit_reason: string | null
  circuit_opened_at: string | null
  transient_errors: string[]
}
export type State = {
  schema: string
  leases: Record<string, Lease>
  ledger: {
    lease_id: string
    run_id: string
    committed_at: string
    issued_at: string
    pool: Pool
    amount_mc: number
    settled: boolean
    reconciled_at?: string
    closed_at?: string
    snapshot_observed_at?: string
  }[]
  idempotency: Record<string, { lease_id: string; sig: Doc }>
  claude_starts: { run_id: string; lease_id: string; started_at: string }[]
  breakers: Record<Pool, Breaker>
}
export function policy(a: Options) {
  const p = structuredClone(defaults)
  if (a.has("policy")) {
    const override = load(a.need("policy"))
    ensure(override && typeof override === "object" && !Array.isArray(override), "invalid policy", 2)
    for (const pool of pools) Object.assign(p[pool], record(override[pool]))
    for (const k of ["max_live_total", "max_live_writers"] as const)
      if (k in override) p[k] = Number(override[k])
  }
  if (a.has("allow-claude")) p.claude.supported = true
  if (a.has("deny-claude")) p.claude.supported = false
  p.metered.uncertainty_usd = a.get("uncertainty-usd", p.metered.uncertainty_usd)
  ensure(dec(p.metered.uncertainty_usd).n >= 0n, "invalid uncertainty", 2)
  return p
}
type Config = typeof defaults
import { resolveSnapshot } from "./cartridges/metered-venice.mts"
export { resolveSnapshot, meteredAuthFile } from "./cartridges/metered-venice.mts"
export type Snapshot = Effect.Success<ReturnType<typeof resolveSnapshot>>
export function reserve(a: Options, c: Config["metered"], n: number) {
  if (a.has("cold-reserve-usd")) {
    const cold = dec(a.need("cold-reserve-usd"))
    ensure(cold.n > 0n, "cold reserve must be positive", 2)
    return cold.ceil()
  }
  ensure(Number.isSafeInteger(n) && n > 0, "max requests must be positive", 2)
  const prefix = dec(c.reserve_prefix_tokens),
    nextInput = dec(c.reserve_new_input_tokens),
    output = dec(c.reserve_output_tokens),
    inputPrice = dec(c.price_input_per_m),
    cachedPrice = dec(c.price_cached_per_m),
    outputPrice = dec(c.price_output_per_m)
  ensure(
    prefix.n >= 0n &&
      nextInput.n >= 0n &&
      output.n >= 0n &&
      inputPrice.n >= 0n &&
      cachedPrice.n >= 0n &&
      outputPrice.n >= 0n,
    "invalid metered reserve parameters",
    2,
  )
  const first = prefix.mul(inputPrice).add(output.mul(outputPrice))
  const follow = prefix.mul(cachedPrice).add(nextInput.mul(inputPrice)).add(output.mul(outputPrice))
  const cold = first.add(follow.mul(dec(Math.max(0, n - 1)))).div(dec(1000000))
  ensure(cold.n > 0n, "cold reserve must be positive", 2)
  return cold.ceil()
}
export function totals(s: State, now: bigint, run: string, observed = now) {
  let daily = 0n,
    runTotal = 0n,
    open = 0n,
    deduct = 0n
  for (const e of s.ledger) {
    if (e.pool !== "metered") continue
    ensure(Number.isSafeInteger(e.amount_mc) && e.amount_mc >= 0, "invalid ledger", 2)
    const amount = BigInt(e.amount_mc),
      lease = s.leases[e.lease_id]
    if (!e.settled || time(e.committed_at) > now - day) daily += amount
    if (e.run_id === run) runTotal += amount
    const issued = e.issued_at || e.committed_at,
      closed = e.reconciled_at || e.closed_at || lease?.closed_at,
      snap = e.snapshot_observed_at || lease?.snapshot_observed_at
    if (!e.settled) open += amount
    if (
      !e.settled ||
      !issued ||
      !closed ||
      time(issued) >= observed ||
      time(closed) >= observed ||
      (snap && time(snap) >= observed)
    )
      deduct += amount
  }
  return { daily, runTotal, open, deduct }
}
function pace(s: Doc, now: bigint, reset: bigint, balance: Fraction, c: Config["metered"]) {
  const stop = (reason: string) =>
    ({ seat_cap: 0, pace: "indeterminate", pace_tier: "unknown", reason }) as const
  if (s.banked_or_topup) return stop("banked or top-up window has indeterminate pace")
  let elapsed = s.elapsed_cycle_pct == null ? undefined : dec(s.elapsed_cycle_pct)
  if (s.cycle_start != null) {
    const start = time(s.cycle_start)
    if (reset <= start || now - start < BigInt(c.min_elapsed_hours) * 3600000000n)
      return stop("cycle elapsed below minimum hours")
    elapsed ??= new Fraction((now - start) * 100n, reset - start)
  }
  const allocation = dec(s.cycle_allocation_usd ?? 0)
  const spent =
    s.net_spent_pct != null
      ? dec(s.net_spent_pct)
      : allocation.n > 0n
        ? allocation.sub(balance).mul(dec(100)).div(allocation)
        : undefined
  if (!elapsed || elapsed.n <= 0n || !spent || spent.n < 0n) return stop("pace inputs unavailable or invalid")
  const rate = spent.div(elapsed),
    green = rate.sub(dec(c.pace_green_max)).n <= 0n,
    yellow = rate.sub(dec(c.pace_yellow_max)).n <= 0n
  return {
    seat_cap: green ? c.green_seats : yellow ? c.yellow_seats : 0,
    pace: (Number(rate.n) / Number(rate.d)).toFixed(4),
    pace_tier: green ? "green" : yellow ? "yellow" : "red",
    reason: green || yellow ? undefined : "pace above yellow limit",
  } as const
}
function checkedSnapshot(input: Snapshot | undefined, c: Config["metered"], now: bigint) {
  ensure(input, "missing metered snapshot")
  if (Result.isFailure(input)) fail(input.failure)
  const { snap, source } = input.success
  ensure(snap.access_permitted !== false, "metered access denied")
  ensure(snap.access_permitted === undefined || snap.access_permitted === true, "invalid metered access")
  const observed = time(snap.observed_at),
    reset = time(snap.cycle_reset)
  ensure(observed <= now, "snapshot_in_future")
  ensure(now - observed <= dec(c.snapshot_max_age_seconds).floor(1000000n), "metered snapshot stale")
  for (const value of [
    snap.remaining_usd,
    snap.pending_debits_usd,
    snap.cycle_allocation_usd,
    snap.net_spent_pct,
    snap.elapsed_cycle_pct,
    snap.key_unreserved_usd,
  ])
    ensure(value == null || typeof value === "number" || typeof value === "string", "invalid metered amount")
  const pending = dec(snap.pending_debits_usd ?? 0),
    balance = dec(snap.remaining_usd).sub(pending)
  ensure(pending.n >= 0n && balance.n > 0n && reset > now, "metered balance or cycle window exhausted")
  const key = snap.key_unreserved_usd == null ? undefined : dec(snap.key_unreserved_usd)
  return { source, snap, observed, reset, balance, key, tier: pace(snap, now, reset, balance, c) }
}
export function probeSnapshot(input: Snapshot | undefined, c: Config["metered"], now: bigint) {
  const { source, snap, observed, reset, tier } = checkedSnapshot(input, c, now)
  ensure(tier.seat_cap > 0, tier.reason ?? "no metered seats")
  return {
    ok: true,
    source,
    observed_at: iso(observed),
    access_permitted: true,
    cycle_start: snap.cycle_start == null ? null : iso(time(snap.cycle_start)),
    cycle_reset: iso(reset),
    cycle_allocation_usd: snap.cycle_allocation_usd ?? null,
    remaining_usd: snap.remaining_usd,
    pending_debits_usd: snap.pending_debits_usd ?? 0,
    elapsed_cycle_pct: snap.elapsed_cycle_pct,
    net_spent_pct: snap.net_spent_pct,
    key_unreserved_usd: snap.key_unreserved_usd,
  }
}
type Availability = {
  headroom: number
  reason?: string | undefined
  pace_tier?: ReturnType<typeof pace>["pace_tier"]
}
export type Role = keyof typeof roleProfiles
export function routeIdlePool(snapshot: Partial<Record<Pool, Availability>>, role: Role) {
  const profile = profiles[roleProfiles[role]]
  const pace = snapshot.metered?.pace_tier ?? "unknown"
  let pool: Pool | "local" = "local",
    headroom = 0
  // Stable pool order breaks ties. Red and indeterminate pace close only metered seats.
  for (const candidate of pools) {
    if (!profile.allowed_pools.includes(candidate)) continue
    const quota = snapshot[candidate]
    if (candidate === "metered" && pace !== "green" && pace !== "yellow") continue
    if (quota && !quota.reason && Number.isSafeInteger(quota.headroom) && quota.headroom > headroom) {
      pool = candidate
      headroom = quota.headroom
    }
  }
  const reason = pool === "local" ? "no safe seats for " + role : "most available seats for " + role
  return { pool, reason, headroom, pace }
}
export function quota(
  a: Options,
  s: State,
  p: Config,
  pool: Pool,
  now: bigint,
  active: number,
  cold: bigint,
  input?: Snapshot,
  gemini?: Doc,
): Doc & Availability {
  const b = s.breakers[pool],
    run = a.get("run-id")
  if (b.circuit_open) return { headroom: 0, reason: "circuit open (" + pool + "): " + b.circuit_reason }
  if (pool === "claude") {
    const c = p.claude,
      run_starts = s.claude_starts.filter((x) => x.run_id === run).length,
      day_starts = s.claude_starts.filter((x) => time(x.started_at) > now - day).length
    const reason =
      c.supported !== true
        ? "claude disabled by policy"
        : active >= c.max_active
          ? "claude active cap reached"
          : run_starts >= c.max_per_run
            ? "claude per-run cap reached"
            : day_starts >= c.max_starts_24h
              ? "claude 24h start cap reached"
              : undefined
    const headroom = reason
      ? 0
      : Math.min(c.max_active - active, c.max_per_run - run_starts, c.max_starts_24h - day_starts)
    return { active_claude: active, run_starts, day_starts, headroom, reason }
  }
  if (pool === "gemini") {
    const c = p.gemini,
      file = a.get("antigravity-cache", c.cache_path.replace(/^~\//, homedir() + "/"))
    ensure(gemini || stat(file)?.isFile(), "missing antigravity cache")
    const l = record((gemini ?? load<Doc>(file)).usageLimits)
    ensure(!l.overagesEnabled && !l.overages_enabled, "overages enabled")
    const age = now - time(l.checkedAt)
    ensure(age >= -5000000n && age <= BigInt(c.max_age_seconds) * 1000000n, "antigravity cache stale")
    function percent(id: string) {
      const w = record(
        Array.isArray(l.windows) ? l.windows.find((x) => record(x).id === id) : record(l.windows)[id],
      )
      const reset = w.resetAt ?? w.resetsAt
      ensure(!reset || time(reset) > now, "window " + id + " reset pending")
      const pct = w.usedPercent ?? w.used_percent ?? w.usedPct
      ensure(dec(pct).n >= 0n && dec(pct).sub(dec(100)).n <= 0n, "usage out of range")
      return String(pct)
    }
    const short = percent(c.window_5h_id),
      week = percent(c.window_weekly_id)
    const hit = (x: string, y: string) => dec(short).sub(dec(x)).n >= 0n || dec(week).sub(dec(y)).n >= 0n
    const seat_cap = hit(c.stop_5h_pct, c.stop_weekly_pct)
      ? 0
      : hit(c.green_5h_pct, c.green_weekly_pct)
        ? c.yellow_seats
        : c.green_seats
    return {
      used_5h_pct: short,
      used_weekly_pct: week,
      seat_cap,
      active_gemini: active,
      headroom: Math.max(0, seat_cap - active),
      reason: !seat_cap
        ? "gemini quota threshold reached"
        : active >= seat_cap
          ? "gemini seat cap reached"
          : undefined,
    }
  }
  const c = p.metered,
    { observed, reset, balance, key, tier } = checkedSnapshot(input, c, now)
  const rate = balance.mul(new Fraction(day, reset - now > day ? reset - now : day))
  const cents = [
    dec(c.daily_cap_usd),
    rate.mul(dec(c.daily_share_ratio)),
    rate.sub(dec(c.interactive_reserve_usd)).sub(dec(c.uncertainty_usd)),
  ]
    .map((v) => v.floor(100n))
    .reduce((x, y) => (x < y ? x : y))
  const cap = cents > 0n ? cents * 1000000n : 0n
  const { runTotal, daily, open, deduct } = totals(s, now, run, observed)
  const limits = [dec(c.run_cap_usd).ceil() - runTotal, cap - daily, balance.floor(100000000n) - deduct]
  if (key) limits.push(key.floor(100000000n) - deduct)
  const funded = limits.reduce((x, y) => (x < y ? x : y)) / cold
  const reason =
    tier.seat_cap <= 0
      ? (tier.reason ?? "no metered seats")
      : active >= tier.seat_cap
        ? "metered seat cap reached"
        : funded < 1n
          ? "cold reserve exceeds remaining run, daily, key, or account budget"
          : undefined
  return {
    ...tier,
    active_metered: active,
    headroom: reason ? 0 : Math.min(tier.seat_cap - active, Number(funded)),
    b24_usd: usd(cap).slice(0, -6),
    run_committed_usd: usd(runTotal),
    day_committed_usd: usd(daily),
    unreconciled_usd: usd(open),
    snapshot_deduction_usd: usd(deduct),
    cold_reserve_usd: usd(cold),
    snapshot_observed_at: iso(observed),
    reason,
  }
}
