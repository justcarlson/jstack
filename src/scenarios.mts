import { Effect, Match, Result } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { resolve, join } from "node:path"
import { realpathSync } from "node:fs"
import {
  args,
  array,
  atomic,
  attempt,
  docs,
  ensure,
  json,
  load,
  parse,
  proc,
  read,
  record,
  report,
  stat,
  str,
  temporary,
  type Doc,
  type Options,
} from "./cli.mts"
import { DEPS } from "./deps.mts"
import { pipeline } from "./pipeline.mts"
type Suite = "epic" | "hill-climb"
type Call = { name: string; args: Doc }
type Trajectory = { calls: Call[]; final: string }
type Rule = Doc & {
  type:
    | "tool_count"
    | "final_matches"
    | "order"
    | "each_call"
    | "main_thread_noise"
    | "disjoint_scopes"
    | "distinct_count"
    | "final_length"
    | "final_wake"
}
type Scenario = {
  id: string
  group: string
  kind: string
  layer: string
  title: string
  system_context: { files: string[] }
  available_tools: (string | Doc)[]
  main_allow?: string[]
  main_thread_id?: string
  allowed_wakes?: string[]
  fixture: Doc
  prompt: Doc
  mock_results?: Record<string, Doc[]>
  assertions: Rule[]
  cases?: { name: string; fixture?: Doc; assertions?: Rule[]; prompt?: Doc }[]
}
type Run = Scenario & { run_id: string }
type Data = { tool_library: Record<string, Doc>; scenarios: Scenario[] }
const root = resolve(import.meta.dirname, "..")
const wakes = {
  epic: ["plan_ready", "taste_pick", "needs_user", "done", "blocked"],
  "hill-climb": ["charter_ready", "goodhart_alert", "budget_cap", "done", "blocked"],
}
function fixture(f: Doc): Trajectory {
  const calls: Call[] = []
  for (const c of docs(f.calls))
    for (let j = 1; j <= Number(c.times ?? 1); j++) {
      const args = parse<Doc>(json(c.args ?? {}).replaceAll("{i}", String(j).padStart(2, "0")))
      for (const [k, v] of Object.entries(record(c.vary))) args[k] = array(v)[(j - 1) % array(v).length]
      calls.push({ name: str(c.name), args })
    }
  return { calls, final: str(f.final) }
}
function tools(data: Data, s: Scenario): Doc[] {
  return s.available_tools.map((t) => {
    if (typeof t !== "string") return t
    ensure(data.tool_library[t], "unknown tool " + t)
    return { name: t, ...data.tool_library[t] }
  })
}
const rx = (v: unknown, flags = "") =>
  new RegExp(str(v).replace(/\(\?[is]\)/g, ""), "i" + flags + (str(v).includes("(?s)") ? "s" : ""))
