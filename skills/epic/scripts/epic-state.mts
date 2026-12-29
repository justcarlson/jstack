import { existsSync } from "node:fs"
import { Match } from "effect"
import {
  args,
  atomic,
  ensure,
  fail,
  load,
  json,
  output,
  run,
  read,
  now,
  sha,
  temporary,
  proc,
} from "../../../src/cli.mts"
import { locked } from "../../../src/lock.mts"

const schema = "jstack.epic/1"
type Status = "running" | "blocked" | "pending" | "merged"
type Task = {
  title: string
  globs: string[]
  issue: string
  brief_tokens: number
  status: Status
  worker: string
  branch: string
  pr: string
  head_sha: string
  proof_head_sha: string
  review_verdict: "PENDING" | "APPROVE" | "CHANGES" | "SKIP_LOW_RISK"
  merged_sha: string
  lease_id: string
  wave_gate: "" | "pass" | "fail" | "skip"
  gate_tree_sha: string
}
type Tasks = Record<string, Task>
type State = {
  schema: string
  epic_id: string
  goal: string
  plan_url: string
  created_at: string
  waves: Record<string, { tasks: Tasks }>
}
function normalize(raw: string) {
  const path = raw.trim().replaceAll("\\", "/")
  const parts = path.split("/").filter((p) => p && p !== ".")
  ensure(
    parts.length && !parts.includes("..") && !/^(\/|[a-z]:)/i.test(path),
    "glob must be a non-empty relative path without '..'",
  )
  return parts.join("/")
}
// Search the product of two glob automata. A star can advance either input.
function intersects(a: string[], b: string[], star: string, compatible: (x: string, y: string) => boolean) {
  const seen = new Set<string>(),
    pending = [[0, 0] as const] as (readonly [number, number])[]
  while (pending.length) {
    const [i, j] = pending.pop()!,
      key = i + "," + j
    if (seen.has(key)) continue
    seen.add(key)
    if (i === a.length && j === b.length) return true
    const x = a[i],
      y = b[j]
    if (x === star) {
      pending.push([i + 1, j])
      if (y) pending.push([i, j + 1])
    }
    if (y === star) {
      pending.push([i, j + 1])
      if (x) pending.push([i + 1, j])
    }
    if (x && y && x !== star && y !== star && compatible(x, y)) pending.push([i + 1, j + 1])
  }
  return false
}
function overlap(a: string, b: string) {
  const parts = (s: string) => (/[*?]/.test(s.split("/").at(-1)!) ? s.split("/") : [...s.split("/"), "**"])
  return intersects(parts(a), parts(b), "**", (x, y) =>
    intersects([...x], [...y], "*", (s, t) => s === t || s === "?" || t === "?"),
  )
}
function conflicts(globs: string[], others: Tasks) {
  return Object.entries(others).flatMap(([id, t]) =>
    globs.flatMap((g) => t.globs.filter((h) => overlap(g, h)).map((h) => `task ${id}: ${g} overlaps ${h}`)),
  )
}
function id(value: string) {
  ensure(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value), "invalid id " + value)
  return value
}
const fields =
  "status worker branch pr head-sha proof-head-sha review-verdict merged-sha lease-id wave-gate gate-tree-sha"
