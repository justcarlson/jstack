import { DatabaseSync } from "node:sqlite"
import { gunzipSync } from "node:zlib"
import { homedir } from "node:os"
import { resolve, join } from "node:path"
import * as fs from "node:fs"
import { Match } from "effect"
import {
  args,
  atomic,
  attempt,
  ensure,
  json,
  load,
  output,
  parse,
  proc,
  read,
  record,
  run,
  stat,
  str,
  using,
  type Doc,
} from "../../../src/cli.mts"
import {
  LABELS,
  PATTERNS,
  CODEX_WORLD_STATE_STATIC_KEYS as keys,
  STATIC_ATTACHMENT_TYPES as attachments,
  STATIC_REMINDER_PREFIX as prefix,
  WORKSPACE_RE as workspace,
  SECRET_VALUE_RE as secret,
} from "../../../src/hindsight.mts"
function tainted(line: string) {
  const value = attempt(() => parse(line))
  if (value === undefined) return workspace.test(line)
  const o = record(value),
    m = record(o.message),
    p = record(o.payload),
    system = (role: unknown) => role === "system" || role === "developer"
  if (o.type === "attachment" && attachments.includes(str(record(o.attachment).type))) return false
  if (o.type === "api-request-blob") {
    if (m.role === "system") return false
    if (m.role === "user" && Array.isArray(m.content))
      m.content = m.content.filter((block) => {
        const b = record(block),
          text = str(b.text).trim()
        return !(
          b.type === "text" &&
          text.startsWith(prefix) &&
          text.endsWith("</system-reminder>") &&
          text.split("</system-reminder>").length === 2
        )
      })
  } else if (o.type === "response_item" && p.type === "message") {
    if (system(p.role)) return false
    const meta = record(p.internal_chat_message_metadata_passthrough),
      k = meta.content_item_kinds,
      im = meta.content_item_metadata
    if (
      p.role === "user" &&
      Array.isArray(p.content) &&
      Array.isArray(k) &&
      Array.isArray(im) &&
      p.content.length === k.length &&
      k.length === im.length
    )
      p.content = p.content.filter(
        (_, i) => k[i] !== "agents_md.instructions" || record(record(im[i]).provenance).type !== "agents_md",
      )
  } else if (o.type === "world_state") {
    for (const key of keys) delete record(p.state)[key]
  } else if (system(o.role) && !Object.hasOwn(o, "tool_calls")) return false
  return workspace.test(JSON.stringify(value))
}
function clean(value: unknown): unknown {
  if (typeof value === "string") return secret.test(value) ? "<redacted>" : value
  if (Array.isArray(value)) return value.map(clean)
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), clean(v)]))
  return value
}
const iso = (n: number | undefined) =>
  n === undefined ? null : new Date(Math.floor(n) * 1000).toISOString().replace(".000Z", "Z")
