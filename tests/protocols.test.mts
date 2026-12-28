import { expect } from "@effect/vitest"
import { readlinkSync, utimesSync } from "node:fs"
import { hostname } from "node:os"
import { cli, env, git, ok, repo, root, test, interruptPublish } from "./helpers.mts"
import { atomic, json, load, parse, proc, read, remove, sha, stat, type Doc } from "../src/cli.mts"
import { locked } from "../src/lock.mts"
const wave = "skills/swarm/scripts/wave"
const when = "2026-12-27T19:24:54Z"
const admission = [
  "admit",
  "--state",
  "ledger",
  "--now",
  when,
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
]
test("twin wave rounds cold reserves up once and rejects the very first excess micro-cent", (d) => {
  const call = (...args: string[]) => cli(d, wave + ".mts", args)
  const admit = (key: string, amount: string) =>
    call(
      ...admission,
      "--pool",
      "metered",
      "--metered-snapshot",
      "snapshot",
      "--cold-reserve-usd",
      amount,
      "--idempotency-key",
      key,
    )
  const snap = {
    observed_at: when,
    remaining_usd: "100",
    cycle_reset: "2026-12-28T19:24:54Z",
    elapsed_cycle_pct: 50,
    net_spent_pct: 50,
  }
  atomic(d + "/snapshot", json(snap))
  const first = parse<{ lease: { lease_id: string } }>(ok(admit("a", "0.49999998999")))
  expect(first).toMatchObject({ pace_tier: "green", lease: { cold_reserve_micro_cents: 49999999 } })
  expect(parse(ok(admit("a", "0.49999998999")))).toMatchObject({
    idempotent_replay: true,
    lease: first.lease,
  })
  expect(admit("a", "0.01").status).toBe(2)
  ok(admit("b", "0.00000001"))
  expect(admit("c", "0.000000001").status).toBe(3)
  const close = [
    "close",
    "--state",
    "ledger",
    "--now",
    when,
    "--lease-id",
    first.lease.lease_id,
    "--status",
    "timeout",
    "--measured-usd",
    "0.001",
    "--error-class",
    "429",
  ]
  expect(parse(ok(call(...close)))).toMatchObject({ retained_cold_ceiling: true, circuit_open: true })
  expect(parse(ok(call(...close)))).toMatchObject({ already_closed: true })
  expect(parse(ok(call("status", "--state", "ledger", "--now", when)))).toMatchObject({
    metered_24h_committed_usd: "0.50000000",
  })
  expect(admit("d", "0.01").stdout).toMatch(/circuit|429/)
})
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
  ok(
    proc(
      [
        "sh",
        "-ec",
        'for i in 1 2 3 4; do "$@" > "$i" & done; wait',
        "test",
        process.execPath,
        root + "/" + wave + ".mjs",
        ...argv,
      ],
      d,
      { env: env(d) },
    ),
  )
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
  atomic(
    d + "/candidate/result.json",
    json({
      id: "w",
      task_id: "t",
      base_sha,
      status: "solved",
      hypothesis: "fix",
      cause: "flag",
      evidence: [],
      changed_paths: ["app.mts"],
      invariants: ["inv"],
      tradeoffs: ["tr"],
      fails_if: ["fi"],
      unknowns: ["u"],
      checks: [],
      artifact_digest: sha("patch\0" + patch),
    }),
  )
  const gate = () =>
    cli(d, wave + ".mjs", [
      "gate",
      "--manifest",
      "manifest",
      "--candidate",
      "candidate",
      "--seen-trees",
      "seen",
    ])
  ok(gate())
  expect(gate().stdout).toContain("duplicate_tree")
  expect(read(file)).toBe(before)
  atomic(d + "/candidate/patch.diff", "corrupt")
  expect(gate().status).not.toBe(0)
})
test("twin epic rejects intersecting ownership and stale proof even after approval", (d) => {
  const invoke = (...a: string[]) => cli(d, "skills/epic/scripts/epic-state.mts", a)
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
  ok(
    invoke(
      "checkpoint",
      ...flags,
      "--head-sha",
      "abcdef1",
      "--proof-head-sha",
      "abcdef1",
      "--review-verdict",
      "APPROVE",
    ),
  )
  ok(check())
  ok(invoke("checkpoint", ...flags, "--head-sha", "abcdef2", "--review-verdict", "APPROVE"))
  expect(check().status).toBe(1)
  expect(invoke("checkpoint", ...flags, "--status", "merged").status).toBe(1)
})
test("twin climb advances the ledger and budget together and rejects duplicate rungs", (d) => {
  const call = (...a: string[]) =>
    cli(d, "skills/hill-climb/scripts/climb.mts", [...a, "--dir", "state", "--json"])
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
      "skills/hill-climb/scripts/climb.mts",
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
    cli(d, "skills/hill-climb/scripts/climb.mjs", [...args, "--dir", "state", "--json"])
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
  const tool = "skills/model-protocol/scripts/spec-lock.mjs"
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
  expect(ok(cli(d, tool, ["check-report", "-"], json(incomplete)))).toContain(
    "::warning::not-checked: spec/Live.cfg",
  )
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
  const tool = "skills/model-protocol/scripts/spec-lock.mjs"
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
