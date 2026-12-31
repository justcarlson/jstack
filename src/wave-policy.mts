export function isMeteredSwarmModel(provider: string, model: string, driver = ""): boolean {
  return (
    /venice-gateway\/swarm-/i.test(model) ||
    ((provider.startsWith("opencode") || driver === "opencode") && /^swarm-/i.test(model))
  )
}
export const defaults = {
  max_live_total: 48,
  max_live_writers: 12,
  metered: {
    daily_cap_usd: "6.00",
    daily_share_ratio: "0.75",
    run_cap_usd: "3.00",
    interactive_reserve_usd: "1.50",
    uncertainty_usd: "0",
    pace_green_max: "1.00",
    pace_yellow_max: "1.10",
    green_seats: 40,
    yellow_seats: 12,
    min_elapsed_hours: 24,
    snapshot_max_age_seconds: 60,
    default_max_requests: 40,
    default_lease_ttl_seconds: 900,
    price_input_per_m: "0.15",
    price_cached_per_m: "0.0075",
    price_output_per_m: "0.60",
    max_input_tokens: 240000,
    max_output_tokens: 32768,
    reserve_prefix_tokens: 24000,
    reserve_new_input_tokens: 4000,
    reserve_output_tokens: 2500,
  },
  gemini: {
    cache_path: "~/.t3/caches/antigravity.json",
    max_age_seconds: 600,
    window_5h_id: "gemini-5h",
    window_weekly_id: "gemini-weekly",
    green_5h_pct: "50",
    green_weekly_pct: "70",
    stop_5h_pct: "75",
    stop_weekly_pct: "80",
    green_seats: 4,
    yellow_seats: 2,
  },
  xai: { supported: true, max_active: 8, max_per_run: 24, max_starts_24h: 96 },
  openai: { supported: true, max_active: 6, max_per_run: 16, max_starts_24h: 64 },
  claude: { supported: false, max_active: 2, max_per_run: 4, max_starts_24h: 16 },
}
const scoutPools = ["metered", "gemini", "xai"]
const workerPools = [...scoutPools, "openai"]
export const profiles = {
  "epic-scout": {
    lane: "A",
    kind: "reader",
    isolation: "shared",
    max_requests: 24,
    ttl_seconds: 1200,
    allowed_pools: scoutPools,
    merge_model: "fresh_synthesis",
  },
  "epic-code": {
    lane: "B",
    kind: "writer",
    isolation: "worktree",
    max_requests: 40,
    ttl_seconds: 1800,
    allowed_pools: workerPools,
    max_writers: 12,
    merge_model: "separate_code_judge",
  },
  "hill-climb-scout": {
    lane: "A",
    kind: "reader",
    isolation: "shared",
    max_requests: 24,
    ttl_seconds: 1200,
    allowed_pools: scoutPools,
  },
  "hill-climb-rung": {
    lane: "B",
    kind: "writer",
    isolation: "worktree",
    max_requests: 40,
    ttl_seconds: 1800,
    allowed_pools: workerPools,
    max_writers: 12,
    merge_model: "separate_code_judge",
  },
  "audit-scour": {
    lane: "A",
    kind: "reader",
    isolation: "shared",
    max_requests: 24,
    ttl_seconds: 1200,
    allowed_pools: scoutPools,
  },
  refutation: {
    lane: "A",
    kind: "judge",
    isolation: "shared",
    max_requests: 16,
    ttl_seconds: 900,
    allowed_pools: workerPools,
    default_to_real: false,
  },
  "hard-bug-bon": {
    lane: "B",
    kind: "writer",
    isolation: "worktree",
    max_requests: 40,
    ttl_seconds: 1800,
    allowed_pools: workerPools,
    max_writers: 12,
    merge_model: "separate_code_judge",
  },
}
export const roleProfiles = {
  research: "epic-scout",
  perf: "hill-climb-scout",
  evolve: "hill-climb-rung",
  review: "refutation",
  coder: "epic-code",
} as const satisfies Record<string, keyof typeof profiles>
export const required = [
  "artifact_digest",
  "base_sha",
  "cause",
  "changed_paths",
  "checks",
  "evidence",
  "fails_if",
  "hypothesis",
  "id",
  "invariants",
  "status",
  "task_id",
  "tradeoffs",
  "unknowns",
]
export const listFields = [
  "changed_paths",
  "invariants",
  "tradeoffs",
  "fails_if",
  "unknowns",
  "evidence",
  "checks",
]
export const metadata = [
  "tradeoffs",
  "unknowns",
  "fails_if",
  "invariants",
  "hypothesis",
  "cause",
  "changed_paths",
]
export const forbidden = ["argv", "command", "commands", "env", "gate_cmds", "shell", "test_cmd"]
export const statuses = ["blocked", "no_fix", "partial", "solved"]
export const trip = ["400", "401", "402", "403", "429", "lease_mismatch", "spend_overrun"]
