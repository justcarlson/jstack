import { join } from "node:path"
import {
  args,
  load,
  json,
  parse,
  record,
  run,
  ensure,
  report,
  temporary,
  proc,
  type Doc,
} from "../src/cli.mts"
import { reserve } from "../src/worker.mts"
type Case = { id: string; tool: string; args: Doc; expect: string; env?: NodeJS.ProcessEnv }
run(() =>
  temporary((folder) => {
    const options = args("", "self-test")
    const cases = load<{ cases: Case[] }>(join(import.meta.dirname, "../evals/scenarios/hooks.json")).cases
    const problems: string[] = []
    ensure(
      options.has("self-test") && new Set(cases.map((c) => c.id)).size === cases.length,
      "invalid cases or flags",
      2,
    )
    const denied = cases.find((c) => c.expect === "deny" && !c.env)!
    const variants = ["0", "1", "true"].map((flag) => ({
      ...denied,
      env: { JSTACK_HUMAN_BREAK_GLASS: flag },
      expect: flag === "1" ? "allow" : "deny",
    }))
    function invoke(hook: string, payload: unknown, extra: NodeJS.ProcessEnv = {}) {
      const path = join(import.meta.dirname, "../hooks/" + hook + "-guard.mjs")
      const child = proc([process.execPath, path], folder, {
        input: typeof payload === "string" ? payload : json(payload),
        env: { HOME: folder, PATH: process.env.PATH, ...extra },
      })
      ensure(child.status === 0 && !child.stderr, hook + " failed " + child.status + " " + child.stderr)
      const reply = record(parse(child.stdout || "{}"))
      return record(reply.hookSpecificOutput).permissionDecision ?? reply.decision ?? "silent"
    }
    for (const c of [...cases, ...variants]) {
      for (const client of ["claude", "antigravity", "codex", "opencode"]) {
        const payload =
          client === "antigravity"
            ? { toolCall: { name: c.tool, args: c.args } }
            : client === "opencode"
              ? { client, tool: c.tool, args: c.args }
              : { client, tool_name: c.tool, tool_input: c.args }
        const expected = c.expect === "allow" && ["claude", "codex"].includes(client) ? "silent" : c.expect
        const actual = invoke("pre-tool", payload, c.env)
        if (actual !== expected)
          problems.push(c.id + " " + client + " expected " + expected + " got " + actual)
      }
    }
    ensure(invoke("pre-tool", "{") === "deny" && invoke("stop-proof", "{") === "block", "malformed input")
    const git = (...argv: string[]) => ensure(proc(["git", ...argv], folder).status === 0, "git fixture")
    git("init", "-q", "-b", "main")
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    )
    git("checkout", "-qb", "topic")
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "ahead",
    )
    for (const client of ["claude", "antigravity", "codex", "opencode"]) {
      const p = { client, cwd: folder }
      ensure(
        invoke("stop-proof", p) === (client === "antigravity" ? "continue" : "block"),
        client + " stale proof",
      )
      ensure(
        invoke("stop-proof", { ...p, stop_hook_active: true }) ===
          (["claude", "codex"].includes(client) ? "silent" : "allow"),
        client + " repeated stop",
      )
    }
    const env = { XDG_CACHE_HOME: folder, T3CODE_THREAD_ID: "thread:subagent:example" }
    const payload = { tool_name: "Read", tool_input: { path: "notes.md" } }
    for (let i = 0; i < 299; i++) ensure(!reserve(env.T3CODE_THREAD_ID, false, env), "denied early")
    ensure(
      invoke("pre-tool", payload, env) === "silent" &&
        invoke("pre-tool", payload, env) === "deny" &&
        invoke("pre-tool", payload, { ...env, T3CODE_THREAD_ID: "thread:subagent:other" }) === "silent",
      "worker isolation",
    )
    for (const [calls, compactions, status] of [
      [299, 2, 0],
      [300, 0, 1],
      [5, 3, 1],
      [-1, 0, 2],
    ]) {
      const worker = join(import.meta.dirname, "../bin/jstack.mjs")
      ensure(
        proc([
          process.execPath,
          worker,
          "wave",
          "worker",
          "--tool-calls",
          String(calls),
          "--compactions",
          String(compactions),
        ]).status === status,
        "worker CLI",
      )
    }
    return report(
      problems.length
        ? { _tag: "Refuse", problems }
        : { _tag: "Pass", message: `ok: ${cases.length} cases x 4 contracts, break glass and worker limits` },
    )
  }),
)
