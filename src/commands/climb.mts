import { Result } from "effect"
import { parse as toml } from "smol-toml"
import { join, resolve, relative } from "node:path"
import * as fs from "node:fs"
import {
  args,
  atomic,
  attempt,
  CliFailure,
  describe,
  ensure,
  fail,
  json,
  load,
  now,
  output,
  parse,
  proc,
  read,
  record,
  run,
  sha,
  stat,
  str,
  syncDir,
  temporary,
  type Options,
  type Doc,
} from "../cli.mts"
import { defaults } from "../wave-policy.mts"
import { locked } from "../lock.mts"
import { arg, evaluate, round } from "../sprt.mts"
import { gate0, preflight } from "../climb-checks.mts"
const schema = "jstack.climb/1",
  lanes = ["structural", "systems", "simplification", "crossover"]
const digest = (p: string) => sha(fs.readFileSync(p))
function strings(x: unknown) {
  ensure(Array.isArray(x) && x.every((s) => typeof s === "string" && s), "expected list of strings", 2)
  return x as string[]
}
function command(v: unknown) {
  if (typeof v !== "string") return strings(v ?? [])
  return (v.match(/(?:[^\s"'\\]|\\.|"[^"]*"|'[^']*')+/g) ?? []).map((x) =>
    x.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, "$1$2$3"),
  )
}
function charter(path: string) {
  const raw = toml(read(path)),
    ev = record(raw.evaluator),
    hold = record(raw.holdout),
    search = record(raw.search),
    objectives: Record<string, { direction: string; noise: number; min_delta: number }> = Object.create(null)
  ensure(command(ev.command).length, "evaluator.command required", 2)
  for (const [key, s] of Object.entries(record(raw.objectives))) {
    ensure(
      Array.isArray(s) &&
        s.length === 3 &&
        ["min", "max"].includes(s[0]) &&
        s.slice(1).every((x) => Number.isFinite(x) && x >= 0),
      "invalid objective " + key,
      2,
    )
    objectives[key] = { direction: s[0], noise: s[1], min_delta: s[2] }
  }
  const names = Object.keys(objectives),
    globs = strings(raw.mutable_globs),
    mode = str(search.mode ?? "B"),
    regime = str(raw.cost_regime ?? search.cost_regime ?? "cheap")
  ensure(
    names.length &&
      globs.length &&
      ["A", "B", "C"].includes(mode) &&
      ["cheap", "medium", "expensive"].includes(regime),
    "invalid charter",
    2,
  )
  function num(x: unknown, fallback: number, min = 1) {
    const n = x ?? fallback
    ensure(typeof n === "number" && Number.isFinite(n) && n >= min, "invalid charter number", 2)
    return n
  }
  const limits: Record<string, number | null> = {}
  for (const k of ["max_rungs", "max_cost_usd", "max_wall_hours"]) {
    const value = record(raw.budget)[k]
    limits[k] = value == null ? null : num(value, 0, 0)
  }
  return {
    objectives,
    names,
    globs,
    mode,
    regime,
    limits,
    goal: str(raw.goal) || str(raw.name),
    ev: strings(ev.pin_files ?? []),
    pins: strings(hold.pin_files ?? []),
    command: command(hold.command),
    gap: num(hold.max_goodhart_gap, 0.05, 0),
    cadence: num(hold.cadence_keeps, 3),
    simplify: num(search.simplify_every, 6),
    cap: num(record(raw.guardrails).max_net_loc_per_rung, 200),
  }
}
type Contract = {
  schema: string
  root: string
  run_id: string
  charter_path: string
  charter_sha256: string
  evaluator_pins: Record<string, string>
  holdout_pins: Record<string, string>
}
const empty = (run_id: string) => ({
  schema,
  run_id,
  created: now(),
  rungs: 0,
  stall_count: 0,
  keeps_since_holdout: 0,
  keeps_since_simplify: 0,
  cost_usd: 0,
  wall_sec: 0,
  counts: { kept: 0, reverted: 0, infra_error: 0 },
  holdout_checks: 0,
  goodhart_alerts: 0,
})
type State = ReturnType<typeof empty>
type Rung = {
  kind: "rung"
  outcome: keyof State["counts"]
  rung_id: string
  parent_id: string
  lane: string
  metrics: Record<string, number>
  hypothesis: string
  reason: string
} & Doc
type Entry = Rung | ({ kind: "holdout" } & Doc)
function publish(d: string, state: State, entries: Entry[]) {
  // Stable public names follow one generation pointer. Readers take the run
  // lock across both opens. An interrupted writer leaves the old pair visible.
  const next = fs.mkdtempSync(join(d, ".snapshot-"))
  const current = join(d, ".current"),
    old = attempt(() => fs.readlinkSync(current))
  const files = {
    "state.json": json(state),
    "ledger.jsonl": entries.map((x) => JSON.stringify(x) + "\n").join(""),
  }
  for (const [name, text] of Object.entries(files)) atomic(join(next, name), text)
  const link = next + ".link"
  fs.symlinkSync(relative(d, next), link)
  fs.renameSync(link, current)
  for (const name of Object.keys(files)) {
    const path = join(d, name),
      target = ".current/" + name
    if (attempt(() => fs.readlinkSync(path)) === target) continue
    fs.symlinkSync(target, link)
    fs.renameSync(link, path)
  }
  syncDir(d)
  if (old && /^\.snapshot-[\w-]+$/.test(old)) fs.rmSync(join(d, old), { recursive: true, force: true })
}
function processRun(a: Options, d: string, cmd: string): Doc {
  const path = join(d, "charter.lock")
  if (cmd === "init") {
    ensure(!stat(path), "already initialized", 2)
    const charter_path = a.need("charter"),
      c = charter(charter_path),
      charter_sha256 = digest(charter_path),
      run_id = a.get("run-id", "run-" + charter_sha256.slice(0, 8))
    ensure(/^[a-zA-Z0-9._-]+$/.test(run_id), "invalid run id", 2)
    const pins = (files: string[]) => Object.fromEntries(files.map((p) => [p, digest(p)]))
    const lock = {
      schema,
      run_id,
      charter_path,
      charter_sha256,
      created: now(),
      root: process.cwd(),
      evaluator_pins: pins(c.ev),
      holdout_pins: pins(c.pins),
    }
    publish(d, empty(run_id), [])
    atomic(path, json(lock))
    return { ok: true, run_id, charter_sha256, pinned_files: [...c.ev, ...c.pins].sort(), lock: path }
  }
  ensure(stat(path), "run init first", 2)
  function contract() {
    const lock = attempt(() => load<Contract>(path))
    ensure(
      lock?.schema === schema && attempt(() => digest(lock.charter_path)) === lock.charter_sha256,
      "charter changed or unreadable",
      3,
    )
    for (const [p, hash] of Object.entries(lock.evaluator_pins))
      ensure(attempt(() => digest(p)) === hash, "pinned file " + p + " changed", 3)
    for (const [p, hash] of Object.entries(lock.holdout_pins))
      ensure(attempt(() => digest(resolve(lock.root, p))) === hash, "holdout file " + p + " changed", 3)
    return lock
  }
  const lock = contract(),
    c = charter(lock.charter_path),
    run_id = lock.run_id
  if (cmd === "preflight") return preflight(a, d, lock.root, c.pins)
  if (cmd === "gate0")
    return gate0(a, d, [...c.ev, ...c.pins, lock.charter_path, path], c.pins, c.globs, c.cap)
  const s = load<State>(join(d, "state.json")),
    entries = read(join(d, "ledger.jsonl"))
      .split("\n")
      .filter(Boolean)
      .map((x) => parse<Entry>(x))
  const rungs = entries.filter((e) => e.kind === "rung")
  ensure(
    s.run_id === run_id &&
      rungs.length === s.rungs + s.counts.infra_error &&
      entries.length === rungs.length + s.holdout_checks,
    "inconsistent state and ledger",
    3,
  )
  const progress = () => {
    const used: Record<string, number> = {
      max_cost_usd: round(s.cost_usd),
      max_rungs: s.rungs,
      max_wall_hours: round(s.wall_sec / 3600),
    }
    const exceeded = Object.keys(used).filter((k) => c.limits[k] && used[k]! >= c.limits[k]!)
    const remaining = Object.fromEntries(
      Object.keys(used).map((k) => [k, c.limits[k] == null ? null : round(c.limits[k] - used[k]!)]),
    )
    const n = s.stall_count
    return {
      budget: { limits: c.limits, used, remaining, exceeded },
      budget_exceeded: !!exceeded.length,
      stall_count: n,
      stall_level: n >= 10 ? "L3" : n >= 6 ? "L2" : n >= 3 ? "L1" : "L0",
      holdout_due: !!(c.pins.length || c.command.length) && s.keeps_since_holdout >= c.cadence,
      simplify_due: s.keeps_since_simplify >= c.simplify,
    }
  }
  if (cmd === "record") {
    const outcome = a.need("outcome") as keyof State["counts"],
      lane = a.get("lane"),
      pool = a.get("pool"),
      wave_gate = a.get("wave-gate")
    ensure(
      Object.hasOwn(s.counts, outcome) &&
        (!lane || lanes.includes(lane)) &&
        ["", "gemini", "claude"].includes(pool) &&
        ["", "pass", "fail", "skip"].includes(wave_gate),
      "invalid outcome, lane, pool or wave gate",
      2,
    )
    const metrics = arg(a.get("metrics", "{}"))
    ensure(metrics && typeof metrics === "object" && !Array.isArray(metrics), "expected metrics object", 2)
    ensure(
      outcome !== "kept" ||
        (wave_gate !== "fail" && c.names.every((k) => Number.isFinite(record(metrics)[k]))),
      "a kept rung needs passing checks and numeric metrics",
      2,
    )
    const rung_id = a.get("rung-id", "r" + String(rungs.length + 1).padStart(3, "0")),
      cost_usd = a.num("cost-usd", 0),
      wall_sec = a.num("wall-sec", 0)
    ensure(
      !rungs.some((x) => x.rung_id === rung_id) && cost_usd >= 0 && wall_sec >= 0,
      "duplicate rung or negative cost",
      2,
    )
    entries.push({
      kind: "rung",
      rung_id,
      parent_id: a.get("parent-id", "base"),
      lane,
      hypothesis: a.get("hypothesis"),
      commit_sha: a.get("commit-sha"),
      ref: a.get("ref"),
      metrics: metrics as Record<string, number>,
      net_loc: a.num("net-loc", 0),
      gate_reached: a.get("gate-reached"),
      outcome,
      reason: a.get("reason"),
      cost_usd,
      wall_sec,
      pool,
      lease_id: a.get("lease-id"),
      wave_gate,
      tree_sha: a.get("tree-sha"),
      timestamp: now(),
    })
    s.cost_usd += cost_usd
    s.wall_sec += wall_sec
    s.counts[outcome]++
    if (outcome !== "infra_error") {
      s.rungs++
      if (outcome === "kept") {
        s.stall_count = 0
        s.keeps_since_holdout++
        s.keeps_since_simplify++
      } else s.stall_count++
      if (lane === "simplification") s.keeps_since_simplify = 0
    }
    publish(d, s, entries)
    return { ok: true, rung_id, outcome, ...progress() }
  }
  if (cmd === "holdout") {
    ensure(a.has("dev-delta"), "need --dev-delta", 2)
    const dev_delta = a.num("dev-delta", 0)
    let holdout_delta: unknown
    if (a.has("run")) {
      ensure(c.command.length, "missing holdout command", 2)
      const result = proc(c.command, lock.root, { timeout: a.num("timeout", 600) * 1000 })
      ensure(!result.status, "holdout command exited " + result.status, 4)
      holdout_delta = attempt(() => parse<Doc>(result.stdout).holdout_delta)
      ensure(
        typeof holdout_delta === "number" && Number.isFinite(holdout_delta),
        "holdout_delta must be finite",
        4,
      )
      contract()
    } else {
      ensure(a.has("holdout-delta"), "need --holdout-delta", 2)
      holdout_delta = a.num("holdout-delta", 0)
    }
    const goodhart_gap = dev_delta - Number(holdout_delta),
      alert = goodhart_gap > c.gap + 1e-12
    s.holdout_checks++
    if (alert) s.goodhart_alerts++
    else s.keeps_since_holdout = 0
    const rec = {
      dev_delta,
      holdout_delta,
      goodhart_gap,
      max_goodhart_gap: c.gap,
      verdict: alert ? "goodhart_alert" : "pass",
    }
    entries.push({ kind: "holdout", ...rec, timestamp: now() })
    publish(d, s, entries)
    return { ok: !alert, code: alert ? 5 : 0, ...rec }
  }
  const archive = rungs.filter(
    (x) => x.outcome === "kept" && c.names.every((k) => Number.isFinite(x.metrics[k])),
  )
  const signed = (x: Rung, k: string) => x.metrics[k]! * (c.objectives[k]!.direction === "max" ? 1 : -1)
  const frontier = (all: Rung[]) =>
    all.filter(
      (x) =>
        !all.some(
          (y) =>
            c.names.every((k) => signed(y, k) >= signed(x, k)) &&
            c.names.some((k) => signed(y, k) > signed(x, k)),
        ),
    )
  const front = frontier(archive),
    prog = progress()
  const lane_win_rates = Object.fromEntries(
    lanes.map((lane) => {
      const rows = rungs.filter((x) => x.lane === lane && x.outcome !== "infra_error"),
        kept = rows.filter((x) => x.outcome === "kept").length
      return [lane, { attempts: rows.length, kept, win_rate: round(kept / (rows.length || 1)) }]
    }),
  )
  if (cmd === "report-data")
    return {
      ok: true,
      run_id,
      objectives: c.objectives,
      rung_timeline: rungs,
      frontier_progression: archive.map((x, i) => ({
        rung_id: x.rung_id,
        frontier_size: frontier(archive.slice(0, i + 1)).length,
        archive_size: i + 1,
      })),
      lane_win_rates,
      holdout_checks: entries.filter((x) => x.kind === "holdout"),
    }
  const spans = c.names.map((k) => {
    const values = archive.map((x) => signed(x, k))
    return { k, min: Math.min(...values), max: Math.max(...values) }
  })
  const best = Object.fromEntries(
    spans.map(({ k, max }) => [
      k,
      archive.length ? max * (c.objectives[k]!.direction === "max" ? 1 : -1) : null,
    ]),
  )
  if (cmd === "status")
    return { ...s, ok: true, frontier_size: front.length, archive_size: archive.length, best, ...prog }
  const ranked = (archive.length ? archive : [undefined])
    .map((x) => {
      const id = x?.rung_id ?? "base",
        children_spawned = rungs.filter((r) => r.parent_id === id && r.outcome !== "infra_error").length
      const explore = a.num("exploration", 0.5) / Math.sqrt(1 + children_spawned),
        on_frontier = !x || front.includes(x)
      const fit = x
        ? spans.reduce(
            (sum, { k, min, max }) => sum + (max > min ? (signed(x, k) - min) / (max - min) : 0.5),
            0,
          ) / spans.length
        : 0
      return {
        id,
        score: round(Number(on_frontier) + fit + explore),
        pareto_rank_bonus: Number(on_frontier),
        normalized_fitness: round(fit),
        exploration_bonus: round(explore),
        children_spawned,
        on_frontier,
        metrics: x?.metrics ?? {},
      }
    })
    .sort((x, y) => y.score - x.score || x.id.localeCompare(y.id))
  if (cmd === "select-parents") {
    const count = a.num("count", 3)
    ensure(
      Number.isInteger(count) && count >= 1 && count <= defaults.max_live_writers,
      "writer cap is " + defaults.max_live_writers,
      2,
    )
    const stone =
      prog.stall_level === "L0"
        ? null
        : ranked.toSorted((x, y) => x.children_spawned - y.children_spawned || x.id.localeCompare(y.id))[0]!
            .id
    const assignments = Array.from({ length: count }, (_, i) => {
      const simplify = !i && prog.simplify_due,
        lane = simplify ? "simplification" : lanes[(Math.floor(s.stall_count / 3) + i) % 4]!
      const parent_id = !simplify && stone && i === count - 1 ? stone : ranked[i % ranked.length]!.id
      return {
        slot: i + 1,
        lane,
        parent_id,
        ...(lane === "crossover"
          ? { second_parent_id: ranked.find((x) => x.id !== parent_id)?.id ?? null }
          : {}),
      }
    })
    return {
      ok: true,
      parents: ranked.slice(0, count),
      assignments,
      frontier: ranked.filter((x) => x.on_frontier).map((x) => x.id),
      archive_size: archive.length,
      stepping_stone: stone,
      ...prog,
    }
  }
  ensure(cmd === "digest", "unknown command", 2)
  const max_tokens = a.num("max-tokens", 2500)
  const text = [
    "# Frontier Digest: " + run_id,
    "## Charter",
    c.goal,
    JSON.stringify(c.objectives),
    c.mode + " " + c.regime + " max net LoC " + c.cap,
    "## Pareto frontier",
    ...front
      .slice(0, 5)
      .map((x) => x.rung_id + " " + JSON.stringify(x.metrics) + " " + x.hypothesis.slice(0, 100)),
    "## Top wins",
    ...ranked
      .slice(0, 5)
      .map(
        (x) =>
          x.id + " " + x.score + " " + (archive.find((r) => r.rung_id === x.id)?.reason ?? "").slice(0, 100),
      ),
    "## Dead-end graveyard",
    ...rungs
      .filter((x) => x.outcome === "reverted")
      .slice(-12)
      .reverse()
      .map((x) => x.rung_id + " " + x.hypothesis.slice(0, 100) + " | " + x.reason.slice(0, 100)),
    "## Unexplored axes",
    JSON.stringify(lane_win_rates),
    "## Status",
    JSON.stringify(prog),
  ].join("\n")
  const body = Buffer.from(text + "\n")
    .subarray(0, Math.max(0, 4 * (max_tokens - 1)))
    .toString()
    .replace(/\ufffd$/, "")
  atomic(join(d, "digest.md"), body)
  return { ok: true, max_tokens, tokens: Math.ceil(Buffer.byteLength(body) / 4), digest: body }
}
function cli(argv: string[]): Doc {
  const a = args(
    "dir charter run-id min-free-mb base diff-file mode direction min-delta min-worthwhile-gain max-acceptable-loss baseline-command candidate-command rounds warmup max-p95-ms max-peak-rss max-bundle-bytes baseline candidate pairs alpha beta net-loc eps seed min-pairs max-pairs outcome rung-id parent-id lane hypothesis commit-sha ref metrics gate-reached reason cost-usd wall-sec pool lease-id wave-gate tree-sha count exploration max-tokens dev-delta holdout-delta timeout",
    "json allow-dirty run help",
    argv,
  )
  const cmd = a.pos[0] ?? "",
    d = a.get("dir", ".climb")
  if (a.has("help"))
    return {
      ok: true,
      commands:
        "init preflight gate0 eval-sprt record select-parents digest holdout status report-data self-test",
    }
  if (cmd === "eval-sprt") return evaluate(a)
  if (cmd === "self-test")
    return temporary((tmp) => {
      const file = join(tmp, "charter.toml"),
        dir = join(tmp, "state")
      atomic(
        file,
        'mutable_globs=["src/**"]\n[evaluator]\ncommand=["node"]\n[objectives]\nx=["max",0.0,0.1]\n[budget]\nmax_rungs=1\n',
      )
      cli(["init", "--charter", file, "--dir", dir])
      const reply = cli(["record", "--outcome", "kept", "--metrics", '{"x":1}', "--dir", dir])
      ensure(reply.budget_exceeded && cli(["status", "--dir", dir]).rungs === 1, "commit mismatch")
      ensure(cli(["eval-sprt", "--baseline", "0", "--candidate", "1"]).ok, "gain missed")
      return { ok: true }
    })
  return locked(join(d, ".run.lock"), () => processRun(a, d, cmd))
}
run(() => {
  const result = Result.try(() => cli(process.argv.slice(2)))
  const data: Doc = Result.isSuccess(result)
    ? result.success
    : {
        ok: false,
        error: describe(result.failure),
        code: result.failure instanceof CliFailure ? result.failure.code : 2,
      }
  const code = Number(data.code ?? (data.ok ? 0 : 1))
  if (process.argv.includes("--json")) output({ ...data, schema, command: process.argv[2], exit_code: code })
  else if (data.error) fail(str(data.error), code)
  else if (data.digest) console.log(data.digest)
  else for (const [k, v] of Object.entries({ ...data, exit_code: code })) console.log(k + ":", v)
  return code
})
