import { join } from "node:path"
import { args, load, run, ensure, report, temporary, proc, type Doc } from "../src/cli.mts"
import { response } from "../src/guard.mts"
type Case = { id: string; tool: string; args: Doc; expect: string; env?: NodeJS.ProcessEnv }
run(() =>
  temporary((folder) => {
    const options = args("", "self-test")
    const cases = load<{ cases: Case[] }>(join(import.meta.dirname, "scenarios/hooks.json")).cases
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
    for (const c of [...cases, ...variants]) {
      for (const p of [
        { tool_name: c.tool, tool_input: c.args },
        { toolCall: { name: c.tool, args: c.args } },
      ]) {
        const actual = response(p, { PATH: process.env.PATH, ...c.env })
        const got = actual?.hookSpecificOutput?.permissionDecision ?? actual?.decision ?? "allow"
        if (got !== c.expect) problems.push(c.id + " expected " + c.expect + " got " + JSON.stringify(actual))
      }
    }
    const env = { XDG_CACHE_HOME: folder, T3CODE_THREAD_ID: "thread:subagent:example" }
    const payload = { tool_name: "Read", tool_input: { path: "notes.md" } }
    for (let i = 0; i < 300; i++) ensure(!response(payload, env), "denied early")
    ensure(
      response(payload, env) && !response(payload, { ...env, T3CODE_THREAD_ID: "thread:subagent:other" }),
      "worker isolation",
    )
    for (const [calls, compactions, status] of [
      [299, 2, 0],
      [300, 0, 1],
      [5, 3, 1],
      [-1, 0, 2],
    ]) {
      const worker = join(import.meta.dirname, "../skills/swarm/scripts/worker_guard.mjs")
      ensure(
        proc([process.execPath, worker, "--tool-calls", String(calls), "--compactions", String(compactions)])
          .status === status,
        "worker CLI",
      )
    }
    return report(
      problems.length
        ? { _tag: "Refuse", problems }
        : { _tag: "Pass", message: `ok: ${cases.length} cases x 2 contracts, break glass and worker limits` },
    )
  }),
)
