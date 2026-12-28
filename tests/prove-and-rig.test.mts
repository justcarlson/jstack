import { expect } from "@effect/vitest"
import { chmodSync } from "node:fs"
import { cli, git, ok, repo, test, root, env } from "./helpers.mts"
import { atomic, json, load, parse, read, remove, stat, proc } from "../src/cli.mts"
import { validate } from "../src/rig.mts"
const script = "skills/prove/scripts/proof-pack.mjs",
  packet = "/.proof/pack.json"
const proof = (d: string, ...args: string[]) => cli(d, script, args)
const init = ["init", "--task", "prove change", "--level", "L1", "--visibility", "public"]
const run = ["run", "--label", "tests", "--", "echo", "passed"]
test("twin proof-pack rejects stale evidence and revokes the previous verified stamp", (d) => {
  repo(d)
  const pack = (...args: string[]) => cli(d, script.replace(".mjs", ".mts"), args)
  ok(pack(...init))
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
  repo(d)
  const p = (...args: string[]) => proof(d, ...args)
  ok(p(...init))
  expect(p(...init).status).toBe(2)
  const check = (...args: string[]) => p("verify", ...args)
  const record = (...args: string[]) => p("run", "--label", "tests", ...args)
  record("--", "false")
  expect(check().status).toBe(1)
  ok(record("--", "true"))
  expect(check().stderr).toContain("empty output")
  ok(record("--allow-empty", "--", "true"))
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
  repo(d)
  const p = (...args: string[]) => proof(d, ...args)
  atomic(
    d + "/.config/jstack/rig.json",
    json({ schema: "jstack.rig/1", lanes: { vnc: ["viewer-a", "viewer-b"] } }),
  )
  ok(p(...init))
  ok(p(...run))
  const block = [
    "block",
    "--surface",
    "vnc",
    "--class",
    "physical",
    "--human-only",
    "--reason",
    "touch required",
    "--tried",
    "viewer-a=prompt",
  ]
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
  const p = (...args: string[]) => proof(d, ...args)
  atomic(d + "/app.mts", "fixed")
  git(d, "commit", "-am", "fix")
  atomic(d + "/check.sh", "echo checking\ngrep -q fixed app.mts\n")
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
  const p = (...args: string[]) => proof(d, ...args)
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
  repo(d)
  const p = (...args: string[]) => proof(d, ...args)
  ok(p(...init))
  ok(p(...run))
  const file = d + "/app.mts",
    before = read(file)
  ok(
    p(
      "mutation",
      "--file",
      "app.mts",
      "--find",
      "true",
      "--replace",
      "false",
      "--",
      "grep",
      "true",
      "app.mts",
    ),
  )
  expect(read(file)).toBe(before)
  ok(p("verify"))
  const log = load<{ steps: { log: string }[] }>(d + packet).steps[0]!.log
  atomic(d + "/" + log, "tamper")
  expect(p("verify").stderr).toContain("log hash")
})
test("invalid flags produce a single usage error from the rig and hook grader", (d) => {
  for (const tool of ["skills/jstack-setup/scripts/jstack-rig.mjs", "evals/run_hook_evals.mjs"]) {
    const result = cli(d, tool, ["--unknown"])
    expect(result.status).toBe(2)
    expect(result.stderr.trim()).toBe("unknown option --unknown")
  }
})
test("rig discovery stays read-only, writes are private and diagnostics never echo values", (d) => {
  const path = d + "/rig.json",
    rig = (...a: string[]) => cli(d, "skills/jstack-setup/scripts/jstack-rig.mjs", [...a, "--path", path])
  for (const invalid of [
    { lanes: [] },
    { harnesses: "test" },
    { references: [] },
    { roles: { unknown: "x" } },
    { endpoints: { test: "bad" } },
  ])
    expect(validate({ schema: "jstack.rig/1", ...invalid }).length).toBeGreaterThan(0)
  expect(parse(ok(rig("discover", "--no-net", "--no-gh")))).toHaveProperty("rig")
  expect(ok(rig("discover", "--no-net", "--no-gh", "--human"))).toContain("harnesses")
  expect(stat(path)).toBeUndefined()
  const secret = "ghp_" + "a".repeat(25)
  atomic(d + "/input", json({ schema: "jstack.rig/1", harnesses: [secret] }))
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
test("concurrent proof runs share admission but fence verification and duplicate labels", (d) => {
  repo(d)
  ok(proof(d, ...init))
  const script = `
 proof() { "$NODE" "$PACK" "$@"; }
 proof run --label slow -- sh -c 'touch active; while [ ! -e proceed ]; do sleep .02; done; echo done' &
 child=$!
 trap 'touch proceed; wait "$child"' EXIT
 for i in $(seq 1 200); do [ ! -e active ] || break; sleep .01; done
 test -e active
 if proof verify 2>blocked; then exit 1; fi
 grep 'still in progress' blocked
 if proof run --label slow -- echo duplicate 2>duplicate; then exit 1; fi
 grep 'already in progress' duplicate
 proof run --label other -- echo done
 `
  ok(
    proc(["sh", "-ec", script], d, {
      env: env(d, { NODE: process.execPath, PACK: root + "/skills/prove/scripts/proof-pack.mjs" }),
    }),
  )
  expect(load(d + packet).steps).toHaveLength(2)
  ok(proof(d, "verify"))
})