const object = (v: unknown): v is Doc => !!v && typeof v === "object" && !Array.isArray(v)
function checkGh(repo: string) {
  const cmd = (argv: string[]) => proc(argv, repo || ".", { timeout: 5000 })
  const { status } = cmd(["gh", "auth", "status"])
  const isGit = !!repo && cmd(["git", "rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true"
  return {
    installed: status !== 127,
    authenticated: !status,
    status:
      status === 127
        ? "not_installed"
        : status === 124
          ? "timeout"
          : status
            ? "unauthenticated"
            : "authenticated",
    ...(repo
      ? {
          repo: {
            path_is_git_repo: isGit,
            ...(isGit && !status
              ? { gh_resolves_repo: !cmd(["gh", "repo", "view", "--json", "nameWithOwner"]).status }
              : {}),
          },
        }
      : {}),
  }
}
run(() => {
  const a = args(
    "home config extra-glob exclude analytics-mcp analytics-queries privacy repo lookback-days now filter-jsonl",
    "no-gh human check write-config help",
  )
  if (a.has("help")) {
    console.log("hindsight-discover [--check] [--write-config] [--human] [--filter-jsonl FILE]")
    return
  }
  const now = a.num("now", Date.now() / 1000),
    days = a.num("lookback-days", 30),
    start = now - 86400 * days
  ensure(days > 0 && days <= 30, "lookback must be above 0 and at most 30 days", 2)
  const recent = (n: number) => n >= start && n <= now + 86400
  const home = resolve(a.get("home", homedir()).replace(/^~\//, homedir() + "/")),
    expand = (p: string) => resolve(home, p.replace(/^~\//, "")),
    tilde = (p: string) => (p.startsWith(home + "/") ? "~" + p.slice(home.length) : p)
  if (a.has("filter-jsonl")) {
    const path = a.need("filter-jsonl").replace(/^~\//, homedir() + "/")
    ensure(
      !workspace.test(path) && !workspace.test(fs.realpathSync(path)),
      "dropped: Workspace-named path",
      3,
    )
    const fallback = fs.statSync(path).mtimeMs / 1000
    const text = path.endsWith(".gz") ? gunzipSync(fs.readFileSync(path)).toString() : read(path)
    const lines = text.split(/\r?\n/)
    ensure(!lines.some(tainted), "dropped: Workspace-tainted session", 3)
    const kept = lines.filter((line) => {
      if (!line.trim()) return false
      const event = record(attempt(() => parse(line)))
      const stamp =
        event.timestamp ?? event.time ?? event.ts ?? event.created_at ?? record(event.payload).timestamp
      if (stamp == null) return recent(fallback)
      const value = Number(stamp)
      return recent(
        Number.isFinite(value) ? (value > 1e11 ? value / 1000 : value) : Date.parse(str(stamp)) / 1000,
      )
    })
    ensure(!text || kept.length, "dropped: outside lookback window", 4)
    if (kept.length) process.stdout.write(kept.join("\n") + "\n")
    return
  }
  const path = a
    .get("config", process.env.HINDSIGHT_CONFIG || join(home, ".config/hindsight/sources.json"))
    .replace(/^~\//, homedir() + "/")
  const raw = stat(path) ? attempt(() => load(path)) : {},
    cfg = object(raw) ? raw : {},
    errors: string[] = [],
    warnings: string[] = []
  const config_error = object(raw) ? undefined : "config is not valid JSON or a JSON object"
  if (config_error) errors.push(config_error)
  const extra = Object.create(null) as Record<string, string>
  if (
    cfg.custom_globs != null &&
    (!object(cfg.custom_globs) || !Object.values(cfg.custom_globs).every((x) => typeof x === "string"))
  )
    errors.push("custom_globs must map names to glob strings")
  else Object.assign(extra, cfg.custom_globs)
  for (const item of a.all("extra-glob")) {
    const i = item.indexOf("=")
    ensure(i > 0 && i < item.length - 1, "--extra-glob needs NAME=GLOB", 2)
    extra[item.slice(0, i)] = item.slice(i + 1)
  }
  const excludes = a.all("exclude")
  if (cfg.exclude_globs != null) {
    if (Array.isArray(cfg.exclude_globs) && cfg.exclude_globs.every((x) => typeof x === "string"))
      excludes.unshift(...cfg.exclude_globs)
    else errors.push("exclude_globs must be a list of glob strings")
  }
  const excluded = excludes.map(
    (g) =>
      new RegExp(
        "^" +
          g
            .replace(/[.+^$(){}|[\]\\]/g, "\\$&")
            .replaceAll("*", ".*")
            .replaceAll("?", ".") +
          "$",
      ),
  )
  function find(pattern: string, hidden = false) {
    if (secret.test(pattern)) return []
    return fs
      .globSync(expand(pattern), { dot: hidden } as fs.GlobOptionsWithoutFileTypes)
      .filter((path) => {
        const p = String(path)
        return (
          !workspace.test(tilde(p)) &&
          !excluded.some((re) => re.test(p)) &&
          stat(p)?.isFile() &&
          recent(fs.statSync(p).mtimeMs / 1000)
        )
      })
      .map((p) => fs.realpathSync(String(p)))
  }
  const stamps: number[] = []
  function info(times: number[]) {
    times.sort((a, b) => a - b)
    if (times.length) stamps.push(times[0]!, times.at(-1)!)
    return {
      found: !!times.length,
      session_files: times.length,
      earliest_utc: iso(times[0]),
      latest_utc: iso(times.at(-1)),
    }
  }
  const files = (paths: string[]) => info([...new Set(paths)].map((p) => fs.statSync(p).mtimeMs / 1000))
  function database() {
    const file = join(home, ".local/share/opencode/opencode.db")
    if (!stat(file)?.isFile()) return info([])
    return (
      attempt(() => {
        const db = new DatabaseSync(file, { readOnly: true, timeout: 1000 })
        return using(
          () => {
            for (const table of ["session_v2", "session"]) {
              if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
                continue
              const has = db
                .prepare("PRAGMA table_info(" + table + ")")
                .all()
                .some((x) => x.name === "time_created")
              const rows = db
                .prepare("SELECT " + (has ? "time_created" : "NULL AS time_created") + " FROM " + table)
                .all()
              const times = rows
                .map((x) => (x.time_created == null ? NaN : Number(x.time_created)))
                .map((x) => (x > 1e11 ? x / 1000 : x))
                .filter(recent)
              return {
                ...info(times),
                readable: true,
                table,
                sessions: times.length,
                excluded_out_of_window_or_undated: rows.length - times.length,
              }
            }
            return { ...info([]), found: true, readable: false, error: "no_session_table" }
          },
          () => db.close(),
        )
      }) ?? { ...info([]), found: true, readable: false, error: "SQLiteError" }
    )
  }
  const hs = record(cfg.harnesses),
    disabled: string[] = [],
    found: string[] = [],
    missing: string[] = [],
    harnesses: Record<string, Doc> = {},
    custom_globs: Record<string, Doc> = Object.create(null)
  if (cfg.harnesses != null && !object(cfg.harnesses)) errors.push("harnesses must be an object")
  for (const [key, x] of Object.entries(hs))
    if (!Object.hasOwn(LABELS, key) || !object(x)) errors.push("invalid harness: " + key)
  for (const name of Object.keys(LABELS)) {
    if (record(hs[name]).enabled === false) {
      disabled.push(name)
      continue
    }
    if (name === "opencode") harnesses[name] = database()
    else {
      const patterns = PATTERNS[name as keyof typeof PATTERNS]
      const lists = patterns.map(([, p]) => find(p!, name === "antigravity"))
      if (name === "antigravity") lists.push(find(".gemini/**/.system_generated/logs/transcript.jsonl", true))
      harnesses[name] = {
        ...files(lists.flat()),
        ...(name === "claude_code"
          ? { parent_sessions: lists[0]!.length, subagent_files: lists[1]!.length }
          : {}),
      }
    }
    const result = harnesses[name]!
    if (result.found && result.readable !== false) found.push(name)
    else {
      missing.push(name)
      if (hs[name]) errors.push("enabled harness has no readable sessions: " + name)
    }
  }
  const active = [...found]
  for (const [key, p] of Object.entries(extra)) {
    const details = files(find(p))
    custom_globs[key] = { ...details, glob: tilde(expand(p)) }
    if (details.found) active.push(key)
    else if (a.has("write-config") || Object.hasOwn(record(cfg.custom_globs), key))
      errors.push("custom glob matches no files: " + key)
  }
  if (a.has("write-config")) {
    ensure(!config_error, "refusing to overwrite invalid config", 2)
    cfg.version = 1
    cfg.harnesses = hs
    for (const k of found) hs[k] ??= { enabled: true }
    if (Object.keys(extra).length) cfg.custom_globs = extra
    if (excludes.length) cfg.exclude_globs = [...new Set(excludes)]
    for (const [key, opt] of [
      ["analytics_mcp", "analytics-mcp"],
      ["queries_ref", "analytics-queries"],
      ["privacy", "privacy"],
    ] as const)
      if (a.has(opt)) cfg[key] = a.need(opt)
    ensure(!secret.test(json(cfg)), "write-config failed: secret-like value", 2)
    ensure(
      !a.has("privacy") || ["local-quotes", "paraphrase"].includes(a.get("privacy")),
      "invalid privacy",
      2,
    )
    atomic(path, json(cfg))
  }
  if (secret.test(json(cfg))) errors.push("secret-like value in sources.json")
  if (cfg.privacy != null && !["local-quotes", "paraphrase"].includes(str(cfg.privacy)))
    errors.push("privacy must be one of: paraphrase, local-quotes")
  const overlays: Doc = {}
  for (const k of ["analytics_mcp", "t3_mcp"]) {
    if (k in cfg && !(str(cfg[k]) || typeof cfg[k] === "boolean"))
      errors.push(k + " must be a non-empty string or true")
    if (cfg[k]) {
      overlays[k] = { name: str(cfg[k]) || true, status: "declared" }
      warnings.push(k + " declared; verify in session")
    }
  }
  if (cfg.queries_ref) {
    const ref = str(cfg.queries_ref),
      exists = !!stat(expand(ref))?.isFile()
    overlays.queries_ref = { path: tilde(ref), exists }
    if (!exists) errors.push("queries_ref file does not exist")
  }
  if (!active.length) errors.push("no readable log source found")
  const coverage = {
    discovered_harnesses: found,
    missing_harnesses: missing,
    disabled_harnesses: disabled,
    total_session_files: [...Object.values(harnesses), ...Object.values(custom_globs)].reduce(
      (sum, x) => sum + Number(x.session_files),
      0,
    ),
    earliest_utc: iso(stamps.length ? Math.min(...stamps) : undefined),
    latest_utc: iso(stamps.length ? Math.max(...stamps) : undefined),
    config_exists: !!stat(path),
    lookback_days: days,
    window_start_utc: iso(start),
    workspace_tainted_paths_skipped: true,
  }
  const check = a.has("check") ? { ok: !errors.length, active_sources: active, errors, warnings } : undefined
  const result = clean({
    coverage,
    harnesses,
    custom_globs,
    gh: a.has("no-gh") ? { skipped: true } : checkGh(a.get("repo")),
    t3_code: { userdata_detected: !!stat(join(home, ".t3/userdata"))?.isDirectory() },
    configured_overlays: overlays,
    config_path: tilde(path),
    config_error,
    privacy: cfg.privacy,
    wrote_config: a.has("write-config") ? tilde(path) : undefined,
    check,
    note: "Missing sources are coverage gaps. Counts exclude older files and Workspace paths.",
  })
  const view = a.has("human") ? { _tag: "Human" as const } : { _tag: "Json" as const }
  Match.value(view).pipe(
    Match.tag("Human", () =>
      console.log(
        clean(
          [
            coverage.total_session_files + " session files",
            ...Object.entries(harnesses).map(
              ([k, v]) => LABELS[k as keyof typeof LABELS] + ": " + v.session_files,
            ),
            ...(check ? [...errors, ...warnings] : []),
          ].join("\n"),
        ),
      ),
    ),
    Match.tag("Json", () => {
      output(result)
    }),
    Match.exhaustive,
  )
  return check && !check.ok ? 1 : 0
})
