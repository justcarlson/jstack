import { expect } from "@effect/vitest"
import { cli, fixture, test, ok } from "./helpers.mts"
import { atomic, json, load, stat, type Doc } from "../src/cli.mts"
const script = "bin/jstack.mjs ship wait"
const state = "/.local/state/pr-wait/o__r__7.json"
const shim = `#!/bin/sh
case "$1 $2" in
 "api graphql")
  n=$(wc -l <polls)
  echo call >> polls
  if [ "$n" -ge 2 ]; then echo 'stopped after 2 polls' >&2; exit 1; fi
  cat pr.json;;
 "pr checks") cat checks.json;;
 *rules/branches/main)
  if [ "$FAULT" = once ] && [ ! -f tried ]; then touch tried; echo timeout >&2; exit 1; fi
  echo "$REQUIRED";;
 */actions/workflows) echo .github/workflows/ci.yml;;
 "api -H") [ -n "$FLOW" ] || exit 1; echo "$FLOW";;
 *compare/*) echo 0;;
esac
`
function watch(
  d: string,
  pr: Doc = {},
  extra: NodeJS.ProcessEnv = {},

  checks: unknown[] = [
    { name: "ci-ok", bucket: "pass" },
    { name: "codex-lint", bucket: "pass" },
  ],
  source = script,
) {
  const pullRequest = {
    state: "OPEN",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    mergeStateStatus: "CLEAN",
    author: { login: "me" },
    baseRef: { target: { oid: "b".repeat(40) } },
    ...pr,
  }
  atomic(d + "/gh", shim, 0o755)
  atomic(d + "/polls", "")
  atomic(d + "/checks.json", json(checks))
  atomic(d + "/pr.json", json({ data: { viewer: { login: "me" }, repository: { pullRequest } } }))
  atomic(d + "/clock.mjs", "Atomics.wait = () => 'ok'\n")
  return cli(d, source, ["7", "--repo", "o/r", "--until", "ready"], "", {
    REQUIRED: "ci-ok",
    NODE_OPTIONS: "--import=" + d + "/clock.mjs",
    ...extra,
  })
}
for (const [i, { comments, reviews, threads, code, needle }] of fixture<
  { comments: Doc[]; reviews: Doc[]; threads: Doc[]; code: number; needle: string }[]
>("reviews").entries()) {
  test("review state " + i + " " + needle, (d) => {
    const r = watch(d, {
      comments: { nodes: comments },
      reviews: { nodes: reviews },
      reviewThreads: { nodes: threads },
    })
    expect(r.status, r.stderr + r.stdout).toBe(code)
    expect(r.stdout).toContain(needle)
  })
}
test("empty checks require positive evidence that the repo has no PR workflows", (d) => {
  for (const FLOW of ["", "on: [push, pull_request]", "on:\n  pull_request_target:"])
    expect(watch(d, {}, { REQUIRED: "", FLOW }, []).stdout).toContain("stopped after 2 polls")
  expect(ok(watch(d, {}, { REQUIRED: "", FLOW: "on: push # pull_request" }, []))).toContain("ready on")
})
test("failed baseline stays unsaved and successful retry persists readiness", (d) => {
  expect(watch(d, { state: "UNKNOWN" }).status).toBe(1)
  expect(stat(d + state)).toBeUndefined()
  const retried = watch(d, {}, { FAULT: "once" })
  expect(ok(retried)).toContain("ready on")
  expect(retried.stderr).toContain("retrying")
  expect(load(d + state)).not.toHaveProperty("pending")
})
test("a previously active gating bot cannot be forgotten by the next poll", (d) => {
  const r = watch(d, {
    reviews: {
      nodes: [
        { id: "r", author: { login: "greptile-apps" }, state: "COMMENTED", commit: { oid: "0".repeat(40) } },
      ],
    },
  })
  expect(r.stdout).not.toContain("ready on")
  expect(load(d + state).gating_seen).toBe(true)
})
test("twin pr-wait replays pending output before committing a snapshot", (d) => {
  atomic(d + state, json({ pending: { lines: ["still owed"], exit: 0, snapshot: { head: "abc" } } }))
  atomic(d + "/gh", "#!/bin/sh\nexit 1\n", 0o755)
  expect(ok(cli(d, script.replace(".mjs", ".mts"), ["7", "--repo", "o/r"]))).toBe("#7 still owed")
  expect(load(d + state)).toEqual({ head: "abc" })
})
test("twin pr-wait persists a pending batch before writing to stdout", (d) => {
  const fail = d + "/broken-output.mjs"
  atomic(
    fail,
    `import fs from "node:fs"
import {syncBuiltinESMExports} from "node:module"
Atomics.wait=()=>'ok'
const write=fs.writeSync
fs.writeSync=(fd,...args)=>{
 if(fd===1)process.exit(86)
 return write(fd,...args)
}
syncBuiltinESMExports()
`,
  )
  const r = watch(d, {}, { NODE_OPTIONS: "--import=" + fail }, undefined, script.replace(".mjs", ".mts"))
  expect(r.status).toBe(86)
  expect(load(d + state)).toHaveProperty("pending")
  const { pending } = load<{ pending: { lines: string[] } }>(d + state)
  expect(pending.lines.length).toBeGreaterThan(0)
  expect(ok(watch(d))).toContain(pending.lines[0])
  expect(load(d + state)).not.toHaveProperty("pending")
})
