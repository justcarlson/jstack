import { expect } from "@effect/vitest"
import { chmodSync, symlinkSync } from "node:fs"
import { cli, fixture, git, ok, repo, test, root, env } from "./helpers.mts"
import { atomic, json, load, parse, read, remove, stat, proc } from "../src/cli.mts"
import example from "../rig.example.json" with { type: "json" }
import rigFixture from "./fixtures/rig-cases.json" with { type: "json" }
import { render, validate } from "../src/rig.mts"
import { executed } from "../src/test-report.mts"
const script = "bin/jstack.mjs gate proof",
  packet = "/.proof/pack.json"
function startProof(d: string, command = script) {
  repo(d)
  const p = (...args: string[]) => cli(d, command, args)
  ok(p(...init))
  return p
}
const init = ["init", "--task", "prove change", "--level", "L1", "--visibility", "public"]
const fixtureTest = (name: string) =>
  `require("node:test")("${name}",()=>require("node:fs").statSync("app.mts"))`
const run = ["run", "--", "node", "-e", fixtureTest("app exists")]
test("Node counts registered tests even when their names match file results", (d) => {
  const p = startProof(d)
  const check = (...args: string[]) => p("run", "--label=node", "--", "node", "--test", ...args)
  const empty = ["empty.jsx", "empty.tsx"]
  for (const file of empty) atomic(d + "/" + file, "")
  expect(check(...empty).status).toBe(1)
  expect(p("verify").status).toBe(1)
  atomic(d + "/app.js", fixtureTest("app.js"))
  for (const reporter of ["spec", "tap", "junit"]) {
    ok(check("--test-reporter=" + reporter, ...empty, "app.js"))
    expect(ok(p("verify"))).toContain("Executed tests:** 1")
  }
  const args = ["run", "--label=node", "--", "node", "--test", ...empty, "app.js"]
  expect(ok(cli(d, script, args, "", { NODE_OPTIONS: "--test-reporter=tap" }))).toContain("TAP version")
  expect(ok(p("verify"))).toContain("Executed tests:** 1")
  const suite = 'describe("quota.mts",()=>test("rejects a path ending in .ts",()=>assert.ok(1)))'
  const todo = 'test.todo("later",()=>assert.fail("pending"))'
  atomic(
    d + "/suite.cjs",
    `const {test,describe}=require("node:test"),assert=require("node:assert");${suite};${todo}`,
  )
  for (const reporter of ["spec", "tap"]) {
    const report = ok(check("--experimental-test-coverage", "--test-reporter=" + reporter, "suite.cjs"))
    expect(() => executed(report.replace(/^(?:#|ℹ) duration_ms .*$/m, ""))).toThrow()
    expect(ok(p("verify"))).toContain("Executed tests:** 1")
  }
})
test("twin proof rejects green zero-work packets and counts only the latest run per label", (d) => {
  const p = startProof(d, "bin/jstack.mts gate proof")
  const check = (...flags: string[]) => p("run", "--label=case", ...flags, "--", "echo", "1..0")
  ok(check())
  expect(p("verify").stderr).toContain("zero executed tests")
  ok(p("run", "--label=case", "--", "echo", "ok 1 # SKIP\n1..1"))
  expect(p("verify").status).toBe(1)
  ok(p("run", "--label=case", ...run.slice(1)))
  ok(p("run", "--level=L2", "--", "echo", "smoke"))
  ok(p("verify", "--level=L2"))
  ok(check("--allow-empty", "--test-justification= "))
  expect(p("verify", "--level=L0").status).toBe(1)
  ok(check("--report-format=tap", "--allow-empty", "--test-justification=No applicable tests"))
  expect(ok(p("verify"))).toContain("No applicable tests")
})
test("twin proof-pack rejects stale evidence and revokes the previous verified stamp", (d) => {
  const pack = startProof(d, "bin/jstack.mts gate proof")
  ok(pack(...run))
  ok(pack("verify"))
  expect(load(d + packet).verified_head_sha).toBe(git(d, "rev-parse", "HEAD"))
  git(d, "commit", "--allow-empty", "-m", "new head")
  expect(pack("verify").stderr).toContain("stale step")
  expect(load(d + packet)).not.toHaveProperty("verified_head_sha")
  ok(pack(...run))
  ok(pack("verify"))
})
test("verification gates levels, log integrity, empty runs, expected failures, attachments and redaction", (d) => {
  const p = startProof(d)
  expect(p(...init).status).toBe(2)
  const check = (...args: string[]) => p("verify", ...args)
  const record = (...args: string[]) => p("run", "--label", "tests", ...args)
  record("--", "false")
  expect(check().status).toBe(1)
  ok(record("--", "true"))
  expect(check().stderr).toContain("empty output")
  ok(record("--allow-empty", "--", "true"))
  expect(check().status).toBe(1)
  ok(p(...run))
  ok(check())
  expect(record("--expect-fail", "--", "true").status).toBe(1)
  ok(record("--expect-fail", "--", "sh", "-c", "echo failed; exit 1"))
  ok(check())
  record("--expect-fail", "--", "missing-executable")
  expect(check().stderr).toContain("127")
  const value = "ghp_" + "a".repeat(38)
  expect(ok(record("--", "echo", value))).not.toContain(value)
  expect(read(d + packet)).not.toContain(value)
  expect(check("--level", "L3").stderr).toContain("level L3 required")
  atomic(d + "/shot", "image")
  const attach = ["attach", "shot", "--surface", "auth", "--level", "L3"]
  expect(p(...attach).status).toBe(3)
  ok(p(...attach, "--redacted"))
  expect(ok(check("--level", "L3", "--markdown"))).toContain("L3")
  atomic(d + "/shot", "tampered")
  expect(check().stderr).toContain("sha256 mismatch")
  remove(d + "/shot")
  expect(check().stderr).toContain("file is missing")
  atomic(d + "/shot", "")
  expect(p(...attach, "--redacted").status).not.toBe(0)
})
test("configured lanes require exhaustive attempts and later blockers supersede earlier proof", (d) => {
  const p = startProof(d)
  atomic(
    d + "/.config/jstack/rig.json",
    json({ schema: "jstack.rig/1", lanes: { vnc: ["viewer-a", "viewer-b"] } }),
  )
  ok(p(...run))
  const block = "block --surface=vnc --class=physical --human-only --tried=viewer-a=prompt".split(" ")
  block.push("--reason", "touch required")
  expect(p(...block).status).toBe(4)
  ok(p(...block, "--tried", "viewer-b=prompt"))
  expect(p("verify").status).toBe(1)
  atomic(d + "/shot", "image")
  const attach = ["attach", "--surface", "vnc", "--redacted", "shot"]
  ok(p(...attach))
  ok(p("verify"))
  ok(p(...block, "--tried", "viewer-b=prompt"))
  expect(p("verify").status).toBe(1)
  ok(p(...attach))
  ok(p("verify"))
})
test("replays fail on a past commit with a pinned overlay and pass on the current tree", (d) => {
  repo(d)
  const p = (...args: string[]) => cli(d, script, args)
  atomic(d + "/app.mts", "fixed")
  git(d, "commit", "-am", "fix")
  atomic(d + "/check.sh", "grep fixed app.mts || exit 1\nprintf 'ok 1 - fixed\\n1..1\\n'")
  ok(p(...init, "--guard"))
  expect(p("verify").stderr).toContain("guard:")
  const replay = ["replay", "--commit", "HEAD~1"],
    argv = ["--", "sh", "check.sh"]
  expect(p(...replay, ...argv).stderr).toContain("lacks check.sh")
  ok(p(...replay, "--overlay", "check.sh", ...argv))
  ok(p("run", ...argv))
  ok(p("verify"))
  atomic(d + "/check.sh", "echo changed")
  expect(p("verify").stderr).toContain("overlay")
})
test("baseline is write-once, review churn excludes test edits and the test bar needs justification", (d) => {
  repo(d)
  const p = (...args: string[]) => cli(d, script, args)
  git(d, "branch", "base")
  atomic(d + "/app.mts", "export const live = false\n")
  git(d, "commit", "-am", "change")
  ok(p(...init))
  ok(p(...run))
  const baseline = ["baseline", "--base", "base"],
    verify = ["verify", "--max-review-churn", "0"]
  expect(p(...verify).status).toBe(1)
  ok(p(...baseline))
  expect(p(...baseline).status).toBe(2)
  ok(p(...verify))
  atomic(d + "/app.test.mts", "check()\n".repeat(45))
  git(d, "add", "app.test.mts")
  git(d, "commit", "-m", "tests")
  ok(p(...run))
  ok(p(...verify))
  expect(p("verify", "--check-test-bar", "base").status).toBe(1)
  ok(p("note", "--test-justification", "One regression guards the new state transition."))
  ok(p("verify", "--check-test-bar", "base"))
  atomic(d + "/app.mts", "changed\n")
  git(d, "commit", "-am", "revision")
  ok(p(...run))
  expect(p(...verify).status).toBe(1)
})
test("mutation restores original bytes and only passing checks verify", (d) => {
  const p = startProof(d)
  ok(p(...run))
  const file = d + "/app.mts",
    before = read(file)
  ok(p("mutation", "--file=app.mts", "--find=true", "--replace=false", "--", "grep", "true", "app.mts"))
  expect(read(file)).toBe(before)
  ok(p("verify"))
  const log = load<{ steps: { log: string }[] }>(d + packet).steps[0]!.log
  atomic(d + "/" + log, "tamper")
  expect(p("verify").stderr).toContain("log hash")
})
test("invalid flags produce a single usage error from the rig and hook grader", (d) => {
  for (const tool of ["bin/jstack.mjs rig", "evals/run_hook_evals.mjs"]) {
    const result = cli(d, tool, ["--unknown"])
    expect(result.status).toBe(2)
    expect(result.stderr.trim()).toBe("unknown option --unknown")
  }
})
test("rig skill references are bounded, disjoint and rendered in the roles slot", (d) => {
  expect(validate(example)).toEqual([])
  const stock = "<!-- jstack:slot:roles --><!-- /jstack:slot:roles -->"
  const text = render(stock, example)
  expect(text).toContain("Skills:\n")
  expect(text).toContain("- Skill video_motion: @astra (alt: @neon; avoid: @grok, @grok-max)")
  expect(Buffer.byteLength(text) - stock.length).toBeLessThanOrEqual(2048)
  const entry = { primary: "@astra", notes: "x".repeat(120) }
  const skills = Object.fromEntries(Array.from({ length: 24 }, (_, i) => ["s" + i, entry]))
  expect(validate({ ...example, skills })).toEqual([])
  expect(validate({ ...example, skills: { ...skills, extra: entry } })).not.toEqual([])
  const base = { schema: example.schema, aliases: example.aliases }
  const write = (v: object) => cli(d, "bin/jstack.mjs rig write", ["--input=-", "--dry-run"], json(v))
  ok(write(example))
  for (const patch of rigFixture.invalid) expect(write({ ...base, ...patch }).status, json(patch)).toBe(2)
  expect(render(stock, {})).toBe(stock)
})
test("rig discovery stays read-only, writes are private and diagnostics never echo values", (d) => {
  const path = d + "/rig.json",
    rig = (...a: string[]) => cli(d, "bin/jstack.mjs rig", [...a, "--path", path])
  expect(parse(ok(rig("discover", "--no-net", "--no-gh")))).toHaveProperty("rig")
  expect(ok(rig("discover", "--no-net", "--no-gh", "--human"))).toContain("harnesses")
  expect(stat(path)).toBeUndefined()
  const secret = "ghp_" + "a".repeat(25)
  atomic(d + "/input", json({ ...example, skills: { code: { primary: "@astra", notes: secret } } }))
  const result = rig("write", "--input", d + "/input")
  expect(result.status).not.toBe(0)
  expect(result.stderr + result.stdout).not.toContain(secret)
  expect(stat(path)).toBeUndefined()
  ok(rig("write", "--harness", "codex"))
  expect(stat(path)!.mode & 0o777).toBe(0o600)
  ok(rig("check"))
  chmodSync(path, 0o644)
  expect(rig("check").status).toBe(1)
  atomic(path, "{")
  expect(rig("check").status).not.toBe(0)
})
test("metered swarm aliases require a secure endpoint and strict checks require private auth", (d) => {
  const rig = rigFixture.metered
  const wired = (metered_snapshot: string) => ({ ...rig, endpoints: { metered_snapshot } })
  expect(validate(rig).join()).toContain("endpoints.metered_snapshot")
  const inherited = { worker_cheap: "@scout" }
  expect(validate({ ...rig, roles: inherited }).join()).toContain("endpoints.metered_snapshot")
  const override = (provider: string, model: string) => ({ ...inherited, swarm_worker: { provider, model } })
  expect(validate({ ...rig, roles: override("p", "other") })).toEqual([])
  const swarm = override("opencode-a", "swarm-fast")
  expect(validate({ ...rig, roles: swarm }).join()).toContain("endpoints.metered_snapshot")
  for (const url of ["http://example.org", "https://example.org/?x=y", "https://user@example.org"])
    expect(validate(wired(url))).not.toEqual([])
  for (const url of ["https://example.org", "http://127.0.0.1:1234", "http://[::1]", "http://localhost"])
    expect(validate(wired(url))).toEqual([])

  const dir = d + "/.config/jstack/",
    auth = dir + "metered-auth.json"
  const check = () => cli(d, "bin/jstack.mjs rig", ["check", "--strict"])
  for (const roles of [inherited, rig.roles]) {
    atomic(dir + "rig.json", json({ ...wired("https://example.org"), roles }))
    expect(check()).toMatchObject({ status: 1, stdout: expect.stringContaining("missing metered auth file") })
  }
  atomic(auth, json({ token: "invalid fixture" }))
  const invalid = check()
  expect(invalid.status).toBe(1)
  expect(invalid.stdout + invalid.stderr).not.toContain("invalid fixture")
  atomic(auth, json({ key: "test-only" }))
  ok(check())
  chmodSync(auth, 0o644)
  expect(check().status).toBe(1)
  chmodSync(auth, 0o600)
  symlinkSync(auth, dir + "metered-auth.token")
  expect(check().status).toBe(1)
})
test("concurrent proof runs share admission but fence verification and duplicate labels", (d) => {
  const p = startProof(d)
  const script = `
 proof() { "$NODE" "$PACK" gate proof "$@"; }
 proof run --label slow -- sh -c 'touch active; while [ ! -e proceed ]; do sleep .02; done; echo done' &
 child=$!
 trap 'touch proceed; wait "$child"' EXIT
 for i in $(seq 1 200); do [ ! -e active ] || break; sleep .01; done
 test -e active
 if proof verify 2>blocked; then exit 1; fi
 grep 'still in progress' blocked
 if proof run --label slow -- echo duplicate 2>duplicate; then exit 1; fi
 grep 'already in progress' duplicate
 proof run --label other -- printf 'ok 1 - concurrent\\n1..1\\n'
 `
  const vars = env(d, { NODE: process.execPath, PACK: root + "/bin/jstack.mjs" })
  ok(proc(["sh", "-ec", script], d, { env: vars }))
  expect(load(d + packet).steps).toHaveLength(2)
  ok(p("verify"))
})

test("workstation rig renders only the proof and review slots within budget", (d) => {
  atomic(d + "/rig.json", json(fixture("workstation")))
  const args = ["--home", d, "--json-api=render", "--schema=jstack.install/2", "--rig=" + d + "/rig.json"]
  const result = cli(d, "scripts/install.mjs", args)
  const { schema, slots } = parse<{ schema: string; slots: { name: string; out: string }[] }>(ok(result))
  expect(schema).toBe("jstack.install/2")
  expect(slots.map((s) => s.name)).toEqual(["code-review", "project-goals"])
  for (const { name, out } of slots) {
    const growth = stat(out + "/SKILL.md")!.size - stat(root + "/skills/" + name + "/SKILL.md")!.size
    expect(growth, name).toBeGreaterThan(0)
    expect(growth, name).toBeLessThanOrEqual(1024)
  }
})