function ready(task: Task) {
  const problems: string[] = []
  if (task.status === "blocked") problems.push("status is blocked")
  if (!/^[0-9a-f]{40}$/.test(task.head_sha)) problems.push("no head_sha")
  else if (task.proof_head_sha !== task.head_sha)
    problems.push("proof head " + (task.proof_head_sha || "unset") + " is not head " + task.head_sha)
  if (!["APPROVE", "SKIP_LOW_RISK"].includes(task.review_verdict))
    problems.push("review verdict is " + task.review_verdict)
  if (task.wave_gate !== "pass") problems.push("wave_gate must pass")
  return problems
}
function selfTest() {
  ensure(
    overlap("src/**/test?.ts", "src/test1.ts") && !overlap("a/*", "b/**") && overlap("dir", "dir/file"),
    "scope check",
  )
  temporary((dir) => {
    const invoke = (...argv: string[]) =>
      proc(
        [
          process.execPath,
          import.meta.filename,
          ...(/\/jstack\.m?ts$|\/jstack\.mjs$/.test(import.meta.filename) ? ["wave", "checkpoint"] : []),
          ...argv,
        ],
        dir,
      )
    ensure(!invoke("init", "--goal", "demo").status && !invoke("add-wave", "--wave", "w").status, "init")
    const flags = ["--wave", "w", "--task", "t"]
    ensure(!invoke("add-task", ...flags, "--title", "demo", "--glob", "src/**").status, "task")
    ensure(
      invoke("add-task", "--wave", "w", "--task", "x", "--title", "x", "--glob", "src/t").status === 1,
      "overlap accepted",
    )
    ensure(
      !invoke(
        "checkpoint",
        ...flags,
        "--head-sha",
        "a".repeat(40),
        "--proof-head-sha",
        "a".repeat(40),
        "--review-verdict",
        "APPROVE",
        "--wave-gate",
        "pass",
      ).status && !invoke("check-ready", ...flags).status,
      "ready",
    )
    ensure(
      !invoke("checkpoint", ...flags, "--head-sha", "b".repeat(40), "--review-verdict", "APPROVE").status &&
        invoke("check-ready", ...flags).status === 1,
      "stale proof accepted",
    )
  })
  console.log("self-test: ok")
}
run(() => {
  const a = args(
    "state goal plan-url epic-id wave task glob title issue brief-file max-brief-tokens " + fields,
    "force json",
    { usage: "init | add-wave | add-task | checkpoint | status | check-ready | self-test" },
  )
  const [cmd] = a.pos,
    file = a.get("state", ".epic/state.json")
  if (cmd === "self-test") return selfTest()
  const current = () => {
    ensure(existsSync(file), "no state at " + file + "; run init first")
    const state = load<State>(file)
    ensure(state.schema === schema, "expected " + schema)
    return state
  }
  if (cmd === "status") {
    const state = current()
    if (a.has("json")) {
      output(state)
      return
    }
    console.log(state.epic_id + ": " + state.goal)
    for (const [name, { tasks }] of Object.entries(state.waves)) {
      console.log("wave " + name + ": " + Object.keys(tasks).length + " task(s)")
      for (const [key, t] of Object.entries(tasks))
        console.log(`  ${key} [${t.status}] ${t.review_verdict} ${t.pr || "-"} ${t.title}`)
    }
    return
  }
  if (cmd === "check-ready") {
    const wave = id(a.need("wave")),
      tasks = current().waves[wave]?.tasks
    ensure(tasks, "unknown wave")
    const ids = Object.keys(tasks),
      problems: string[] = []
    ensure(ids.length, "wave " + wave + " has no tasks")
    ids.forEach((key, i) =>
      problems.push(
        ...conflicts(tasks[key]!.globs, Object.fromEntries(ids.slice(i + 1).map((k) => [k, tasks[k]!]))),
      ),
    )
    for (const key of a.has("task") ? [id(a.need("task"))] : ids) {
      ensure(Object.hasOwn(tasks, key), "unknown task")
      problems.push(...ready(tasks[key]!).map((p) => key + ": " + p))
    }
    ensure(!problems.length, "not ready: wave " + wave + "\n" + problems.join("\n"))
    console.log("ready: wave", wave, a.get("task"))
    return
  }
  const op =
    cmd === "init" || cmd === "add-wave" || cmd === "add-task" || cmd === "checkpoint"
      ? cmd
      : fail("expected init, add-wave, add-task, checkpoint, status, check-ready or self-test", 2)
  locked(file + ".lock", () => {
    function update() {
      const state = current(),
        wave = id(a.need("wave"))
      if (op === "add-wave") {
        ensure(!Object.hasOwn(state.waves, wave), "wave already exists")
        state.waves[wave] = { tasks: {} }
        return state
      }
      const tasks = state.waves[wave]?.tasks,
        key = id(a.need("task"))
      ensure(tasks, "unknown wave " + wave)
      if (op === "add-task") {
        ensure(!Object.hasOwn(tasks, key), "task already exists")
        const globs = [...new Set(a.all("glob").map(normalize))].sort()
        ensure(globs.length, "required: --glob", 2)
        const clash = conflicts(globs, tasks)
        ensure(!clash.length, clash.join("\n"))
        const tokens = a.has("brief-file") ? Math.ceil([...read(a.need("brief-file"))].length / 4) : 0
        ensure(tokens < a.num("max-brief-tokens", 2500), "brief exceeds token cap")
        tasks[key] = {
          title: a.need("title"),
          globs,
          issue: a.get("issue"),
          brief_tokens: tokens,
          status: "pending",
          worker: "",
          branch: "",
          pr: "",
          head_sha: "",
          proof_head_sha: "",
          review_verdict: "PENDING",
          merged_sha: "",
          lease_id: "",
          wave_gate: "",
          gate_tree_sha: "",
        }
      } else {
        ensure(Object.hasOwn(tasks, key), "unknown task")
        const task = tasks[key]!
        if (a.has("head-sha") && a.get("head-sha") !== task.head_sha) {
          task.review_verdict = "PENDING"
          task.wave_gate = ""
          task.gate_tree_sha = ""
        }
        for (const [field, valid] of Object.entries({
          status: ["pending", "blocked", "running", "merged"],
          "wave-gate": ["pass", "skip", "fail"],
          "review-verdict": ["PENDING", "APPROVE", "CHANGES", "SKIP_LOW_RISK"],
        }))
          if (a.has(field)) ensure(valid.includes(a.get(field)), "invalid " + field, 2)
        for (const field of fields.split(" "))
          if (a.has(field)) {
            const value = a.get(field)
            ensure(!field.endsWith("sha") || /^[0-9a-f]{40}$/.test(value), "invalid hex SHA")
            Object.assign(task, { [field.replaceAll("-", "_")]: value })
          }
        if (task.status === "merged") ensure(!ready(task).length, "not ready: " + ready(task).join(", "))
      }
      return state
    }
    const state = Match.value(op).pipe(
      Match.when("init", () => {
        ensure(a.has("force") || !existsSync(file), "state exists; pass --force")
        const goal = a.need("goal")
        return {
          schema,
          goal,
          epic_id: id(a.get("epic-id", "epic-" + sha(goal).slice(0, 8))),
          plan_url: a.get("plan-url"),
          created_at: now(),
          waves: {},
        }
      }),
      Match.when("add-task", update),
      Match.when("add-wave", update),
      Match.when("checkpoint", update),
      Match.exhaustive,
    )
    atomic(file, json(state))
    console.log(op, state.epic_id, a.get("wave"), a.get("task"))
  })
}, 1)