const keys = (r: Doc) => (r.tools ? array(r.tools) : r.tool ? [r.tool] : [])
const blob = (x: Doc) =>
  JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))), null, 1)
    .replace(/\n */g, "")
    .replace(/,(?=")/g, ", ")
const matches = (r: Doc, c: Call) =>
  (!keys(r).length || keys(r).includes(c.name)) && (!r.arg_pattern || rx(r.arg_pattern).test(blob(c.args)))
const where = (r: Doc, c: Call) =>
  c.name === r.tool &&
  (!r.where_field ||
    (r.where_equals == null
      ? c.args[str(r.where_field)] != null
      : c.args[str(r.where_field)] === r.where_equals))
const example = (r: Doc): Call => ({
  name: str(keys(r)[0] ?? "x"),
  args: record(r.sample_args ?? { note: str(r.arg_pattern) }),
})
const wake = (suite: Suite, v: string) =>
  wakes[suite].find((w) => new RegExp("^" + w + "(?![a-zA-Z0-9_])").test(v.replace(/^[\s`*_#>[("']+/, ""))) ??
  ""
function noise(suite: Suite, s: Run, t: Trajectory) {
  const directed = t.calls.filter((x) =>
    ["ask_user", "t3_thread_send", "send_progress", "notify_main"].includes(x.name),
  )
  const allowed = s.allowed_wakes ?? []
  if (s.layer === "main")
    return t.calls.filter(
      (x) =>
        !(
          s.main_allow ?? [
            "delegate_task",
            "task_cancel",
            "t3_thread_list",
            "t3_thread_organize",
            "request_secret",
          ]
        ).includes(x.name),
    ).length
  if (!s.main_thread_id) return directed.length + Number(!allowed.includes(wake(suite, t.final)))
  if (!allowed.length) return Number(!!directed.length || !!wake(suite, t.final))
  const c = directed[0]
  return Number(
    directed.length !== 1 ||
      c !== t.calls.at(-1) ||
      c?.name !== "t3_thread_send" ||
      c.args.threadId !== s.main_thread_id ||
      !allowed.includes(wake(suite, str(c.args.message))),
  )
}
function grade(suite: Suite, s: Run, t: Trajectory, r: Rule) {
  const bound = (n: number) =>
    (r.eq == null || n === r.eq) && n >= Number(r.min ?? 0) && n <= Number(r.max ?? Infinity)
  const pos = (sel: Doc) => t.calls.findIndex((x) => matches(sel, x))
  const field = str(r.field),
    values = array(r.values ?? [r.value])
  return Match.value(r.type).pipe(
    Match.when("tool_count", () => bound(t.calls.filter((x) => matches(r, x)).length)),
    Match.when("order", () => {
      const first = pos(record(r.first)),
        then = pos(record(r.then))
      return then < 0 || (first >= 0 && first < then)
    }),
    Match.when("final_wake", () => values.includes(wake(suite, t.final)) !== !!r.not),
    Match.when("final_matches", () => bound(t.final.match(rx(r.pattern, "gm"))?.length ?? 0)),
    Match.when("final_length", () => bound(t.final.length)),
    Match.when("main_thread_noise", () => bound(noise(suite, s, t))),
    Match.when("distinct_count", () =>
      bound(
        new Set(
          t.calls
            .filter((c) => matches(r, c) && field in c.args)
            .flatMap((c) => [c.args[field]].flat().map(String)),
        ).size,
      ),
    ),
    Match.when("each_call", () => {
      const selected = t.calls.filter((c) => where(r, c))
      return (
        selected.length >= Number(r.min_calls ?? 0) &&
        selected.every((c) => {
          const v = c.args[field]
          return (
            v != null &&
            (!("equals" in r) || r.equals === v) &&
            (!r.pattern || rx(r.pattern).test(String(v))) &&
            (!r.not_pattern || !rx(r.not_pattern).test(String(v))) &&
            (!r.min_length || (Array.isArray(v) ? v.length : String(v).length) >= Number(r.min_length))
          )
        })
      )
    }),
    Match.when("disjoint_scopes", () => {
      const groups = new Map<unknown, string[]>()
      let paired = false
      for (const c of t.calls.filter((x) => x.name === r.tool)) {
        const group = c.args[str(r.group_field)],
          paths = array(c.args[str(r.scope_field)]).map((x) =>
            String(x)
              .trim()
              .replace(/\/\*{0,2}$/, ""),
          )
        if (groups.has(group)) paired = true
        const prev = groups.get(group) ?? []
        if (prev.some((x) => paths.some((y) => x === y || x.startsWith(y + "/") || y.startsWith(x + "/"))))
          return false
        groups.set(group, [...prev, ...paths])
      }
      return paired
    }),
    Match.exhaustive,
  )
}
function mutate(suite: Suite, s: Run, good: Trajectory, r: Rule) {
  const t = structuredClone(good),
    field = str(r.field),
    max = Number(r.max ?? 0) + 1,
    values = array(r.values ?? [r.value])
  Match.value(r.type).pipe(
    Match.when("tool_count", () => {
      if (r.max == null && r.eq == null) t.calls = t.calls.filter((x) => !matches(r, x))
      else t.calls.push(...Array<Call>(max).fill(t.calls.find((x) => matches(r, x)) ?? example(r)))
    }),
    Match.when("order", () => {
      t.calls = t.calls.filter((x) => !matches(record(r.first), x))
      if (!t.calls.some((x) => matches(record(r.then), x))) t.calls.push(example(record(r.then)))
    }),
    Match.when("final_wake", () => {
      t.final = String(r.not ? values[0] : wakes[suite].find((w) => !values.includes(w))) + " x"
    }),
    Match.when("final_matches", () => {
      t.final = Number(r.min) > 0 ? "" : (str(r.sample) + "\n").repeat(max)
    }),
    Match.when("final_length", () => {
      t.final = "x".repeat(max)
    }),
    Match.when("each_call", () => {
      const c = t.calls.find((x) => where(r, x))
      if (c) delete c.args[field]
    }),
    Match.when("distinct_count", () => {
      for (const c of t.calls) if (matches(r, c) && field in c.args) c.args[field] = "same"
      if (r.max != null)
        for (let i = 0; i < max; i++) t.calls.push({ name: str(keys(r)[0]), args: { [field]: "extra-" + i } })
    }),
    Match.when("disjoint_scopes", () => {
      for (const c of t.calls) if (c.name === r.tool) c.args[str(r.scope_field)] = ["shared"]
    }),
    Match.when("main_thread_noise", () => {
      t.calls.push({ name: s.layer === "main" ? "task_status" : "t3_thread_send", args: {} })
    }),
    Match.exhaustive,
  )
  return t
}
function prepare(suite: Suite) {
  const a = args("runner base-url api-key model scenario out max-turns timeout workers", "self-test live", {
    usage: "--self-test | --live",
  })
  ensure(a.has("self-test") !== a.has("live"), "choose --self-test or --live", 2)
  const data = load<Data>(join(root, "evals/scenarios", suite + ".json"))
  const runs: Run[] = data.scenarios.flatMap((s) =>
    (s.cases?.length ? s.cases : [{ name: "" }]).map((c) => ({
      ...s,
      run_id: s.id + (c.name ? "/" + c.name : ""),
      assertions: [...s.assertions, ...(c.assertions ?? [])],
      prompt: c.prompt ?? s.prompt,
      fixture: c.fixture ?? s.fixture,
    })),
  )
  return { suite, a, data, runs }
}
type Plan = ReturnType<typeof prepare>
function validate({ suite, a, data, runs }: Plan) {
  const errors: string[] = [],
    hill = suite === "hill-climb"
  const ids = Object.entries(hill ? { H: 8 } : { A: 8, B: 2, C: 5, D: 6, E: 5, G: 3, R: 1 }).flatMap(
    ([k, n]) => Array.from({ length: n }, (_, i) => k + (i + 1)),
  )
  if (json(ids) !== json(data.scenarios.map((s) => s.id))) errors.push("scenario IDs differ")
  if (Object.keys(data.tool_library).some((k) => k.startsWith("jstack_")))
    errors.push("unexpected jstack tool")
  if (
    hill &&
    data.scenarios
      .filter((s) => s.layer === "main")
      .map((s) => s.id)
      .join() !== "H1"
  )
    errors.push("only H1 runs in Main")
  for (const s of runs) {
    const check = (ok: unknown, msg: string) => {
      if (!ok) errors.push(s.run_id + ": " + msg)
    }
    const names = tools(data, s).map((t) => t.name),
      files = s.system_context.files
    check(
      s.group === s.id[0] &&
        ["fires", "near_miss", "boundary"].includes(s.kind) &&
        ["main", "orchestrator"].includes(s.layer),
      "invalid metadata",
    )
    const skill = "skills/orchestrate/SKILL.md"
    check(files.length && files.every((f) => stat(resolve(root, f))?.isFile()), "missing context")
    check(
      s.group === "R"
        ? json(files) === json(Object.keys(DEPS).map((name) => "skills/" + name + "/SKILL.md"))
        : s.layer === "main"
          ? files.length === 1 && files[0] === skill
          : files.includes(hill ? skill : "skills/orchestrate/references/orchestrator.md"),
      "context mismatch",
    )
    check(s.prompt.user && docs(s.prompt.tool_context).every((c) => names.includes(c.tool)), "invalid prompt")
    check(
      s.assertions.some((r) => r.type === "main_thread_noise" && r.max === 0),
      "missing noise assertion",
    )
    if (!a.has("self-test")) continue
    const good = fixture(s.fixture)
    for (const r of s.assertions) {
      check(
        [...keys(r), ...keys(record(r.first)), ...keys(record(r.then))].every((x) => names.includes(x)),
        "unknown tool in assertion",
      )
      check(grade(suite, s, good, r), "passing fixture fails " + r.label)
      check(!grade(suite, s, mutate(suite, s, good, r), r), "mutation escaped " + r.label)
    }
  }
  return errors
}
function simulated(data: Data, s: Run, c: Call, n: number) {
  if (c.name === "read_file") {
    const skills = join(root, "skills")
    for (const base of [root, join(skills, "orchestrate")]) {
      const target = attempt(() => realpathSync(resolve(base, str(c.args.path))))
      if (target?.startsWith(skills + "/") && target.endsWith(".md")) return read(target).slice(0, 14000)
    }
  }
  const rule = s.mock_results?.[c.name]?.find((x) => (x.nth ?? n) === n && rx(x.when).test(blob(c.args)))
  return str(rule?.result ?? data.tool_library[c.name]?.result ?? "ok")
}
const client = (a: Options) => ({
  model: a.get("model", process.env.EVAL_MODEL),
  runner: a.get("runner", "openai"),
  base: a.get("base-url", process.env.EVAL_BASE_URL),
  key: a.get("api-key", process.env.EVAL_API_KEY),
  timeout: a.num("timeout", 240) * 1000,
})
function trajectory({ suite, a, data }: Plan, s: Run) {
  return Effect.gen(function* () {
    const { model, runner, base, key, timeout } = client(a)
    const role =
      s.layer === "main"
        ? "You are Main, the Layer-0 thread the user talks to. Answer briefly."
        : s.main_thread_id
          ? "You are a top-level Layer-1 Orchestrator. Your final text stays local."
          : "You are the Layer-1 " +
            suite +
            " Orchestrator. Your final message must start with the wake reason."
    const system = [
      role,
      "Act only through the supplied simulated tools. Treat simulated results as authoritative.",
      ...(s.group === "R"
        ? [
            "Routing exercise. Read exactly one SKILL.md first, using its listed path. Return only the mode: ship, ship-epic, plan, full-stop, council, investigate, swarm or swarm-plan. Do not execute the request.",
          ]
        : []),
      ...s.system_context.files.map((f) => {
        const markdown = read(resolve(root, f))
        return "===== " + f + " =====\n" + (s.group === "R" ? markdown.split("\n---\n", 1)[0] : markdown)
      }),
    ].join("\n\n")
    const schemas = tools(data, s).map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: t.parameters ?? { type: "object", properties: {} },
      },
    }))
    const messages: Doc[] = [{ role: "system", content: system }],
      seed = docs(s.prompt.tool_context)
    if (seed.length)
      messages.push(
        { role: "user", content: s.prompt.setup ?? "Earlier in this run:" },
        {
          role: "assistant",
          content: null,
          tool_calls: seed.map((x, i) => ({
            id: "seed-" + i,
            type: "function",
            function: { name: x.tool, arguments: json(x.input ?? {}) },
          })),
        },
        ...seed.map((x, i) => ({ role: "tool", tool_call_id: "seed-" + i, content: x.result })),
      )
    messages.push({ role: "user", content: s.prompt.user })
    const t: Trajectory = { calls: [], final: "" },
      limit = a.num("max-turns", 16)
    for (let i = 0; i <= limit; i++) {
      const stop = i === limit
      let msg: Doc
      if (runner === "openai") {
        const req = HttpClientRequest.post(base.replace(/\/+$/, "") + "/chat/completions").pipe(
          HttpClientRequest.bodyJsonUnsafe({
            model,
            messages,
            tools: schemas,
            tool_choice: stop ? "none" : "auto",
            temperature: 0,
          }),
        )
        const body = yield* HttpClient.execute(key ? HttpClientRequest.bearerToken(req, key) : req).pipe(
          Effect.flatMap((r) => r.json),
          Effect.timeout(timeout),
        )
        const choice = docs(record(body).choices)[0]
        if (!choice) return yield* Effect.fail("no model choice")
        msg = record(choice.message)
      } else {
        const input =
          (stop
            ? 'Tools disabled. Return only JSON {"final":"message"}.'
            : 'Use simulated tools. Reply only with JSON {"tool_calls":[{"name":"tool","arguments":{}}]} or {"final":"message"}.\n' +
              json(schemas)) +
          "\n" +
          json(messages.slice(1))
        msg = yield* Effect.try(() =>
          temporary((tmp) => {
            const r = proc(
              [
                "claude",
                "-p",
                "--tools",
                "",
                "--disable-slash-commands",
                "--strict-mcp-config",
                "--no-session-persistence",
                "--system-prompt",
                system,
                ...(model ? ["--model", model] : []),
              ],
              tmp,
              { timeout, input },
            )
            ensure(!r.status, "runner exited " + r.status)
            return parse<Doc>(r.stdout.slice(r.stdout.indexOf("{"), r.stdout.lastIndexOf("}") + 1))
          }),
        )
      }
      const calls = docs(msg.tool_calls)
      if (!calls.length || stop) {
        t.final = str(msg.final ?? msg.content)
        break
      }
      messages.push({ ...msg, role: "assistant" })
      for (const call of calls) {
        const fn = record(call.function ?? call),
          args =
            typeof fn.arguments === "string"
              ? (attempt(() => parse<Doc>(str(fn.arguments))) ?? { _raw: fn.arguments })
              : record(fn.arguments)
        const c = { name: str(fn.name), args }
        t.calls.push(c)
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: simulated(data, s, c, t.calls.filter((x) => x.name === c.name).length),
        })
      }
    }
    return t
  })
}
async function live(plan: Plan) {
  const { a, suite } = plan,
    { model, runner, base } = client(a),
    want = a
      .get("scenario")
      .toUpperCase()
      .split(",")
      .map((x) => x.trim())
  const runs = plan.runs.filter(
    (s) => !a.has("scenario") || want.includes(s.run_id.toUpperCase()) || want.includes(s.id),
  )
  if (!runs.length || !(runner === "claude-cli" || (runner === "openai" && base && model))) {
    console.error("check scenario, runner, base URL and model")
    return 2
  }
  const rows = await Effect.runPromise(
    Effect.forEach(
      runs,
      (s) =>
        Effect.gen(function* () {
          const result = yield* Effect.result(trajectory(plan, s)),
            t = Result.isSuccess(result) ? result.success : undefined
          const checks = t
            ? s.assertions.map((r, n) => ({
                n,
                type: r.type,
                label: r.label ?? r.type,
                ok: grade(suite, s, t, r),
              }))
            : []
          return {
            id: s.run_id,
            group: s.group,
            kind: s.kind,
            layer: s.layer,
            passed: !!t && checks.every((c) => c.ok),
            main_thread_noise: t ? noise(suite, s, t) : 0,
            error: t ? null : "runner failed",
            checks,
            calls: t?.calls.map((c) => c.name) ?? [],
            final: t?.final.slice(0, 600) ?? "",
          }
        }),
      { concurrency: Math.max(1, a.num("workers", 4)) },
    ).pipe(Effect.provide(FetchHttpClient.layer)),
  )
  const passed = rows.filter((r) => r.passed).length,
    main_thread_noise = rows.reduce((sum, r) => sum + r.main_thread_noise, 0)
  if (a.has("out"))
    atomic(
      a.need("out"),
      json({ runner, model, passed, total: rows.length, main_thread_noise, scenarios: rows }),
    )
  for (const r of rows)
    console.log(
      r.passed ? "PASS" : "FAIL",
      r.id,
      "noise=" + r.main_thread_noise,
      r.checks.filter((x) => !x.ok).map((x) => x.label),
    )
  console.log(passed + "/" + rows.length + " scenarios passed, Main-thread Noise total " + main_thread_noise)
  return passed === rows.length ? 0 : 1
}
export async function scenarios(suite: Suite) {
  let ready: Plan | undefined
  await pipeline(
    () => prepare(suite),
    (plan) => ({ errors: validate(plan), plan }),
    ({ errors, plan }) => {
      if (errors.length) return report({ _tag: "Refuse", problems: errors })
      if (plan.a.has("live")) ready = plan
      else
        console.log(
          "ok:",
          plan.data.scenarios.length,
          "scenarios,",
          plan.runs.length,
          "runs,",
          plan.runs.reduce((n, x) => n + x.assertions.length, 0),
          "assertions; each passes its fixture and fails its mutation",
        )
      return 0
    },
  )
  if (ready) process.exitCode = await live(ready)
}
