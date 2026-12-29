import { expect } from "@effect/vitest"
import { DatabaseSync } from "node:sqlite"
import { utimesSync } from "node:fs"
import { cli, fixture, ok, test } from "./helpers.mts"
import { atomic, json, load, mkdir, parse, read, remove, stat, type Doc } from "../src/cli.mts"
const now = 1760000000,
  secret = "private-prompt-never-emit",
  cfg = "/.config/hindsight/sources.json"
const run = (d: string, ...args: string[]) =>
  cli(d, "skills/hindsight/scripts/hindsight-discover", [
    "--home",
    d,
    "--now",
    String(now),
    "--no-gh",
    "--config",
    d + cfg,
    ...args,
  ])
function touch(file: string, data = secret, age = 1) {
  atomic(file, data)
  const time = now - age * 86400
  utimesSync(file, time, time)
}
test("metadata-only discovery covers all clients, separates parents and leaves the SQLite file untouched", (d) => {
  expect(parse(ok(run(d)))).toMatchObject({
    coverage: {
      discovered_harnesses: [],
      total_session_files: 0,
      earliest_utc: null,
      latest_utc: null,
      config_exists: false,
    },
  })
  expect(run(d, "--check").status).toBe(1)
  const brain = "/brain/id/.system_generated/logs/transcript.jsonl"
  for (const path of [
    ".claude/projects/a/s.jsonl",
    ".claude/projects/a/s/subagents/a.jsonl",
    ".codex/sessions/x/rollout-a.jsonl",
    ".codex/archived_sessions/rollout-b.jsonl.zst",
    ".gemini/antigravity-cli" + brain,
    ".t3/userdata/providers/antigravity/hash/antigravity-acp" + brain,
    ".pi/agent/sessions/p/a.jsonl",
    ".pi/agent/sessions/p/google_drive_x.jsonl",
    "logs/cursor/ok.jsonl",
    "logs/cursor/gwscli.jsonl",
    "logs/cursor/skip/a.jsonl",
  ])
    touch(d + "/" + path)
  touch(d + "/.pi/agent/sessions/p/old.jsonl", secret, 31)
  const path = d + "/.local/share/opencode"
  mkdir(path)
  const file = path + "/opencode.db",
    db = new DatabaseSync(file)
  db.exec("create table session_v2(id text, title text, time_created integer)")
  for (const days of [1, 31])
    db.prepare("insert into session_v2 values(?,?,?)").run("s" + days, secret, (now - days * 86400) * 1000)
  db.close()
  const before = [read(file), stat(file)?.mtimeMs]
  const out = ok(
    run(d, "--check", "--extra-glob", "cursor=~/logs/cursor/**/*.jsonl", "--exclude", "*/skip/*"),
  )
  expect(out).not.toContain(secret)
  expect(out).not.toContain(d)
  expect(parse(out)).toMatchObject({
    coverage: { missing_harnesses: [], total_session_files: 9 },
    harnesses: {
      claude_code: { parent_sessions: 1, subagent_files: 1 },
      codex: { session_files: 2 },
      antigravity: { session_files: 2 },
      pi: { session_files: 1 },
      opencode: { sessions: 1, table: "session_v2", excluded_out_of_window_or_undated: 1 },
    },
    custom_globs: { cursor: { session_files: 1 } },
    gh: { skipped: true },
  })
  expect([read(file), stat(file)?.mtimeMs]).toEqual(before)
  expect(stat(d + "/.config")).toBeUndefined()
})
test("config updates preserve disabled sources, overlay settings and unknown keys and reject bad inputs", (d) => {
  const path = d + cfg,
    write = (...a: string[]) => run(d, "--write-config", ...a)
  touch(d + "/.pi/agent/sessions/p/a.jsonl")
  touch(d + "/logs/x.jsonl")
  expect(write("--extra-glob", "bad").status).toBe(2)
  expect(stat(path)).toBeUndefined()
  ok(
    write(
      "--extra-glob",
      "cursor=~/logs/*.jsonl",
      "--exclude",
      "*/a/*",
      "--analytics-mcp",
      "analytics",
      "--privacy",
      "local-quotes",
    ),
  )
  expect(stat(path)!.mode & 0o777).toBe(0o600)
  expect(parse(ok(run(d, "--check")))).toMatchObject({
    check: { ok: true },
    configured_overlays: { analytics_mcp: { name: "analytics" } },
    privacy: "local-quotes",
  })
  remove(d + "/.pi")
  expect(run(d, "--check").stdout).toContain("enabled harness has no readable sessions: pi")
  const keep = { future_key: [1, 2], harnesses: { pi: { enabled: false, note: "mine" } } }
  atomic(path, json({ ...load<Doc>(path), ...keep }))
  ok(write("--exclude", "*/b/*", "--exclude", "*/a/*"))
  expect(load(path)).toMatchObject({ ...keep, exclude_globs: ["*/a/*", "*/b/*"] })
  atomic(path, json({ queries_ref: "~/missing.md", privacy: "shout" }))
  expect(run(d, "--check").stdout).toMatch(/queries_ref|privacy must be/)
  atomic(path, "{oops")
  expect(write().status).toBe(2)
  expect(read(path)).toBe("{oops")
  expect(run(d, "--check").status).toBe(1)
})
test("a single workspace reference drops the entire session including earlier clean lines", (d) => {
  const path = d + "/events.jsonl",
    filter = (file = path, ...args: string[]) => run(d, "--filter-jsonl", file, ...args)
  const { clean, tainted } = fixture<{ clean: Doc[]; tainted: Doc[] }>("envelopes")
  const lines = clean.map((x) => JSON.stringify(x)).join("\n")
  touch(path, JSON.stringify({ timestamp: now - 31 * 86400 }))
  expect(filter().status).toBe(4)
  touch(path, JSON.stringify({ timestamp: new Date(now * 1000).toISOString() }), 31)
  expect(filter().status).toBe(0)
  touch(path, lines + "\n")
  expect(ok(filter())).toBe(lines)
  for (const line of [
    ...fixture<string[]>("workspace").map((name) => JSON.stringify({ tool_result: name })),
    ...tainted.map((x) => JSON.stringify(x)),
    '{"x":"gm\\u0061il"}',
    "not json google-drive",
  ]) {
    touch(path, lines + "\n" + line + "\n")
    expect(filter()).toMatchObject({ status: 3, stdout: "" })
  }
  touch(d + "/gmail.jsonl")
  expect(filter(d + "/gmail.jsonl").status).toBe(3)
  touch(path, lines, 31)
  expect(filter()).toMatchObject({ status: 4, stdout: "" })
  for (const days of ["31", "365", "0", "-1", "nan"])
    expect(filter(path, "--lookback-days", days).status).toBe(2)
})
