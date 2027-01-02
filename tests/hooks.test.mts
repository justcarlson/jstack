import compliance from "./fixtures/compliance.json" with { type: "json" }
import guards from "./fixtures/guards.json" with { type: "json" }
import { expect } from "@effect/vitest"
import { mkdirSync, symlinkSync } from "node:fs"
import { env, fc, git, snap, repo, cli, ok, test, root } from "./helpers.mts"
import { atomic, json, remove, parse, record, str, type Doc, proc, read, sha } from "../src/cli.mts"
import { response } from "../src/guard.mts"
import { treeHash } from "../src/tree.mts"
type Call = ["deny" | "allow", string, Doc, string?, NodeJS.ProcessEnv?]
const { main, block, allow, childCalls, threadCalls, calls, lease, invalidLeases, inputs } = guards
function both(deny: boolean, e: NodeJS.ProcessEnv, tool: string, args: Doc) {
  const name = tool === "Bash" ? "run_command" : tool
  const ps = [
    { tool_name: tool, tool_input: args, cwd: e.HOME },
    { toolCall: { name, args }, cwd: e.HOME, conversationId: e.T3CODE_THREAD_ID },
    { turn_id: "t", hook_event_name: "PreToolUse", tool_name: tool, tool_input: args, cwd: e.HOME },
    { client: "opencode", tool: tool === "Bash" ? "bash" : tool, args, cwd: e.HOME },
  ]
  const got = ps.map((p) => response(p, e)).map((r) => Boolean(r && r.decision !== "allow"))
  expect(got, json([e.T3CODE_THREAD_ID, tool, args])).toEqual([deny, deny, deny, deny])
}
test("four clients recognize shell wrappers, input files and the actual branch", (d) => {
  atomic(d + "/request", "mutation { createRepository(input:{}) {id} }")
  symlinkSync("request", d + "/request-link")
  both(true, env(d), "execute", { code: 'fetch("/user/repos",{method:"POST"})' })
  for (const command of block) both(true, env(d), "Bash", { command })
  for (const command of allow) both(false, env(d), "Bash", { command })
  for (const [deny, value] of inputs as [boolean, unknown][]) {
    atomic(d + "/in", json(value))
    for (const flag of ["--input-file", "--file"])
      for (const sep of ["=", " "])
        both(deny, env(d), "Bash", { command: "executor call " + flag + sep + d + "/in" })
  }
  repo(d)
  both(false, env(d), "Bash", { command: "git push" })
  git(d, "checkout", "-b", "main")
  for (const command of main) both(true, env(d), "Bash", { command })
})
test("delegated PR merges and watches preserve branch and thread protections", (d) => {
  for (const T3CODE_THREAD_ID of ["thread:delegated-task:c", "thread:subagent:s"]) {
    for (const [decision, tool, args] of childCalls as Call[])
      both(decision === "deny", env(d, { T3CODE_THREAD_ID }), tool, args)
    const wait = cli(d, "bin/jstack.mjs ship wait", ["1"], "", { T3CODE_THREAD_ID })
    expect(parse(ok(wait))).toEqual({ pr: "1", tool: "watch_pull_request" })
  }
})
test("all four clients enforce thread ownership and top-level launch rules across wrappers", (d) => {
  for (const [decision, method, args, T3CODE_THREAD_ID, vars] of threadCalls as Call[]) {
    const e = env(d, { T3CODE_THREAD_ID, ...vars })
    function fill(x: unknown): unknown {
      if (x === "INPUT") return args
      if (typeof x === "string") return x.replace("METHOD", method).replace("JSON", JSON.stringify(args))
      if (Array.isArray(x)) return x.map(fill)
      if (!x || typeof x !== "object") return x
      return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, fill(v)]))
    }
    for (const [tool, input] of Object.values(calls))
      both(decision === "deny", e, str(fill(tool)), record(fill(input)))
  }
  for (const name of ["t3_thread_launch", "create_threads"])
    for (const id of ["thread:delegated-task:c", "thread:subagent:s", "mcp:launch:case", undefined]) {
      const actor = env(d, { T3CODE_THREAD_ID: id })
      both(true, actor, "execute", { code: name + "(params)" })
      both(true, actor, "tool_call", { name, arguments: null })
    }
  const e = env(d, { T3CODE_THREAD_ID: "mcp:launch:case" })
  const content = 'Never call t3_thread_launch, create_threads or t3_thread_organize with {"action":"settle"}'
  both(false, e, "Write", { file_path: "n.md", content })
  both(false, e, "Bash", { command: "echo acp-mcp-call t3_thread_organize '" + content + "'" })
})
test("only an active, private, coordinator-bound lease with matching target can authorize delegation", (d) => {
  const { coordinator_id: id, target } = lease
  const path = d + "/jstack/wave/state.json",
    vars = { JSTACK_WAVE_STATE: path, T3CODE_THREAD_ID: id }
  const check = (deny = true, extra: NodeJS.ProcessEnv = {}) =>
    both(deny, env(d, { ...vars, ...extra }), "mcp__t3-code__delegate_task", { task: "x", target })
  const write = (mods: Doc, mode = 0o600) =>
    atomic(path, json({ schema: "jstack.wave-state/1", leases: { l1: { ...lease, ...mods } } }), mode)
  check()
  for (const change of invalidLeases) {
    write(change)
    check()
  }
  write({}, 0o644)
  check()
  write({})
  check(false)
  check(false, { XDG_STATE_HOME: d, JSTACK_WAVE_STATE: undefined })
  for (const T3CODE_THREAD_ID of [undefined, " "]) check(true, { T3CODE_THREAD_ID })
  symlinkSync(path, d + "/link")
  check(true, { JSTACK_WAVE_STATE: d + "/link" })
  check(true, { JSTACK_WAVE_LEASE: d + "/missing" })
  const call = { name: "mcp__t3-code__delegate_task", args: { task: "x", target } }
  const agCall = (conversationId: unknown, extra: NodeJS.ProcessEnv = {}) =>
    response({ conversationId, toolCall: call }, env(d, { JSTACK_WAVE_STATE: path, ...extra }))
  write({ conversation_id: "conv-1" })
  for (const e of [{}, { T3CODE_THREAD_ID: "stale-thread" }])
    expect(agCall("conv-1", e)).toEqual({ decision: "allow" })
  for (const bad of ["conv-2", id, undefined, "  ", null, 7])
    expect(agCall(bad, { T3CODE_THREAD_ID: id })).toMatchObject({ decision: "deny" })
  const codex = (conversation_id: string, T3CODE_THREAD_ID: string) =>
    response(
      { turn_id: "t", tool_name: call.name, tool_input: call.args, conversation_id },
      env(d, { JSTACK_WAVE_STATE: path, T3CODE_THREAD_ID }),
    )
  expect(codex("conv-1", "other")).toBeDefined()
  expect(codex("conv-2", id)).toBeUndefined()
  write({})
  expect(agCall("conv-1", { T3CODE_THREAD_ID: id })).toMatchObject({ decision: "deny" })
  expect(agCall(id)).toEqual({ decision: "allow" })
  const [now, m] = [new Date().toISOString(), "venice-gateway/swarm-deepseek-v4-1-flash-1214"]
  remove(path)
  atomic(d + "/snap", json(snap(now)))
  const admit = `admit --pool=metered --profile=epic-scout --provider=opencode --model=${m} --options={"variant":"low"} --coordinator-id=${id} --task-id=t --run-id=r --wave-id=w --metered-snapshot=snap --now=${now}`
  ok(cli(d, "bin/jstack.mjs wave", admit.split(" "), "", { XDG_STATE_HOME: d, ...fc }))
  const ds = { task: "x", target: { providerInstanceId: "opencode", model: m, options: { variant: "low" } } }
  both(false, env(d, { XDG_STATE_HOME: d, ...fc, T3CODE_THREAD_ID: id }), "mcp__t3-code__delegate_task", ds)
})
test("patch targets use the effective directory and share workspace scope and link checks with writes", (d) => {
  repo(d)
  for (const dir of ["src", "docs"]) mkdirSync(d + "/" + dir)
  const e = { JSTACK_ALLOWED_GLOBS: "src/**" }
  const patch = (cwd: string, path: string) => {
    const command = "\n  *** Begin Patch\n*** Add File: " + path + "\n+ok\n*** End Patch"
    const p = { turn_id: "1", workspace_cwd: d, cwd, tool_name: "apply_patch" }
    return response({ ...p, tool_input: { command } }, e)
  }
  for (const cwd of ["/", d + "/docs"]) expect(patch(cwd, "src/evil.ts")).toBeDefined()
  expect(patch(d + "/src", "ok.ts")).toBeUndefined()
  const check = (path: string) => {
    const input = json({ toolCall: { name: "Write", args: { path } } })
    const result = parse<Doc>(ok(cli(d, "hooks/pre-tool-guard.mjs", [], input, e)))
    expect(Boolean(patch(d, path))).toBe(result.decision === "deny")
    return result
  }
  symlinkSync("../out", d + "/src/escape")
  symlinkSync("src/escape", d + "/link")
  symlinkSync("src/new", d + "/local")
  symlinkSync("loop", d + "/src/loop")
  expect(check("src/escape")).toMatchObject({ decision: "deny", reason: expect.stringMatching(/^out\b/) })
  expect(check("link/file")).toMatchObject({ decision: "deny" })
  expect(check("local")).toMatchObject({ decision: "allow" })
  expect(check("src/loop")).toMatchObject({ decision: "deny" })
})
test("stop only challenges unverified work once and malformed inputs fail closed", (d) => {
  const stop = "hooks/stop-proof-guard.mjs",
    pre = "hooks/pre-tool-guard.mjs"
  for (const raw of ["", "not json", "[]", "null", '{"toolCall":5}'])
    for (const hook of [pre, stop]) expect(ok(cli(d, hook, [], raw))).toMatch(/deny|block|continue/)
  const bash = { tool_name: "Bash", tool_input: { command: "gh auth token" } }
  expect(ok(cli(d, pre, [], json(bash)))).toContain("deny")
  repo(d)
  const file = d + "/.proof/pack.json",
    ag = { workspacePaths: [d], conversationId: "c" },
    cc = { cwd: d, session_id: "s" }
  const verdict = (p: Doc, extra: NodeJS.ProcessEnv = {}) =>
    str(record(parse(ok(cli(d, stop, [], json(p), extra)) || "{}")).decision)
  expect(verdict(cc)).toBe("")
  const head = git(d, "rev-parse", "HEAD")
  for (const data of [
    "{",
    json({ verified_head_sha: "0".repeat(40) }),
    json({ verified_head_sha: head }),
    json({ verified_head_sha: head.slice(0, 7), verified_tree_hash: treeHash(d) }),
  ]) {
    atomic(file, data)
    expect(verdict(ag)).toBe("continue")
    expect(verdict(cc)).toBe("block")
  }
  expect(verdict({ ...cc, stop_hook_active: true })).toBe("")
  expect(verdict({ ...ag, terminationReason: "MAX_TURNS" })).toBe("allow")
  expect(verdict(ag, { JSTACK_HUMAN_BREAK_GLASS: "1" })).toBe("allow")
  atomic(file, json({ verified_head_sha: git(d, "rev-parse", "HEAD"), verified_tree_hash: treeHash(d) }))
  expect(verdict(ag)).toBe("allow")
  atomic(d + "/app.mts", "changed")
  expect(verdict(cc)).toBe("block")
  git(d, "branch", "main")
  git(d, "commit", "-am", "ahead")
  git(d, "clean", "-fd", ".proof")
  expect(verdict(cc)).toBe("block")
  for (const status of ["partial", "blocked"]) {
    atomic(file, json({ status }))
    expect(verdict(cc)).toBe("")
  }
  git(d, "branch", "-D", "main")
  for (const branch of ["main", "master"]) {
    git(d, "checkout", "-b", branch)
    expect(verdict(ag)).toBe("allow")
  }
})
test("competing hook processes spend the final worker reservation once", (d) => {
  const worker = "thread:delegated-task:race",
    path = d + "/.cache/jstack/worker-guard/" + sha(worker)
  const locked = env(d, { T3CODE_THREAD_ID: worker })
  mkdirSync(path, { recursive: true })
  both(true, locked, "Read", { path: "a" })
  remove(path)
  atomic(path, "T".repeat(299))
  const payload = json({ tool_name: "Bash", tool_input: { command: "echo hi" } })
  atomic(d + "/event", payload)
  const race = 'for i in 1 2 3 4; do "$@" <event >"out$i" & done; wait'
  const argv = ["sh", "-ec", race, "test", process.execPath, root + "/hooks/pre-tool-guard.mjs"]
  ok(proc(argv, d, { env: locked }))
  const replies = [1, 2, 3, 4].map((i) => read(d + "/out" + i))
  expect(replies.filter((s) => s.includes("Worker limit reached"))).toHaveLength(3)
  expect(read(path)).toBe("T".repeat(300))
})
const { catalog, review, host, tools } = compliance
for (const { name, error, deny, files } of compliance.cases)
  test("repository compliance and creation: " + name, (d) => {
    const base = d + "/" + name + "/"
    mkdirSync(base)
    atomic(d + "/external.json", compliance.strict)
    atomic(d + "/rules.md", "## Code Review Rules\nOutside")
    for (const [path, value] of Object.entries(files)) {
      if (value.startsWith("link:")) symlinkSync(value.slice(5), base + path)
      else atomic(base + path, value)
    }
    const gate = cli(d, "bin/jstack.mjs gate guardrails repo-compliance", ["--root", name])
    expect(gate.status, gate.stderr).toBe(error ? 1 : 0)
    expect(gate.stderr).toContain(error)
    for (const cmd of compliance.sourceCommands)
      both(deny, env(d), "Bash", { command: cmd.replace("{name}", name) })
  })
