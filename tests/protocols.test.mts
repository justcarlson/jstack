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
import { cli, env, fc, fixture, git, snap, ok, repo, root, test, interruptAtRename } from "./helpers.mts"
import { args, atomic, json, load, parse, proc, read, remove, sha, stat, type Doc } from "../src/cli.mts"
import { locked } from "../src/lock.mts"
import { dec } from "../src/money.mts"
import { reserve } from "../src/quota.mts"
import { defaults, profiles } from "../src/wave-policy.mts"
import specFixture from "./fixtures/spec.json" with { type: "json" }
import waveFixture from "./fixtures/wave.json" with { type: "json" }
const [wave, waveSource] = ["bin/jstack.mjs wave", "bin/jstack.mts wave"]
const ledger = ["--state=ledger", "--now=" + waveFixture.snapshot.observed_at]
const task = "--coordinator-id=a --task-id=t --run-id=r --wave-id=w --provider=p --model=m".split(" ")
const [admission, sol] = [["admit", ...ledger, ...task], fixture<Doc>("solution")]
const candidateResult = (id: string, base_sha: string, file: string, patch: string) =>
  json({ ...sol, id, base_sha, changed_paths: [file], artifact_digest: sha("patch\0" + patch) })
it("metered anomaly profiles fund full concurrency under cache-aware reserves", () => {
  const [{ metered: m }, runCap] = [defaults, dec(defaults.metered.run_cap_usd).ceil()]
  expect(runCap).toBeLessThanOrEqual(dec(m.daily_cap_usd).ceil())
  for (const [name, p] of Object.entries(profiles)) {
    expect(p.allowed_pools, name).toContain("metered")
    const seats = BigInt(p.kind === "writer" ? defaults.max_live_writers : m.green_seats)
    expect(seats * reserve(args("", "", []), m, p.max_requests), name).toBeLessThanOrEqual(runCap)
  }
})
test("twin wave routes by skill and enforces live quota, pace and writer limits", (d) => {
  atomic(d + "/policy", json(waveFixture.policy))
  const call = (...a: string[]) => cli(d, wave, a)
  const run = (extra: string, file = "snapshot") =>
    call(...admission, "--pool=metered", "--metered-snapshot=" + file, ...extra.split(" "))
  const admit = (k: string, amt: string) =>
    run(`--policy=policy --cold-reserve-usd=${amt} --idempotency-key=${k}`)
  for (const [file, net_spent_pct] of Object.entries({ snapshot: 50, yellow: 55, red: 55.00001 }))
    atomic(d + "/" + file, json({ ...waveFixture.snapshot, net_spent_pct }))
  atomic(d + "/cache", json(waveFixture.cache))
  atomic(d + "/rig", read(root + "/rig.example.json"))
  atomic(d + "/families", json(waveFixture.families))
  atomic(d + "/c", json(waveFixture.legacy))
  const plan = ["route", ...ledger, "--role=coder", "--snapshot=red", "--run-id=r"]
  const route = (...flags: string[]) => parse(ok(call(...plan, "--rig=rig", ...flags)))
  for (const { flags, expected } of waveFixture.routes)
    expect(route(...flags), flags.join(" ")).toMatchObject(expected)
  for (const flags of waveFixture.invalidRoutes) expect(call(...plan, ...flags).status).toBe(2)
  expect(stat(d + "/ledger")).toBeUndefined()
  const code = () => route("--skill=long_horizon_code", "--state=c", "--policy=policy")
  ok(call(...admission, "--state=c", "--pool=xai"))
  expect(code()).toMatchObject({ alias: "@astra" })
  ok(call(...admission, "--state=c", "--pool=openai", "--run-id=other"))
  expect(code()).toMatchObject({ pool: "local" })
  const legacy = ["--state=c", "--allow-claude"]
  const claude = () => call(...admission, "--pool=claude", "--profile=refutation", ...legacy)
  const remaining = () => route(...legacy, "--role=review", "--exclude-family=xai", "--exclude-family=openai")
  const id = parse<{ lease: Doc }>(ok(claude())).lease.lease_id
  expect(remaining()).toMatchObject({ pool: "claude", headroom: 1 })
  ok(claude())
  expect(claude().stdout).toContain("active cap reached")
  ok(call("close", ...ledger, "--state=c", "--lease-id=" + id, "--error-class=429"))
  expect(remaining()).toMatchObject({ pool: "local" })
  const first = parse<{ lease: { lease_id: string } }>(ok(admit("a", "0.49999998999")))
  expect(first).toMatchObject(waveFixture.first)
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
  expect(status("c")).toMatchObject(waveFixture.migrated)
  expect(status("ledger")).toMatchObject({ metered_24h_committed_usd: "0.50000000" })
  expect(admit("d", "0.01").stdout).toMatch(/circuit|429/)
  const tripped = route("--role=research", "--snapshot=snapshot", "--exclude-family=xai")
  expect(tripped).toMatchObject({ pool: "local" })
  atomic(d + "/high", json({ max_live_writers: 16 }))
  expect(parse(ok(run("--state=scout --profile=epic-scout")))).toMatchObject(waveFixture.scout)
  const bare = run("--state=writers --kind=writer --isolation=worktree")
  expect(parse(bare.stdout)).toMatchObject({ ok: false, reason: "metered writers require a profile" })
  const writer = (i: number, file = "snapshot") =>
    run(`--state=writers --policy=high --profile=epic-code --task-id=t${i}`, file)
  expect(parse(ok(writer(0, "yellow")))).toMatchObject(waveFixture.writer)
  expect(parse(writer(99, "red").stdout)).toMatchObject({ ok: false, reason: "pace above yellow limit" })
  for (let i = 1; i < 12; i++) ok(writer(i))
  expect(parse(writer(12).stdout)).toMatchObject({ ok: false, reason: "max_live_writers reached" })
  expect(status("writers")).toMatchObject({ metered_24h_committed_usd: "1.12824000" })
  expect(route("--snapshot=snapshot", "--state=writers")).toMatchObject({ pool: "local" })
})
test("wave admit binds optional conversation_id from env or flag without altering default leases", (d) => {
  const base = [...admission, "--pool=claude", "--allow-claude"]
  expect(cli(d, wave, [...admission, "--pool=claude"]).status).toBe(3)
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
const runWave = (cwd: string, a: string[], x: NodeJS.ProcessEnv = {}) =>
  new Promise<{ status: number | string; stdout: string; stderr: string }>((d) => {
    const argv = [root + "/bin/jstack.mjs", "wave", ...a]
    execFile(process.execPath, argv, { cwd, env: env(cwd, x) }, (e, stdout, stderr) =>
      d({ status: e?.code ?? 0, stdout, stderr }),
    )
  })
const serve = async (done: (f: () => void) => void, fn: Parameters<typeof createServer>[1]) => {
  const s = createServer(fn).listen(0, "127.0.0.1")
  done(() => s.close())
  await once(s, "listening")
  return "http://127.0.0.1:" + (s.address() as AddressInfo).port
}
it(
  "live metered probes and admissions authenticate before locking and fail closed without leaking",
  { timeout: 10000 },
  async ({ onTestFinished }) => {
    const [d, token, snap] = [mkdtempSync(tmpdir() + "/metered-"), "local-fixture-only", waveFixture.live]
    const [dir, auth] = [d + "/.config/jstack/", d + "/.config/jstack/metered-auth.token"]
    let [status, body, requests] = [200, json({ ...snap, extra: token }), 0]
    const metered_snapshot = await serve(onTestFinished, (req, res) => {
      requests++
      const valid = req.headers.authorization === "Bearer " + token && !stat(d + "/ledger.lock")
      res.writeHead(valid && req.url === "/" ? status : 400, { location: "/redirect" }).end(body)
    })
    onTestFinished(() => remove(d))
    atomic(dir + "rig.json", json({ schema: "jstack.rig/1", endpoints: { metered_snapshot } }))
    atomic(auth, token + "\n")
    const call = async (args: string[], code = 3, x: NodeJS.ProcessEnv = {}) => {
      const r = await runWave(d, args, x)
      return (
        expect(r.stdout + r.stderr).not.toContain(token), expect(r.status).toBe(code), parse<Doc>(r.stdout)
      )
    }
    const probe = ["snapshot", ...ledger],
      admit = [...admission, "--pool", "metered"]
    const denied = async (reason: string) => {
      for (const cmd of [probe, admit]) expect(await call(cmd)).toMatchObject({ ok: false, reason })
    }
    expect(await call(probe, 0)).toEqual({ ok: true, source: "live", ...snap })
    expect(await call(["route", ...ledger, "--role=review"], 0)).toMatchObject({ pool: "metered" })
    expect(stat(d + "/ledger")).toBeUndefined()
    const okLease = { ok: true, lease: { status: "active", snapshot_observed_at: snap.observed_at } }
    expect(await call(admit, 0)).toMatchObject(okLease)
    for (status of [401, 502, 302])
      await denied(status === 302 ? "metered snapshot fetch failed" : "metered snapshot http " + status)
    ;[status, body] = [200, json({ ...snap, observed_at: "2026-12-27T19:23:53Z" })]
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
  const [lock, ticket] = [d + "/ledger.lock", d + "/ledger.lock.d/old"]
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
  const argv = [...admission, "--pool", "openai", "--idempotency-key", "one"]
  const parallel = 'for i in 1 2 3 4; do "$@" > "$i" & done; wait'
  const command = [process.execPath, root + "/bin/jstack.mjs", "wave", ...argv]
  ok(proc(["sh", "-ec", parallel, "test", ...command], d, { env: env(d) }))
  const ids = [1, 2, 3, 4].map((i) => load<{ lease: Doc }>(d + "/" + i).lease.lease_id)
  expect(new Set(ids).size).toBe(1)
  expect(load(d + "/ledger").openai_starts).toHaveLength(1)
})
test("the trusted gate tests a detached tree once and keeps the caller checkout intact", (d) => {
  repo(d)
  const [base_sha, file] = [git(d, "rev-parse", "HEAD"), d + "/app.mts"]
  const before = read(file)
  atomic(file, "export const live = false\n")
  const patch = git(d, "diff") + "\n"
  atomic(file, before)
  const manifest = { ...waveFixture.manifest, base_sha }
  atomic(d + "/candidate/patch.diff", patch)
  atomic(d + "/candidate/result.json", candidateResult("w", base_sha, "app.mts", patch))
  const gate = () =>
    cli(d, wave, ["gate", "--manifest=manifest", "--candidate=candidate", "--seen-trees=seen"])
  atomic(d + "/manifest", json({ ...manifest, gate_ids: [] }))
  expect(gate().status).not.toBe(0)
  atomic(d + "/manifest", json(manifest))
  ok(gate())
  expect([gate().stdout.includes("duplicate_tree"), read(file)]).toEqual([true, before])
  atomic(d + "/candidate/patch.diff", "corrupt")
  expect(gate().status).not.toBe(0)
})
test("twin epic rejects intersecting ownership and stale proof even after approval", (d) => {
  const invoke = (...a: string[]) => cli(d, "bin/jstack.mts wave checkpoint", a)
  const flags = ["--wave", "one", "--task", "core"]
  ok(invoke("init", "--goal", "demo"))
  ok(invoke("add-wave", "--wave", "one"))
  ok(invoke("add-task", ...flags, "--title", "one", "--glob", "src/**/*.mts"))
  const add = (g: string) =>
    invoke("add-task", "--wave", "one", "--task", "other", "--title", "two", "--glob", g)
  for (const glob of ["src/a.mts", "src/x/*.mts", "src/../path"]) expect(add(glob).status).toBe(1)
  const check = () => invoke("check-ready", ...flags)
  expect(check().status).toBe(1)
  const shaA = "a".repeat(40)
  const done = `--head-sha=${shaA} --proof-head-sha=${shaA} --review-verdict=APPROVE --wave-gate=pass`
  ok(invoke("checkpoint", ...flags, ...done.split(" ")))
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
  const cut = interruptAtRename(d, path + ".current")
  expect(cli(d, "bin/jstack.mts wave climb", [...record, "--dir", "state", "--json"], "", cut).status).toBe(
    86,
  )
  expect([load(path + "state.json").rungs, read(path + "ledger.jsonl")]).toEqual([0, ""])
  expect(call(...record, "--wave-gate", "fail").status).not.toBe(0)
  expect(readlinkSync(path + ".current")).toBe(before)
  expect(parse(ok(call(...record)))).toMatchObject({ budget_exceeded: true, holdout_due: true })
  expect(readlinkSync(path + ".current")).not.toBe(before)
  expect([call(...record).status !== 0, load(path + "state.json").rungs]).toEqual([true, 1])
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
  const [tool, config, { manifest, report }] = ["bin/jstack.mjs gate spec", "spec/Test.cfg", specFixture]
  atomic(d + "/spec/spec-lock.json", json(manifest))
  atomic(d + "/" + config, "SPECIFICATION Spec\nINVARIANT Owned\n")
  git(d, "add", "spec")
  git(d, "commit", "-m", "manifest")
  const lock = () => cli(d, tool, ["lock", "--base", "HEAD"])
  ok(lock())
  atomic(d + "/" + config, "SPECIFICATION Spec\n(* INVARIANT Owned *)\n")
  expect(lock().status).toBe(1)
  const check = (patch: Doc) =>
    cli(d, tool, ["check-report", "-", "--strict-liveness"], json({ ...report, ...patch }))
  ok(check({}))
  const incomplete = { ...report, liveness: [{ ...report.liveness[0], queue_empty: false }] }
  expect(cli(d, tool, ["check-report", "-"], json(incomplete)).status).toBe(1)
  const [s0, f0, l0] = [report.safety[0], report.flips[0], report.liveness[0]]
  const bad = [
    { safety: [] },
    { safety: [{ ...s0, distinct_states: 1 }] },
    { flips: [{ ...f0, violated_invariant: "Other" }] },
    { flips: [{ ...f0, guard_occurrences: 2 }] },
    { liveness: [{ ...l0, queue_empty: false }] },
  ]
  for (const patch of bad) expect(check(patch).status).toBe(1)
})
test("the spec lock normalizes relative, trailing, backslash and root prefixes", (d) => {
  repo(d)
  const tool = "bin/jstack.mjs gate spec"
  const lock = (...a: string[]) => cli(d, tool, ["lock", "--base", "HEAD", ...a])
  const [cfg, manifest] = ["models/Test.cfg", "models/spec-lock.json"]
  atomic(d + "/" + cfg, "SPECIFICATION Spec\nINVARIANT Owned\n")
  atomic(d + "/" + manifest, json({ safety: [{ config: cfg, min_states: 2 }] }))
  atomic(d + "/Root.cfg", "SPECIFICATION Spec\nINVARIANT Alive\n")
  git(d, "add", "models", "Root.cfg")
  git(d, "commit", "-m", "models")
  const models = ["--spec-dir", "./models/", "--manifest", "./models/spec-lock.json"]
  const backslashes = models.map((x) => x.replaceAll("/", "\\"))
  const rejected = (message: string, ...flags: string[]) =>
    expect(lock(...flags)).toMatchObject({ status: 1, stderr: expect.stringContaining(message) })
  ok(lock("--spec-dir", "./models"))
  ok(lock(...models))
  ok(lock(...backslashes))
  ok(lock("--spec-dir", "."))
  for (const bad of specFixture.invalidArgs) expect(lock(...bad).status).toBe(2)
  atomic(d + "/" + cfg, "SPECIFICATION Spec\n")
  for (const dir of ["./models", ".\\models\\"])
    rejected("models/Test.cfg dropped INVARIANT Owned", "--spec-dir", dir)
  atomic(d + "/" + cfg, "SPECIFICATION Spec\nINVARIANT Owned\n")
  atomic(d + "/" + manifest, json({ safety: [{ config: cfg, min_states: 1 }] }))
  rejected("models/Test.cfg below min_states", ...models)
  remove(d + "/" + cfg)
  rejected("deleted models/Test.cfg", ...models)
  atomic(d + "/" + cfg, "SPECIFICATION Spec\nINVARIANT Owned\n")
  atomic(d + "/" + manifest, json({ safety: [{ config: cfg, min_states: 2 }] }))
  atomic(d + "/Root.cfg", "SPECIFICATION Spec\n")
  rejected("Root.cfg dropped INVARIANT Alive", "--spec-dir", ".")
})

test("twin ship reconciles lost acknowledgments and rechecks delegated authority before send", (d) => {
  repo(d)
  const [store, pr] = [d + "/intent", "example/project#1"]
  const [head, tree] = [git(d, "rev-parse", "HEAD"), git(d, "rev-parse", "HEAD^{tree}")]
  const t = { pr, head, tree, full_stop: false },
    grant = { ...t, merge: true }
  const view: Observation = { ...t, checks: true, review: "APPROVE", unresolved: 0, state: "open" }
  const port = {
    observe: () => view,
    authorize: (v: Observation) => readiness(v, grant, true),
    send: () => (atomic(d + "/effect", json(load(store))), git(d, "invalid-command")),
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
  expect(readiness(view, { ...grant, merge: false }, true).ready).toBe(false)
  const [next, sent] = [{ ...view, head: "b".repeat(40), tree: "c".repeat(40) }, [] as string[]]
  const retry = {
    observe: (key?: string) => ({ ...next, absent_key: key! }),
    authorize: (v: Observation) => readiness(v, { ...grant, head: next.head, tree: next.tree }, true),
    send: (intent: { head: string }) => sent.push(intent.head),
  }
  reconcile(store + "head", pr, retry, true)
  expect(sent).toEqual([next.head])
  atomic(d + "/grant", json(grant))
  atomic(d + "/view", json(view))
  const child = { T3CODE_THREAD_ID: "thread:delegated-task:ship" }
  const ship = (action: string, ...flags: string[]) =>
    cli(d, "bin/jstack.mjs ship", [action, "--pr", pr, "--grant=grant", ...flags], "", child)
  const status = ship("status", "--snapshot=view")
  expect(status.status).toBe(1)
  expect(parse(status.stdout)).toEqual({ ready: false, reasons: ["proof"] })
  const proof = (...args: string[]) => ok(cli(d, "bin/jstack.mjs gate proof", args))
  proof("init", "--task=ship", "--level=L1")
  proof("run", "--require-tests", "--", "node", "-e", 'require("node:test")("load",()=>import("./app.mts"))')
  proof("verify")
  atomic(d + "/merged", json(merged()))
  atomic(d + "/driver", '#!/bin/sh\nif [ "$1" = merge ]; then mv merged view; else cat view; fi\n', 0o755)
  const driver = "--driver=./driver"
  expect(parse(ok(ship("status", driver)))).toEqual({ ready: true, reasons: [] })
  expect(ship("merge", driver, "--snapshot=view").status).not.toBe(0)
  expect(parse(ok(ship("merge", driver)))).toMatchObject({ pr, head, tree, state: "merged" })
})
test("twin wave recovers a lost ticket and rejects a nonce fenced during a gate", (d) => {
  repo(d)
  const [ticket, goals] = [d + "/ticket", d + "/.jstack/goals.json"]
  atomic(goals, json({ core_solo: ["**/auth.ts"] }))
  const writer = [...admission, "--profile=epic-code", "--pool=xai"]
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
  expect(cli(d, waveSource, admit, "", interruptAtRename(d, ticket)).status).toBe(86)
  ok(cli(d, waveSource, admit))
  const lease = load(ticket)
  expect(load(d + "/ledger")).toMatchObject({ xai_starts: [{ lease_id: lease.lease_id }] })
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
  const manifest = (argv: string[]) => {
    const gates = { check: { argv } }
    atomic(d + "/manifest", json({ ...waveFixture.manifest, base_sha, path_allowlist: ["*.mts"], gates }))
  }
  manifest(["sh", "-c", "! test -f other.mts || grep -q true app.mts"])
  const flags = ["--manifest", "manifest"]
  const select = cli(d, wave, ["select", ...flags, "--candidates", "a", "b", "--disjoint"])
  expect(parse(select.stdout)).toMatchObject(waveFixture.interaction)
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
  const [file, before] = [d + "/app.mts", read(d + "/app.mts")]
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
  expect([read(dep), killed.signal, read(file)]).toEqual(["intact", "SIGKILL", before])
})
it("complete runner reports count real executions and reject truncation", () => {
  const { pass, reject } = fixture<{ pass: unknown[]; reject: unknown[] }>("reports")
  const wire = (v: unknown) =>
    typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => JSON.stringify(x)).join("\n") : json(v)
  for (const report of [...pass.map(wire), read(root + "/tests/fixtures/go-attr.jsonl")]) {
    expect(executed(report)).toBe(1)
    expect(() => executed(report.trim().slice(0, -2))).toThrow()
  }
  for (const report of reject.map(wire)) expect(() => executed(report)).toThrow()
})
it("twin climb never grants a loss by using the gain threshold or silently rejects at the cap", () => {
  const flags = "--mode=stochastic --baseline=[1,1,1,1,1] --min-delta=1 --net-loc=-1 --max-pairs=5".split(" ")
  const test = (c: string) =>
    evaluate(args("mode baseline candidate min-delta net-loc max-pairs", "", [...flags, "--candidate=" + c]))
  expect(test("[0,0,1,1,1]")).toMatchObject({ ok: false })
  expect(test("[1,1,1,1,1]")).toMatchObject({ outcome: "keep_simplicity" })
  expect(test("[1,2,1,2,1]")).toMatchObject({ decision: "inconclusive" })
})
test("tracked debt permits one escape until its review date", (d) => {
  repo(d)
  const [file, line] = [d + "/debt.md", "export const value = 1 as " + "any\n"]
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
  const want = { denominator: 4, pairs: 1, excluded_pairs: 1, missing: 2, wins: 1 }
  for (const action of ["ab-grade", "ablate"])
    expect(parse(ok(run(action, "--results", "scores")))).toMatchObject(want)
  const receipt = cli(d, "bin/jstack.mjs", ["--json", "guard", "pre-tool"], "{")
  expect(parse(receipt.stdout)).toMatchObject({ ok: false, exit_code: 1 })
})
test("paired command trials honor warmup and secondary limits", (d) => {
  const cmd = (v: number) => JSON.stringify(["echo", JSON.stringify({ value: v, p95_ms: v })])
  const base = "gate bench --json --rounds=2 --warmup=1 --max-p95-ms=1 --min-worthwhile-gain=0.5"
  const run = cli(d, "bin/jstack.mjs", [
    ...base.split(" "),
    "--baseline-command=" + cmd(1),
    "--candidate-command=" + cmd(2),
  ])
  expect(parse(run.stdout)).toMatchObject({ decision: "reject", regressions: ["p95_ms"], warmup: 1 })
  expect(parse<Doc>(run.stdout).candidate).toEqual([2, 2, 2, 2])
})
test("wave backend dispatch keeps local leases working alongside FACTORY_CORE env vars", (d) => {
  const run = (s: string, v: NodeJS.ProcessEnv = fc) =>
    cli(d, wave, s.split(" "), "", { XDG_STATE_HOME: d, ...v })
  const p = (s: string) => parse(ok(run(s)))
  const [now, m] = [new Date().toISOString(), "venice-gateway/swarm-deepseek-v4-1-flash-1214"]
  atomic(d + "/snap", json(snap(now)))
  expect(p("route --role=research --snapshot=snap --now=" + now)).toMatchObject({ pool: "metered" })
  const a = `admit --pool=metered --provider=opencode --model=${m} --options={"variant":"low"} --profile=epic-scout`
  const full = `${a} ${task.slice(0, 4).join(" ")} --metered-snapshot=snap --now=${now}`
  const id = parse<{ lease: { lease_id: string } }>(ok(run(full))).lease.lease_id
  expect(id).toMatch(/^lease-[0-9a-f]{16}$/)
  const active = { ok: true, counts: { active: 1 } }
  const closed = { lease: { status: "closed", fenced: true } }
  expect(p("status --backend local")).toMatchObject(active)
  expect(p("status --state " + d + "/jstack/wave/state.json")).toMatchObject(active)
  expect(p("close --lease-id " + id)).toMatchObject(closed)
  expect(p("close --lease-id=" + id)).toMatchObject({ ok: true, already_closed: true })
  expect(run("status --backend factory-core", {}).status).toBe(2)
  const bads =
    "status --state ledger --task-id work|close --lease-id work --state ledger --reason cannot_reproduce|status --backend|status --backend=|status --backend bogus|status --backend local --backend=factory-core|status --backend local --task-id work|route --backend local --role=research"
  for (const bad of bads.split("|")) expect(run(bad).status, bad).toBe(2)
})
it("factory wave close accepts remediated and rejects invalid reasons", async ({ onTestFinished }) => {
  const [seen, item] = [[] as unknown[], { id: "work", state: "Stopped", stopReason: "remediated" }]
  const url = await serve(onTestFinished, async (req, res) => {
    let b = ""
    for await (const c of req) b += c
    seen.push([req.method, req.url, parse(b)])
    res.writeHead(200, { "content-type": "application/json" }).end(json(item))
  })
  const [v, f] = [{ ...fc, FACTORY_CORE_URL: url }, ["close", "--lease-id=work", "--coordinator-id=a"]]
  const call = (reason: string) => runWave(root, [...f, "--reason", reason], v)
  expect(parse((await call("remediated")).stdout)).toMatchObject({ ok: true, item })
  const r = { actor: { actorType: "agent", actorId: "a" }, reason: "remediated" }
  expect(seen).toEqual([["POST", "/api/work-items/work/stop", r]])
  const bad = await call("invalid")
  expect([bad.status, /remediated/.test(bad.stdout + bad.stderr), seen.length]).toEqual([2, true, 1])
})
