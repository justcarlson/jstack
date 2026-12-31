import { readiness, reconcile, type Observation } from "../src/ship.mts"
import { executed } from "../src/test-report.mts"
import { evaluate } from "../src/sprt.mts"
import { debt } from "../src/debt.mts"

import { expect, it } from "@effect/vitest"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { chmodSync, mkdtempSync, readlinkSync, symlinkSync, utimesSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { hostname, tmpdir } from "node:os"
import { cli, env, git, ok, repo, root, test, interruptPublish } from "./helpers.mts"
import { args, atomic, json, load, parse, proc, read, remove, sha, stat, type Doc } from "../src/cli.mts"
import { locked } from "../src/lock.mts"
import { dec } from "../src/money.mts"
import { reserve } from "../src/quota.mts"
import { defaults, profiles } from "../src/wave-policy.mts"
const wave = "bin/jstack.mjs wave",
  waveSource = "bin/jstack.mts wave"
const when = "2026-12-27T19:24:54Z"
const ledger = ["--state=ledger", "--now=" + when]
const task = "--coordinator-id=a --task-id=t --run-id=r --wave-id=w --provider=p --model=m".split(" ")
const admission = ["admit", ...ledger, ...task]
const candidateResult = (id: string, base_sha: string, file: string, patch: string) =>
  json({
    id,
    task_id: "t",
    base_sha,
    status: "solved",
    cause: "flag",
    hypothesis: "fix",
    changed_paths: [file],
    evidence: [],
    invariants: ["inv"],
    tradeoffs: ["tr"],
    fails_if: ["fi"],
    unknowns: ["u"],
    checks: [],
    artifact_digest: sha("patch\0" + patch),
  })
it("metered anomaly profiles fund full concurrency under cache-aware reserves", () => {
  const { metered: m } = defaults
  const runCap = dec(m.run_cap_usd).ceil()
  expect(runCap).toBeLessThanOrEqual(dec(m.daily_cap_usd).ceil())
  for (const [name, p] of Object.entries(profiles)) {
    expect(p.allowed_pools, name).toContain("metered")
    const seats = BigInt(p.kind === "writer" ? defaults.max_live_writers : m.green_seats)
    expect(seats * reserve(args("", "", []), m, p.max_requests), name).toBeLessThanOrEqual(runCap)
  }
})
test("twin wave rounds reserves, enforces pace tiers, and caps metered writers via profiles", (d) => {
  atomic(d + "/policy", json({ metered: { run_cap_usd: "0.50" } }))
  const call = (...a: string[]) => cli(d, waveSource, a)
  const run = (extra: string, file = "snapshot") =>
    call(...admission, "--pool=metered", "--metered-snapshot=" + file, ...extra.split(" "))
  const admit = (k: string, amt: string) =>
    run(`--policy=policy --cold-reserve-usd=${amt} --idempotency-key=${k}`)
  const snap = { observed_at: when, remaining_usd: "100", cycle_reset: "2026-12-28T19:24:54Z" }
  for (const [file, net_spent_pct] of Object.entries({ snapshot: 50, yellow: 55, red: 55.00001 }))
    atomic(d + "/" + file, json({ ...snap, elapsed_cycle_pct: 50, net_spent_pct }))
  const route = (role: string, file: string, ...extra: string[]) =>
    parse(ok(call("route", ...ledger, "--role", role, "--snapshot", file, "--run-id=r", ...extra)))
  expect(route("research", "snapshot")).toMatchObject({ pool: "metered", pace: "green", headroom: 40 })
  expect(route("perf", "yellow")).toMatchObject({ pool: "metered", pace: "yellow", headroom: 12 })
  expect(route("coder", "red")).toMatchObject({ pool: "claude", pace: "red", headroom: 2 })
  expect(route("review", "red", "--deny-claude")).toMatchObject({ pool: "local", headroom: 0 })
  expect(route("review", "snapshot", "--cold-reserve-usd=2")).toMatchObject({ pool: "claude" })
  const windows = { "gemini-5h": { usedPercent: 20 }, "gemini-weekly": { usedPercent: 40 } }
  atomic(d + "/cache", json({ usageLimits: { checkedAt: when, windows } }))
  expect(route("evolve", "red", "--antigravity-cache=cache")).toMatchObject({ pool: "gemini", headroom: 4 })
  expect(stat(d + "/ledger")).toBeUndefined()
  const claude = () => call(...admission, "--pool=claude", "--profile=refutation", "--state=c")
  const id = parse<{ lease: Doc }>(ok(claude())).lease.lease_id
  expect(route("review", "red", "--state=c")).toMatchObject({ pool: "claude", headroom: 1 })
  ok(claude())
  expect(claude().stdout).toContain("active cap reached")
  ok(call("close", ...ledger, "--state=c", "--lease-id=" + id, "--error-class=429"))
  expect(route("review", "red", "--state=c")).toMatchObject({ pool: "local" })
  const first = parse<{ lease: { lease_id: string } }>(ok(admit("a", "0.49999998999")))
  expect(first).toMatchObject({
    pace_tier: "green",
    seat_cap: 40,
    lease: { cold_reserve_micro_cents: 49999999 },
  })
  const replay = parse(ok(admit("a", "0.49999998999")))
  expect(replay).toMatchObject({ idempotent_replay: true, lease: first.lease })
  expect(admit("a", "0.01").status).toBe(2)
  ok(admit("b", "0.00000001"))
  expect(admit("c", "0.000000001").status).toBe(3)
  const timeout = ["--status=timeout", "--measured-usd=0.001", "--error-class=429"]
  const close = ["close", ...ledger, "--lease-id", first.lease.lease_id, ...timeout]
  expect(parse(ok(call(...close)))).toMatchObject({ retained_cold_ceiling: true, circuit_open: true })
  expect(parse(ok(call(...close)))).toMatchObject({ already_closed: true })
  const status = (file: string) => parse(ok(call("status", ...ledger, "--state", file)))
  expect(status("ledger")).toMatchObject({ metered_24h_committed_usd: "0.50000000" })
  expect(admit("d", "0.01").stdout).toMatch(/circuit|429/)
  expect(route("research", "snapshot")).toMatchObject({ pool: "local" })
  atomic(d + "/high", json({ max_live_writers: 16 }))
  expect(parse(ok(run("--state=scout --profile=epic-scout")))).toMatchObject({
    pace_tier: "green",
    seat_cap: 40,
    lease: { max_requests: 24, cold_reserve_micro_cents: 5754000 },
  })
  const bare = run("--state=writers --kind=writer --isolation=worktree")
  expect(parse(bare.stdout)).toMatchObject({ ok: false, reason: "metered writers require a profile" })
  const writer = (i: number, file = "snapshot") =>
    run(`--state=writers --policy=high --profile=epic-code --task-id=t${i}`, file)
  expect(parse(ok(writer(0, "yellow")))).toMatchObject({
    pace_tier: "yellow",
    seat_cap: 12,
    lease: { max_requests: 40, cold_reserve_micro_cents: 9402000 },
  })
  expect(parse(writer(99, "red").stdout)).toMatchObject({ ok: false, reason: "pace above yellow limit" })
  for (let i = 1; i < 12; i++) ok(writer(i))
  expect(parse(writer(12).stdout)).toMatchObject({ ok: false, reason: "max_live_writers reached" })
  expect(status("writers")).toMatchObject({ metered_24h_committed_usd: "1.12824000" })
  expect(route("coder", "snapshot", "--state=writers")).toMatchObject({ pool: "local" })
})
test("wave admit binds optional conversation_id from env or flag without altering default leases", (d) => {
  const base = [...admission, "--pool=claude"]
  const run = (s: string, extra: string[], vars?: NodeJS.ProcessEnv) =>
    cli(d, waveSource, [...base, "--state=" + s, ...extra], "", vars)
  const lease = (s: string, extra: string[], vars?: NodeJS.ProcessEnv) =>
    parse<{ lease: Doc }>(ok(run(s, extra, vars))).lease
  expect(run("s1", ["--deny-claude"]).status).toBe(3)
  expect("conversation_id" in lease("s1", ["--idempotency-key=k1"])).toBe(false)
  const conversation = { ANTIGRAVITY_CONVERSATION_ID: "c1" }
  expect(lease("s2", ["--idempotency-key=k2"], conversation).conversation_id).toBe("c1")
  expect(run("s2", ["--idempotency-key=k2", "--conversation-id=c2"]).status).toBe(2)
  expect(lease("s3", ["--conversation-id=c2"], conversation).conversation_id).toBe("c2")
})
it(
  "live metered probes and admissions authenticate before locking and fail closed without leaking",
  { timeout: 10000 },
  async ({ onTestFinished }) => {
    const d = mkdtempSync(tmpdir() + "/metered-"),
      dir = d + "/.config/jstack/",
      auth = dir + "metered-auth.token"
    const token = "local-fixture-only",
      snap = {
        observed_at: when,
        access_permitted: true,
        cycle_start: "2026-12-20T00:00:00Z",
        cycle_reset: "2026-12-28T19:24:54Z",
        cycle_allocation_usd: 120,
        remaining_usd: "100",
        pending_debits_usd: 1,
      }
    let status = 200,
      body = json({ ...snap, extra: token }),
      requests = 0
    const server = createServer((req, res) => {
      requests++
      const valid = req.headers.authorization === "Bearer " + token && !stat(d + "/ledger.lock")
      res.writeHead(valid && req.url === "/" ? status : 400, { location: "/redirect" }).end(body)
    })
    onTestFinished(() => {
      server.close()
      remove(d)
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const metered_snapshot = "http://127.0.0.1:" + (server.address() as AddressInfo).port
    atomic(dir + "rig.json", json({ schema: "jstack.rig/1", endpoints: { metered_snapshot } }))
    atomic(auth, token + "\n")
    const call = async (args: string[], code = 3, extra: NodeJS.ProcessEnv = {}) => {
      const result = await new Promise<{ status: number | string; stdout: string; stderr: string }>((done) =>
        execFile(
          process.execPath,
          [root + "/bin/jstack.mjs", "wave", ...args],
          { cwd: d, env: env(d, extra) },
          (e, stdout, stderr) => done({ status: e?.code ?? 0, stdout, stderr }),
        ),
      )
      expect(result.stdout + result.stderr).not.toContain(token)
      expect(result.status).toBe(code)
      return parse<Doc>(result.stdout)
    }
    const probe = ["snapshot", ...ledger],
      admit = [...admission, "--pool", "metered"]
    const denied = async (reason: string) => {
      for (const cmd of [probe, admit]) expect(await call(cmd)).toMatchObject({ ok: false, reason })
    }
    expect(await call(probe, 0)).toEqual({ ok: true, source: "live", ...snap })
    expect(await call(["route", ...ledger, "--role=review"], 0)).toMatchObject({ pool: "metered" })
    expect(stat(d + "/ledger")).toBeUndefined()
    expect(await call(admit, 0)).toMatchObject({
      ok: true,
      lease: { status: "active", snapshot_observed_at: when },
    })
    for (status of [401, 502, 302])
      await denied(status === 302 ? "metered snapshot fetch failed" : "metered snapshot http " + status)
    status = 200
    body = json({ ...snap, observed_at: "2026-12-27T19:23:53Z" })
    await denied("metered snapshot stale")
    body = json({ ...snap, access_permitted: false })
    await denied("metered access denied")
    body = json(snap) + " ".repeat(65536)
    expect((await call(probe)).reason).toContain("too large")
    body = token
    expect((await call(probe)).ok).toBe(false)
    const count = requests
    expect((await call([...admit, "--metered-snapshot="], 2)).ok).toBe(false)
    chmodSync(auth, 0o644)
    await denied("unsafe metered auth file permissions")
    atomic(dir + "other", token)
    remove(auth)
    symlinkSync(dir + "other", auth)
    await denied("unsafe metered auth file permissions")
    atomic(auth, token + "\nsecond")
    await denied("invalid metered auth file")
    atomic(d + "/local", json(snap))
    expect((await call(probe, 0, { JSTACK_METERED_SNAPSHOT: "local" })).source).toBe("file")
    expect(requests).toBe(count)
    expect(load(d + "/ledger").ledger).toHaveLength(1)
  },
)
test("competing writers share one lease and recover only the dead owner's ticket", (d) => {
  const lock = d + "/ledger.lock",
    ticket = lock + ".d/old"
  atomic(ticket, json({ nonce: "old", host: hostname(), pid: 2147483647, startedAt: Date.now() }))
  atomic(lock, "")
  utimesSync(lock, 0, 0)
  locked(lock, () => {
    expect(stat(ticket)).toBeUndefined()
    expect(load(lock)).toMatchObject({ pid: process.pid, host: hostname() })
    expect(() => locked(lock, () => 0, 0)).toThrow(/locked/)
  })
  expect(stat(lock)).toBeUndefined()
  atomic(lock, json({ pid: process.pid, host: hostname(), nonce: "other", startedAt: 0 }))
  expect(() => locked(lock, () => 0, 0)).toThrow(/locked/)
  expect(load(lock).nonce).toBe("other")
  atomic(lock, json({ pid: 2147483647, host: hostname(), nonce: "other", startedAt: 0 }))
  const argv = [...admission, "--pool", "claude", "--allow-claude", "--idempotency-key", "one"]
  const parallel = 'for i in 1 2 3 4; do "$@" > "$i" & done; wait'
  const command = [process.execPath, root + "/bin/jstack.mjs", "wave", ...argv]
  ok(proc(["sh", "-ec", parallel, "test", ...command], d, { env: env(d) }))
  const ids = [1, 2, 3, 4].map((i) => load<{ lease: Doc }>(d + "/" + i).lease.lease_id)
  expect(new Set(ids).size).toBe(1)
  expect(load(d + "/ledger").claude_starts).toHaveLength(1)
})
test("the trusted gate tests a detached tree once and keeps the caller checkout intact", (d) => {
  repo(d)
  const base_sha = git(d, "rev-parse", "HEAD"),
    file = d + "/app.mts",
    before = read(file)
  atomic(file, "export const live = false\n")
  const patch = git(d, "diff") + "\n"
  atomic(file, before)
  const manifest = {
    schema: "jstack.wave-manifest/1",
    run_id: "r",
    task_id: "t",
    base_sha,
    path_allowlist: ["app.mts"],
    gate_ids: ["ok"],
    gates: { ok: { argv: ["grep", "false", "app.mts"] } },
  }
  atomic(d + "/manifest", json(manifest))
  atomic(d + "/candidate/patch.diff", patch)
  atomic(d + "/candidate/result.json", candidateResult("w", base_sha, "app.mts", patch))
  const gate = () =>
    cli(d, wave, ["gate", "--manifest=manifest", "--candidate=candidate", "--seen-trees=seen"])
  atomic(d + "/manifest", json({ ...manifest, gate_ids: [] }))
  expect(gate().status).not.toBe(0)
  atomic(d + "/manifest", json(manifest))
  ok(gate())
  expect(gate().stdout).toContain("duplicate_tree")
  expect(read(file)).toBe(before)
  atomic(d + "/candidate/patch.diff", "corrupt")
  expect(gate().status).not.toBe(0)
})
test("twin epic rejects intersecting ownership and stale proof even after approval", (d) => {
  const invoke = (...a: string[]) => cli(d, "bin/jstack.mts wave checkpoint", a)
  const flags = ["--wave", "one", "--task", "core"]
  ok(invoke("init", "--goal", "demo"))
  ok(invoke("add-wave", "--wave", "one"))
  ok(invoke("add-task", ...flags, "--title", "one", "--glob", "src/**/*.mts"))
  for (const glob of ["src/a.mts", "src/x/*.mts", "src/../path"])
    expect(
      invoke("add-task", "--wave", "one", "--task", "other", "--title", "two", "--glob", glob).status,
    ).toBe(1)
  const check = () => invoke("check-ready", ...flags)
  expect(check().status).toBe(1)
  const shaA = "a".repeat(40)
  ok(
    invoke(
      "checkpoint",
      ...flags,
      ...`--head-sha=${shaA} --proof-head-sha=${shaA} --review-verdict=APPROVE --wave-gate=pass`.split(" "),
    ),
  )
  ok(check())
  ok(invoke("checkpoint", ...flags, "--wave-gate", "skip"))
  expect(check().status).toBe(1)
  expect(invoke("checkpoint", ...flags, "--head-sha", "abcdef1").status).not.toBe(0)
  ok(invoke("checkpoint", ...flags, "--head-sha", "b".repeat(40), "--review-verdict", "APPROVE"))
  expect(check().status).toBe(1)
  expect(invoke("checkpoint", ...flags, "--status", "merged").status).toBe(1)
})
test("twin climb advances the ledger and budget together and rejects duplicate rungs", (d) => {
  const call = (...a: string[]) => cli(d, "bin/jstack.mts wave climb", [...a, "--dir", "state", "--json"])
  const path = d + "/state/"
  atomic(
    d + "/charter.toml",
    'mutable_globs=["src/**"]\n[evaluator]\ncommand=["node"]\n[objectives]\nx=["max",0.0,0.1]\n[budget]\nmax_rungs=1\n[holdout]\ncommand=["node"]\ncadence_keeps=1\n',
  )
  ok(call("init", "--charter", "charter.toml"))
  const before = readlinkSync(path + ".current")
  const record = ["record", "--outcome", "kept", "--rung-id", "winner", "--metrics", '{"x":1}']
  expect(
    cli(
      d,
      "bin/jstack.mts wave climb",
      [...record, "--dir", "state", "--json"],
      "",
      interruptPublish(d, path + ".current"),
    ).status,
  ).toBe(86)
  expect(load(path + "state.json").rungs).toBe(0)
  expect(read(path + "ledger.jsonl")).toBe("")
  expect(call(...record, "--wave-gate", "fail").status).not.toBe(0)
  expect(readlinkSync(path + ".current")).toBe(before)
  expect(parse(ok(call(...record)))).toMatchObject({ budget_exceeded: true, holdout_due: true })
  expect(readlinkSync(path + ".current")).not.toBe(before)
  expect(call(...record).status).not.toBe(0)
  expect(load(path + "state.json").rungs).toBe(1)
  expect(parse(read(path + "ledger.jsonl"))).toMatchObject({ rung_id: "winner" })
  expect(call("holdout", "--dev-delta", "1", "--holdout-delta", "0").stdout).toContain("goodhart_alert")
  expect(parse(ok(call("status")))).toMatchObject({ rungs: 1, holdout_checks: 1, goodhart_alerts: 1 })
  ok(call("eval-sprt", "--baseline", "0", "--candidate", "1"))
  expect(call("eval-sprt", "--baseline", "1", "--candidate", "0").status).not.toBe(0)
})
test("gate0 counts a full deletion against the replacement's line budget", (d) => {
  repo(d)
  const climb = (...args: string[]) =>
    cli(d, "bin/jstack.mjs wave climb", [...args, "--dir", "state", "--json"])
  atomic(d + "/app.mts", "a\nb\nc\nd\ne\n")
  atomic(
    d + "/charter.toml",
    'mutable_globs=["*.mts"]\n[evaluator]\ncommand=["node"]\n[objectives]\nx=["max",0,1]\n[guardrails]\nmax_net_loc_per_rung=1\n',
  )
  git(d, "add", ".")
  git(d, "commit", "-m", "original")
  ok(climb("init", "--charter", "charter.toml"))
  git(d, "rm", "app.mts")
  atomic(d + "/replacement.mts", "a\nb\nc\n")
  git(d, "add", "replacement.mts")
  expect(parse(ok(climb("gate0")))).toMatchObject({ verdict: "pass", net_loc: -2 })
})
test("the spec lock rejects missing guards, altered counterexamples and incomplete liveness", (d) => {
  repo(d)
  const tool = "bin/jstack.mjs gate spec"
  const config = "spec/Test.cfg",
    safety = [{ config, min_states: 2 }],
    liveness = [{ config: "spec/Live.cfg" }]
  const flips = [{ name: "Gate", invariant: "Owned" }]
  atomic(d + "/spec/spec-lock.json", json({ safety, liveness, flips }))
  atomic(d + "/" + config, "SPECIFICATION Spec\nINVARIANT Owned\n")
  git(d, "add", "spec")
  git(d, "commit", "-m", "manifest")
  const lock = () => cli(d, tool, ["lock", "--base", "HEAD"])
  ok(lock())
  atomic(d + "/" + config, "SPECIFICATION Spec\n(* INVARIANT Owned *)\n")
  expect(lock().status).toBe(1)
  const checked = { status: "checked", distinct_states: 2, queue_empty: true }
  const report = {
    safety: [{ config, ...checked }],
    liveness: [{ ...liveness[0], ...checked }],
    flips: [
      {
        name: "Gate",
        status: "counterexample",
        expected_invariant: "Owned",
        violated_invariant: "Owned",
        trace_len: 1,
        guard_occurrences: 1,
      },
    ],
  }
  const check = (patch: Doc) =>
    cli(d, tool, ["check-report", "-", "--strict-liveness"], json({ ...report, ...patch }))
  ok(check({}))
  const incomplete = { ...report, liveness: [{ ...report.liveness[0], queue_empty: false }] }
  expect(cli(d, tool, ["check-report", "-"], json(incomplete)).status).toBe(1)
  for (const patch of [
    { safety: [] },
    { safety: [{ config, ...checked, distinct_states: 1 }] },
    { flips: [{ ...report.flips[0], violated_invariant: "Other" }] },
    { flips: [{ ...report.flips[0], guard_occurrences: 2 }] },
    { liveness: [{ ...report.liveness[0], queue_empty: false }] },
  ])
    expect(check(patch).status).toBe(1)
})
test("the spec lock normalizes relative, trailing, backslash and root prefixes", (d) => {
  repo(d)
  const tool = "bin/jstack.mjs gate spec"
  const lock = (...a: string[]) => cli(d, tool, ["lock", "--base", "HEAD", ...a])
  const cfg = "models/Test.cfg",
    manifest = "models/spec-lock.json"
  atomic(d + "/" + cfg, "SPECIFICATION Spec\nINVARIANT Owned\n")
  atomic(d + "/" + manifest, json({ safety: [{ config: cfg, min_states: 2 }] }))
  atomic(d + "/Root.cfg", "SPECIFICATION Spec\nINVARIANT Alive\n")
  git(d, "add", "models", "Root.cfg")
  git(d, "commit", "-m", "models")
  ok(lock("--spec-dir", "./models"))
  ok(lock("--spec-dir", "./models/", "--manifest", "./models/spec-lock.json"))
  ok(lock("--spec-dir", ".\\models\\", "--manifest", ".\\models\\spec-lock.json"))
  ok(lock("--spec-dir", "."))
  for (const bad of [
    ["--spec-dir", "../models"],
    ["--spec-dir", "/models"],
    ["--spec-dir", "///"],
    ["--manifest", "../spec-lock.json"],
    ["--manifest", "."],
  ])
    expect(lock(...bad).status).toBe(2)
  atomic(d + "/" + cfg, "SPECIFICATION Spec\n")
  expect(lock("--spec-dir", "./models")).toMatchObject({
    status: 1,
    stderr: expect.stringContaining("models/Test.cfg dropped INVARIANT Owned"),
  })
  expect(lock("--spec-dir", ".\\models\\")).toMatchObject({
    status: 1,
    stderr: expect.stringContaining("models/Test.cfg dropped INVARIANT Owned"),
  })
  atomic(d + "/" + cfg, "SPECIFICATION Spec\nINVARIANT Owned\n")
  atomic(d + "/" + manifest, json({ safety: [{ config: cfg, min_states: 1 }] }))
  expect(lock("--spec-dir", "./models/", "--manifest", "./models/spec-lock.json")).toMatchObject({
    status: 1,
    stderr: expect.stringContaining("models/Test.cfg below min_states"),
  })
  remove(d + "/" + cfg)
  expect(lock("--spec-dir", "./models/", "--manifest", "./models/spec-lock.json")).toMatchObject({
    status: 1,
    stderr: expect.stringContaining("deleted models/Test.cfg"),
  })
  atomic(d + "/" + cfg, "SPECIFICATION Spec\nINVARIANT Owned\n")
  atomic(d + "/" + manifest, json({ safety: [{ config: cfg, min_states: 2 }] }))
  atomic(d + "/Root.cfg", "SPECIFICATION Spec\n")
  expect(lock("--spec-dir", ".")).toMatchObject({
    status: 1,
    stderr: expect.stringContaining("Root.cfg dropped INVARIANT Alive"),
  })
})

test("twin ship reconciles lost acknowledgments and honors revocation before send", (d) => {
  const store = d + "/intent",
    head = "a".repeat(40),
    pr = "example/project#1"
  const view: Observation = {
    pr,
    head,
    tree: head,
    checks: true,
    review: "APPROVE",
    unresolved: 0,
    full_stop: false,
    state: "open",
  }
  const grant = { pr, head, tree: head, merge: true, full_stop: false }
  const authorize = (v: Observation) => readiness(v, grant, true)
  const port = {
    observe: () => view,
    authorize,
    send: () => {
      atomic(d + "/effect", json(load(store)))
      git(d, "invalid-command")
    },
  }
  expect(() => reconcile(store, pr, port, true)).toThrow()
  expect(load(d + "/effect")).toMatchObject({ head, state: "pending" })
  const merged = () => ({ ...view, state: "merged" as const, merged_head: head })
  expect(reconcile(store, pr, { ...port, observe: merged }, true)).toMatchObject({ state: "merged" })
  for (const change of [{ head: "b".repeat(40) }, { full_stop: true }]) {
    const file = store + Object.keys(change)[0]
    const observe = () => (stat(file) ? { ...view, ...change } : view)
    expect(reconcile(file, pr, { ...port, observe }, true)).toMatchObject({ state: "pending" })
  }
  expect(readiness(view, grant, true, true).ready).toBe(false)
  const next = { ...view, head: "b".repeat(40), tree: "c".repeat(40) }
  const sent: string[] = []
  reconcile(
    store + "head",
    pr,
    {
      observe: (key) => ({ ...next, absent_key: key! }),
      authorize: (v) => readiness(v, { ...grant, head: next.head, tree: next.tree }, true),
      send: (intent) => sent.push(intent.head),
    },
    true,
  )
  expect(sent).toEqual([next.head])
  atomic(d + "/grant", json(grant))
  atomic(d + "/view", json(view))
  const status = cli(d, "bin/jstack.mjs", ["ship", "status", "--pr", pr, "--grant=grant", "--snapshot=view"])
  expect(status.status).toBe(1)
  expect(parse(status.stdout)).toEqual({ ready: false, reasons: ["proof"] })
})
test("twin wave recovers a lost ticket and rejects a nonce fenced during a gate", (d) => {
  repo(d)
  const ticket = d + "/ticket"
  const goals = d + "/.jstack/goals.json"
  atomic(goals, json({ core_solo: ["**/auth.ts"] }))
  const writer = [...admission, "--profile=epic-code", "--pool=claude"]
  const claim = (glob: string, state = "writers") =>
    cli(d, wave, [...writer, "--state", state, "--glob", glob])
  ok(claim("docs/readme.md"))
  ok(claim("tests/ui.test.ts"))
  for (const path of ["src/auth.ts", "src/**"]) expect(claim(path).stdout).toContain("requires exclusive")
  atomic(goals, json({ core_solo: ["src/{auth,core}/**", "src/[ab]/**", "lib/[[:upper:]]/**"] }))
  ok(claim("src/[d-z]/**", "groups"))
  ok(claim("src/{docs,ui}/**", "groups"))
  for (const path of ["src/auth/**", "src/a/**", "src/[b-c]/**", "src/{ui,core}/**", "lib/[[:alpha:]]/**"])
    expect(claim(path, "groups").stdout).toContain("requires exclusive")
  atomic(goals, json({ core_solo: ["./src/core/**"] }))
  const admit = [...writer, "--path", ".\\src\\core\\a", "--ticket-out", ticket]
  expect(cli(d, waveSource, admit, "", interruptPublish(d, ticket)).status).toBe(86)
  ok(cli(d, waveSource, admit))
  const lease = load(ticket)
  expect(load(d + "/ledger")).toMatchObject({ claude_starts: [{ lease_id: lease.lease_id }] })
  expect(cli(d, waveSource, [...admit, "--ticket-out", "other", "--path", "other"]).stdout).toContain(
    "core_solo",
  )
  const base_sha = git(d, "rev-parse", "HEAD")
  const make = (file: string, name: string) => {
    atomic(d + "/" + file, "export const live=false\n")
    git(d, "add", file)
    const patch = git(d, "diff", "--cached") + "\n"
    git(d, "restore", "--staged", file)
    atomic(d + "/" + name + "/patch.diff", patch)
    atomic(d + "/" + name + "/result.json", candidateResult(name, base_sha, file, patch))
  }
  make("app.mts", "a")
  make("other.mts", "b")
  const manifest = (argv: string[]) =>
    atomic(
      d + "/manifest",
      json({
        schema: "jstack.wave-manifest/1",
        base_sha,
        task_id: "t",
        run_id: "r",
        path_allowlist: ["*.mts"],
        gate_ids: ["check"],
        gates: { check: { argv } },
      }),
    )
  manifest(["sh", "-c", "! test -f other.mts || grep -q true app.mts"])
  const flags = ["--manifest", "manifest"]
  const select = cli(d, wave, ["select", ...flags, "--candidates", "a", "b", "--disjoint"])
  expect(parse(select.stdout)).toMatchObject({
    action: "interaction_escalation",
    passing_count: 2,
    ok: false,
  })
  manifest(["sh", "-c", 'sed -i \'s/"fenced": false/"fenced": true/\' "$1"', "gate", d + "/ledger"])
  const late = cli(d, waveSource, ["gate", ...flags, ...ledger, "--candidate=a", "--lease-file", ticket])
  expect(late.stdout).toContain("lease not active in state ledger")
})
test("twin proof binds dirty inputs and rejects zero tests and invalid mutants", (d) => {
  repo(d)
  const proof = (...a: string[]) => cli(d, "bin/jstack.mjs", ["gate", "proof", ...a])
  ok(proof("init", "--task", "sample", "--level", "L1", "--visibility", "public"))
  expect(proof("run", "--label", "check", "--", "node", "--test").status).toBe(1)
  expect(proof("verify").status).toBe(1)
  atomic(d + "/empty.test.js", 'import "node:test"')
  expect(proof("run", "--label=check", "--", "node", "--test").status).toBe(1)
  for (const options of ["", "--test-reporter=tap ", "--test-reporter=junit "]) {
    ok(proof("run", "--label=check", "--", "sh", "-c", "node --test " + options + "empty.test.js"))
    expect(proof("verify").stderr).toContain("zero executed tests")
  }
  ok(proof("run", "--label", "check", "--", "echo", "passed"))
  const file = d + "/app.mts",
    before = read(file)
  atomic(file, "changed")
  expect(proof("verify").stderr).toContain("stale tracked tree")
  atomic(file, before)
  const mutate = (to: string, ...cmd: string[]) =>
    proof("mutation", "--file", "app.mts", "--find", "true", "--replace", to, "--", ...cmd)
  expect(mutate("(", "node", "app.mts").stderr).toContain("syntax")
  expect(mutate("false", "sh", "-c", "grep -q true app.mts || exit 2").status).not.toBe(0)
  const dep = d + "/node_modules/dep"
  atomic(dep, "intact")
  const interrupt = 'echo changed >node_modules/dep; grep -q true app.mts || kill -KILL "$PPID"'
  const killed = mutate("false", "sh", "-c", interrupt)
  expect(read(dep)).toBe("intact")
  expect(killed.signal).toBe("SIGKILL")
  expect(read(file)).toBe(before)
})
it("complete runner reports count real executions and reject truncation", () => {
  const reports = (skip: boolean) => [
    `TAP version 13\nok 1 - live${skip ? " # SKIP" : ""}\n1..1`,
    `<testsuite tests="1"><testcase>${skip ? "<skipped/>" : ""}</testcase></testsuite>`,
    json({
      success: true,
      numFailedTests: 0,
      numPassedTests: skip ? 0 : 1,
      numTotalTests: 1,
      numTotalTestSuites: 1,
      testResults: [{ assertionResults: [{ status: skip ? "skipped" : "passed" }] }],
    }),
    ["start", "run", skip ? "skip" : "pass", "pass"]
      .map((Action, i) =>
        JSON.stringify({ Action, Package: "pkg", Test: i === 1 || i === 2 ? "case" : undefined }),
      )
      .join("\n"),
    ["started", "started", skip ? "ignored" : "ok", "ok"]
      .map((event, i) => JSON.stringify({ type: i === 1 || i === 2 ? "test" : "suite", name: "a", event }))
      .join("\n"),
  ]
  for (const report of [...reports(false), read(root + "/tests/fixtures/go-attr.jsonl")]) {
    expect(executed(report)).toBe(1)
    expect(() => executed(report.trim().slice(0, -2))).toThrow()
  }
  for (const report of [
    ...reports(true),
    "",
    "1..0",
    "# tests 0",
    "TAP version 13\n# Subtest: suite\n    ok 1 # SKIP\n    1..1\nok 1 - suite\n1..1",
    '<testsuite tests="1" skipped="1"><testcase/></testsuite>',
    '<testsuites><testsuite tests="2"><testcase/></testsuite></testsuites>',
    "ok 1 # SKIP\n1..1",
    "<testsuite><testcase><skipped/></testcase></testsuite>",
  ])
    expect(() => executed(report)).toThrow()
})
it("twin climb never grants a loss by using the gain threshold or silently rejects at the cap", () => {
  const test = (cand: string) =>
    evaluate(
      args(
        "mode baseline candidate min-delta net-loc max-pairs",
        "",
        `--mode=stochastic --baseline=[1,1,1,1,1] --candidate=${cand} --min-delta=1 --net-loc=-1 --max-pairs=5`.split(
          " ",
        ),
      ),
    )
  expect(test("[0,0,1,1,1]")).toMatchObject({ ok: false })
  expect(test("[1,1,1,1,1]")).toMatchObject({ outcome: "keep_simplicity" })
  expect(test("[1,2,1,2,1]")).toMatchObject({ decision: "inconclusive" })
})
test("tracked debt permits one escape until its review date", (d) => {
  repo(d)
  const file = d + "/debt.md",
    line = "export const value = 1 as " + "any\n"
  atomic(d + "/app.mts", line)
  atomic(file, "| app.mts | as " + "any | team | legacy API | 2030-01-01 |\n")
  git(d, "add", "debt.md")
  expect(debt(d, "debt.md", "2029-01-01").escapes).toBe(1)
  expect(() => debt(d, "debt.md", "2030-01-01")).toThrow()
  atomic(d + "/app.mts", line.repeat(2))
  expect(() => debt(d, "debt.md", "2029-01-01")).toThrow()
  const staged = () => cli(d, "bin/jstack-guard.mjs", ["check-git-hook", "pre-commit"])
  ok(staged())
  git(d, "add", "app.mts")
  atomic(d + "/app.mts", line)
  expect(staged().stderr).toContain("untracked escape")
})
test("blind grading excludes incomplete pairs and a guard receipt carries the denial", (d) => {
  const run = (...args: string[]) => cli(d, "bin/jstack.mjs", ["eval", ...args, "--key", "key"])
  atomic(d + "/cases", json(["one", "two"]))
  ok(run("ab-prepare", "--cases", "cases", "--out", "arms"))
  expect(read(d + "/arms")).not.toMatch(/control|variant/)
  const rows = load<{ id: string; pair: string; arm: string }[]>(d + "/key")
  const scored = rows
    .filter((r) => r.pair === "one")
    .map((r) => ({ id: r.id, outcome: r.arm === "variant" ? "pass" : "fail" }))
  atomic(d + "/scores", json(scored))
  for (const action of ["ab-grade", "ablate"])
    expect(parse(ok(run(action, "--results", "scores")))).toMatchObject({
      denominator: 4,
      pairs: 1,
      excluded_pairs: 1,
      missing: 2,
      wins: 1,
    })
  const receipt = cli(d, "bin/jstack.mjs", ["--json", "guard", "pre-tool"], "{")
  expect(parse(receipt.stdout)).toMatchObject({ ok: false, exit_code: 1 })
})
test("paired command trials honor warmup and secondary limits", (d) => {
  const cmd = (value: number) => JSON.stringify(["echo", JSON.stringify({ value, p95_ms: value })])
  const run = cli(d, "bin/jstack.mjs", [
    ..."gate bench --json --rounds=2 --warmup=1 --max-p95-ms=1 --min-worthwhile-gain=0.5".split(" "),
    "--baseline-command=" + cmd(1),
    "--candidate-command=" + cmd(2),
  ])
  expect(parse(run.stdout)).toMatchObject({
    decision: "reject",
    regressions: ["p95_ms"],
    warmup: 1,
    candidate: [2, 2, 2, 2],
  })
})