test("all clients protect installed apps and give actionable creation hints", (d) => {
  const e = env(d, { JSTACK_REPO_TEMPLATE: " acme/my-template " })
  for (const path of [...host, "src/main.ts"]) {
    const deny = host.includes(path)
    for (const tool of tools) both(deny, e, tool, { file_path: path })
    both(deny, e, "apply_patch", { command: "*** Begin Patch\n*** Delete File: " + path + "\n*** End Patch" })
    both(deny, e, "Bash", { command: "rm '" + path + "'" })
    both(false, e, "Bash", { command: "cat '" + path + "'" })
  }
  const input = json({ tool_name: "Bash", tool_input: { command: "gh repo create --source ." } })
  const hint = ok(cli(d, "hooks/pre-tool-guard.mjs", [], input, e))
  expect(hint).toMatch(/--template acme\/my-template.*Add an AGENTS/)
})
test("review injects only rules above the filtered changes", (d) => {
  for (const dir of ["", "lib/", "other/"])
    atomic(d + "/" + dir + "AGENTS.md", "## Code Review Rules\nKeep " + dir + "safe\n# Next\nOmitted")
  atomic(d + "/old/src/index.ts", "export {}")
  atomic(d + "/policy.md", "## Code Review Rules\nKeep old/safe")
  symlinkSync("../policy.md", d + "/old/AGENTS.md")
  repo(d)
  git(d, "mv", "old/src", "lib/src")
  atomic(d + "/other/index.ts", "unrelated")
  git(d, "add", ".")
  git(d, "commit", "-m", "change both")
  atomic(d + "/.git/catalog", json(catalog))
  atomic(d + "/.git/pack.json", "{}")
  const { task } = parse<{ task: string }>(ok(cli(d, "bin/jstack.mjs ship review", review)))
  expect(task).toContain("## Code Review Rules invariants block approval")
  expect(task).toMatch(/Keep safe.*Keep lib\/safe.*Keep old\/safe/s)
  expect(task).not.toMatch(/Keep other|Omitted/)
})
