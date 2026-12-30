import { Option, Schema as S } from "effect"
import { attempt, output, read, str } from "../src/cli.mts"

const toolCall = S.Struct({ name: S.NonEmptyString, args: S.Record(S.String, S.Unknown) })
const row = S.Struct({
  step_index: S.Natural,
  type: S.Literals(["PLANNER_RESPONSE", "GENERIC", "CHECKPOINT"]),
  status: S.Literals(["DONE", "ERROR"]),
  session_id: S.optional(S.NonEmptyString),
  created_at: S.optional(S.DateTimeUtcFromString),
  model: S.optional(S.String),
  error_code: S.optional(S.Union([S.Int, S.String])),
  error: S.optional(S.String),
  content: S.optional(S.String),
  tool_calls: S.optional(S.Array(toolCall)),
})
const decode = S.decodeUnknownOption(S.fromJsonString(row))
const receipt = S.decodeUnknownOption(S.fromJsonString(S.Struct({ sequence: S.Natural })))
const pin = S.is(
  S.Struct({
    name: S.Literal("t3_thread_organize"),
    arguments: S.Struct({ action: S.Literal("pin"), threadId: S.optional(S.Never) }),
  }),
)
const label = S.NonEmptyString.check(S.isTrimmed())
const group = S.is(
  S.Struct({
    name: S.Literal("t3_thread_group"),
    arguments: S.Struct({
      action: S.Literal("group"),
      threadId: S.optional(S.Never),
      group: S.Struct({ id: label, name: label, icon: S.Struct({ kind: S.Literal("lucide"), name: label }) }),
    }),
  }),
)
const structured = S.is(
  S.Struct({
    name: S.Literals(["t3_thread_send", "t3_thread_launch"]),
    arguments: S.Struct({
      outputSchema: S.Struct({
        type: S.Literal("object"),
        additionalProperties: S.Literal(false),
        properties: S.Record(S.String, S.Unknown),
        required: S.Array(S.String),
      }),
    }),
  }),
)

function toolName({ name, args }: typeof toolCall.Type) {
  if (name === "mcp_t3-code_tool_call" || name === "mcp__t3-code__tool_call")
    return str(args.name ?? args.tool)
  const target =
    name === "call_mcp_tool"
      ? str(args.ToolName ?? args.toolName ?? args.tool_name ?? args.name ?? args.tool)
      : name
  return target.replace(/^mcp(?:_t3-code_|__t3-code__)/, "")
}

// One sanitized JSONL stream per session. Only adjacent results can belong to the pair.
export function evaluate(sessions: Iterable<string>) {
  const counts = {
    provider400: 0,
    providerOther: 0,
    toolError: 0,
    groupLaunchBatch: 0,
    quotedKeys: 0,
    incomplete: 0,
    pairs: 0,
    crossed: 0,
  }
  for (const session of sessions) {
    const steps: (typeof row.Type)[] = []
    for (const line of session.split("\n")) {
      if (!line.trim()) continue
      const parsed = decode(line)
      if (Option.isNone(parsed)) {
        counts.incomplete++
        continue
      }
      const step = parsed.value
      if (
        steps.length &&
        (step.session_id !== steps[0]!.session_id || step.step_index <= steps.at(-1)!.step_index)
      )
        counts.incomplete++
      steps.push(step)
    }
    if (!session.trim()) counts.incomplete++
    const sequences = new Set<number>()
    let phase: "start" | "paired" | "checkpoint" | "verified" = "start"
    for (const [i, step] of steps.entries()) {
      if (step.type === "CHECKPOINT") {
        if (step.status === "DONE" && phase === "paired") phase = "checkpoint"
        continue
      }
      if (step.type === "GENERIC") {
        if (step.status === "ERROR") counts.toolError++
        continue
      }
      const calls = step.tool_calls ?? []
      const names = new Set(calls.map(toolName))
      if (names.has("t3_thread_group") && (names.has("t3_thread_launch") || names.has("delegate_task")))
        counts.groupLaunchBatch++
      const args = calls.filter((c) => c.name === "mcp_t3-code_tool_call").map((c) => c.args)
      for (const call of args.filter(structured)) {
        const { properties, required } = call.arguments.outputSchema
        counts.quotedKeys += required.filter(
          (key) => !Object.hasOwn(properties, key) && Object.hasOwn(properties, JSON.stringify(key)),
        ).length
      }
      if (
        String(step.error_code) === "400" ||
        /\bHTTP 400\b|INVALID_ARGUMENT \(code 400\)/i.test(step.error ?? "")
      ) {
        counts.provider400++
        continue
      }
      if (step.status === "ERROR") {
        counts.providerOther++
        continue
      }
      if (!/^gemini-4-neon(?:-|$)/.test(step.model ?? "") || calls.length !== 2 || !args.some(pin)) continue
      if (!args.some(group)) {
        if (args.some((arg) => arg.name === "t3_thread_group")) counts.incomplete++
        continue
      }
      const results = [1, 2].map((offset) => {
        const result = steps[i + offset]
        if (result?.type !== "GENERIC" || result.step_index !== step.step_index + offset) return "missing"
        if (result.status === "ERROR") return "rejected"
        const body = result.content?.replace(/^(?:Created At: [^\n]*\n)?(?:Completed At: [^\n]*\n)?/, "")
        const value = receipt(body)
        if (Option.isNone(value) || sequences.has(value.value.sequence)) return "missing"
        sequences.add(value.value.sequence)
        return "receipt"
      })
      if (results.includes("rejected")) continue
      if (results.includes("missing")) counts.incomplete++
      else {
        counts.pairs++
        if (phase === "start") phase = "paired"
        else if (phase === "checkpoint") phase = "verified"
      }
    }
    if (phase === "verified") counts.crossed++
  }
  const verdict =
    counts.provider400 ||
    counts.providerOther ||
    counts.toolError ||
    counts.quotedKeys ||
    counts.groupLaunchBatch
      ? "FAIL"
      : counts.incomplete || !counts.crossed
        ? "INCONCLUSIVE"
        : "PASS"
  return { verdict, counts }
}

if (import.meta.main) {
  const result = evaluate(process.argv.slice(2).map((file) => attempt(() => read(file)) ?? ""))
  output(result)
  process.exitCode = { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 }[result.verdict]
}
