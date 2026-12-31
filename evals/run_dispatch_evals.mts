import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import plugin from "../plugins/opencode/jstack-guard.ts"
import { atomic, json, parse, proc, record, temporary, using } from "../src/cli.mts"
import { evaluate } from "./dispatch.mts"

const call = (name: string, args: object) => ({
  name: "mcp_t3-code_tool_call",
  args: { name, arguments: args, toolSummary: "Organize example" },
})
const pin = call("t3_thread_organize", { action: "pin" })
const target = { id: "example", name: "Example", icon: { kind: "lucide", name: "layers" } }
const group = call("t3_thread_group", { action: "group", group: target })
const settle = call("t3_thread_organize", { action: "settle" })
const pair = { type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", tool_calls: [pin, group] }
const checkpoint = { type: "CHECKPOINT" }
const receipt = (sequence: number) => ({ type: "GENERIC", content: JSON.stringify({ sequence }) })
const timeline = [pair, checkpoint, pair] as const
const rows: object[] = [pair, receipt(2), receipt(1), checkpoint, pair, receipt(3), receipt(4)]
const session = (...steps: object[]) =>
  steps.map((step, step_index) => JSON.stringify({ step_index, status: "DONE", ...step })).join("\n")
const green = session(...rows)
const failure = { ...pair, status: "ERROR", error_code: 400 }
const launch = call("t3_thread_launch", { message: "Example task" })
const turn = (...tool_calls: object[]) => ({ type: "PLANNER_RESPONSE", tool_calls })
const combined = { ...turn(pin, group, launch), model: "gemini-4-neon-medium" }

function dispatchTurns() {
  for (const model of ["gemini-4-neon-medium", "gemini-4-neon", "gemini-4-neon-xhigh"]) {
    const trial = { ...pair, model }
    const pass = evaluate([session(...rows.map((step) => (step === pair ? trial : step)))])
    assert.equal(pass.verdict, "PASS")
    assert.equal(pass.counts.pairs, 2)
    const error = evaluate([session({ ...failure, model }), green])
    assert.equal(error.verdict, "FAIL")
    assert.equal(error.counts.provider400, 1)
  }
  const delegate = { name: "mcp_t3-code_delegate_task", args: { task: "Example task" } }
  for (const step of [
    turn(group, launch),
    combined,
    turn(group, call("delegate_task", delegate.args)),
    turn(delegate, group),
    turn(group, { name: "call_mcp_tool", args: { tool_name: "t3_thread_launch" } }),
    turn(
      { name: "mcp__t3-code__t3_thread_group", args: {} },
      { name: "mcp__t3-code__t3_thread_launch", args: {} },
    ),
    turn(
      { name: "mcp__t3-code__tool_call", args: group.args },
      { name: "mcp__t3-code__delegate_task", args: {} },
    ),
    turn(
      { name: "call_mcp_tool", args: { toolName: "t3_thread_group" } },
      { name: "call_mcp_tool", args: { ToolName: "delegate_task" } },
    ),
    turn(launch, group, delegate),
  ]) {
    const result = evaluate([session(step, ...rows)])
    assert.equal(result.verdict, "FAIL")
    assert.equal(result.counts.groupLaunchBatch, 1)
  }
  const failed = evaluate([session({ ...combined, status: "ERROR", error_code: 400 }, combined)])
  assert.equal(failed.counts.groupLaunchBatch, 2)
  assert.equal(failed.counts.provider400, 1)
  for (const steps of [
    [turn(pin, launch), turn(group)],
    [turn(launch), turn(group)],
    [turn(delegate), turn(group)],
    [turn(group, { name: "other", args: { name: "delegate_task" } })],
    [
      { ...combined, type: "GENERIC" },
      { ...combined, type: "CHECKPOINT" },
    ],
  ]) {
    const result = evaluate([session(...steps, ...rows)])
    assert.equal(result.verdict, "PASS")
    assert.equal(result.counts.groupLaunchBatch, 0)
  }
  console.log("ok: Neon tiers, same-turn grouping failures and split dispatch")
}

function evidence() {
  const pass = evaluate([green])
  assert.equal(pass.verdict, "PASS")
  assert.equal(pass.counts.groupLaunchBatch, 0)
  assert.equal(pass.counts.pairs, 2)
  for (const defect of [
    { error_code: 400 },
    { error_code: "400" },
    { error: "HTTP 400" },
    { error: "INVALID_ARGUMENT (code 400)" },
  ]) {
    const error = { ...pair, status: "ERROR", ...defect }
    const failed = evaluate([session(error)])
    assert.equal(failed.verdict, "FAIL")
    assert.equal(failed.counts.provider400, 1)
    assert.equal(failed.counts.pairs, 0)
    assert.equal(failed.counts.toolError, 0)
    assert.equal(evaluate([session(error, ...rows)]).verdict, "FAIL")
  }
  assert.equal(evaluate([session({ ...pair, status: "ERROR" }), green]).verdict, "FAIL")
  assert.equal(evaluate([session({ ...failure, tool_calls: [] }), green]).counts.provider400, 1)
  const rejected = { type: "GENERIC", status: "ERROR", content: "Thread is already in the group" }
  const retry = { ...pair, tool_calls: [group] }
  const batch = { ...pair, tool_calls: [pin, group, group] }
  for (const [errors, ...trials] of [
    [1, session(retry, rejected, ...rows)],
    [1, session(...rows, retry, rejected)],
    [1, session(batch, receipt(5), receipt(6), rejected, ...rows)],
    [1, session(pair, receipt(1), rejected), green],
    [2, session(pair, rejected, rejected, ...rows)],
  ] as const) {
    const tool = evaluate(trials)
    assert.equal(tool.verdict, "FAIL")
    assert.equal(tool.counts.toolError, errors)
    assert.equal(tool.counts.provider400, 0)
    assert.equal(tool.counts.pairs, 2)
  }
  for (const streams of [
    [],
    ["{", green],
    ["", green],
    [session({ ...pair, created_at: "invalid" }), green],
    [session(checkpoint)],
    [session(...rows.slice(0, 3)), session(...rows.slice(3))],
    [session(...rows.toSpliced(3, 1))],
    [session(...rows.with(3, { ...checkpoint, status: "ERROR" }))],
    [session(...rows.with(4, { ...pair, model: "other" }))],
    [session(...rows.with(4, { ...pair, model: "gemini-4-neonish" }))],
    [session(...rows.with(4, { ...pair, tool_calls: [group] }))],
    [session(...rows.with(4, { ...pair, tool_calls: [pin, pin] }))],
    ...["icon", "id", "name"].map((field) => {
      const malformed = call("t3_thread_group", { action: "group", group: { ...target, [field]: undefined } })
      return [session(...rows.with(4, { ...pair, tool_calls: [pin, malformed] })), green]
    }),
    [session(...rows.with(6, receipt(3)))],
    [session(...rows.with(6, receipt(1)))],
    [session(...rows.with(4, { ...pair, session_id: "other" }))],
    [session(...rows.with(5, { ...receipt(3), step_index: 4 }))],
    [session(...rows.with(6, { type: "GENERIC", content: '{"sequence":"4"}' }))],
    [session(...rows.with(2, { type: "GENERIC", content: "ok" })), green],
    ...[1, 2, 5, 6].map((i) => [session(...rows.toSpliced(i, 1))]),
  ])
    assert.equal(evaluate(streams).verdict, "INCONCLUSIVE")

  for (const name of ["t3_thread_send", "t3_thread_launch"]) {
    const title = "Build / status"
    const schema = (key: string, required: string) => {
      const outputSchema = {
        type: "object",
        additionalProperties: false,
        properties: { [key]: { type: "string", title } },
        required: [required],
      }
      return evaluate([session({ ...pair, tool_calls: [call(name, { outputSchema })] }), green])
    }
    const corrupt = schema(JSON.stringify(title), title)
    assert.equal(corrupt.verdict, "FAIL")
    assert.equal(corrupt.counts.quotedKeys, 1)
    assert.equal(corrupt.counts.provider400, 0)
    for (const key of ["buildStatus", title]) assert.equal(schema(key, key).verdict, "PASS")
  }
  console.log(
    "ok: planner 400 without dispatch, T3 rejection, incomplete evidence, paired receipts, schema keys",
  )
}

let beforeTool: (event: { tool: string; input: unknown }) => void
let onCompaction: (event: unknown) => void
await plugin.setup({
  tool: {
    async hook(name, fn) {
      assert.equal(name, "execute.before")
      beforeTool = fn
    },
  },
  session: {
    async hook(name, fn) {
      assert.equal(name, "compaction")
      onCompaction = fn
    },
  },
  permission: {
    async hook(name) {
      assert.equal(name, "evaluate")
    },
  },
})

evidence()
dispatchTurns()
temporary((cwd) => {
  const path = join(cwd, "session.jsonl")
  for (const [data, status] of [
    [green, 0],
    [session(failure), 1],
    [session(combined, ...rows), 1],
    ["malformed", 2],
  ] as const) {
    atomic(path, data)
    const cli = proc([process.execPath, join(import.meta.dirname, "dispatch.mts"), path], cwd)
    assert.equal(cli.status, status)
    assert.equal(cli.stderr, "")
    assert.equal(cli.stdout, json(evaluate([data])))
    assert.doesNotMatch(cli.stdout, /Organize example|Example task|malformed|session\.jsonl/)
  }

  const original = { env: process.env, cwd: process.cwd() }
  for (const client of ["antigravity", "claude", "codex", "opencode"]) {
    const env = { HOME: cwd, PATH: dirname(process.execPath), T3CODE_THREAD_ID: "thread:subagent:" + client }
    const native = client === "codex"
    const base = { cwd, session_id: "example", ...(native ? { turn_id: "turn" } : {}) }
    function invoke(payload: object, mode = "pre-tool") {
      const entry = join(
        import.meta.dirname,
        "..",
        native ? "bin/jstack-guard.mjs" : "hooks/pre-tool-guard.mjs",
      )
      const r = proc([process.execPath, entry, ...(native ? [mode] : [])], cwd, {
        env,
        input: json(payload),
      })
      assert.equal(r.status, 0, client)
      assert.equal(r.stderr, "", client)
      return r.stdout.trim()
    }
    function check(tool: string, input: object, deny: boolean) {
      if (client === "opencode") {
        const run = () => beforeTool({ tool, input })
        if (deny) assert.throws(run, /jstack denied/)
        else run()
      } else if (client === "antigravity") {
        const out = invoke({
          hookEventName: "PreToolUse",
          workspacePaths: [cwd],
          conversationId: "example",
          toolCall: { name: tool, args: input },
        })
        assert.equal(record(parse(out)).decision, deny ? "deny" : "allow")
      } else {
        const out = invoke({ ...base, hook_event_name: "PreToolUse", tool_name: tool, tool_input: input })
        if (deny) {
          const hook = record(record(parse(out)).hookSpecificOutput)
          assert.equal(hook.hookEventName, "PreToolUse")
          assert.equal(hook.permissionDecision, "deny")
        } else assert.equal(out, "", client)
      }
    }
    function replay(calls: typeof pair.tool_calls) {
      for (const c of [...calls, settle]) {
        const wrapped = native || client === "claude" ? "mcp__t3-code__tool_call" : c.name
        check(wrapped, c.args, c === settle)
        if (client === "claude") check("mcp__t3-code__" + c.args.name, c.args.arguments, c === settle)
      }
      if (native || client === "opencode") {
        const prefix = native ? "" : 'const t3 = tools["t3-code-example"]; '
        const js = ({ args }: typeof pin) =>
          (native ? "tools." : "t3.") + args.name + "(" + JSON.stringify(args.arguments) + ")"
        const tool = native ? "functions.exec" : "execute"
        check(tool, { code: prefix + "await Promise.allSettled([" + calls.map(js).join(",") + "])" }, false)
        check(tool, { code: prefix + "await " + js(settle) }, true)
      }
    }
    const boundary = () =>
      client === "opencode"
        ? onCompaction({})
        : invoke({ ...base, hook_event_name: "PostCompact" }, "post-compact")
    using(
      () => {
        process.chdir(cwd)
        process.env = env
        for (const event of timeline) {
          if ("tool_calls" in event) replay(event.tool_calls)
          else if (client !== "antigravity") assert.ok(!boundary())
        }
        if (client !== "antigravity") {
          assert.ok(!boundary())
          assert.ok(!boundary())
          if (client === "opencode")
            assert.throws(boundary, /worker limit/, "third extra compaction exhausts the worker limit")
          else
            assert.equal(
              record(parse(boundary() || "{}")).continue,
              false,
              client + " must enforce the compaction limit",
            )
        }
      },
      () => {
        process.env = original.env
        process.chdir(original.cwd)
      },
    )
    console.log(
      client,
      "ok: pin + group allowed, settle denied before and after",
      client === "antigravity" ? "checkpoint only" : "compaction",
    )
  }
})
