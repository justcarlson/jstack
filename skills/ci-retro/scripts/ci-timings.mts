import { args, docs, ensure, exec, parse, run, str, type Doc } from "../../../src/cli.mts"
import { Match } from "effect"
const setup =
  /^(run )?(set up job|complete job|post |actions\/checkout|checkout|actions\/setup-|setup|set up |install|npm (ci|install)|pnpm install|bun install|yarn( install)?$|uv sync|pip install|restore|cache|actions\/cache|initialize containers|stop containers)/i
const secs = (a: unknown, b: unknown) => Math.max(0, (Date.parse(str(b)) - Date.parse(str(a))) / 1000) || 0
const pct = (values: number[], q: number) =>
  Math.round(values.toSorted((a, b) => a - b)[Math.floor(q * values.length)] ?? 0)
const pair = (v: number[]) => pct(v, 0.5) + "/" + pct(v, 0.9)
const sum = (v: number[]) => v.reduce((a, b) => a + b, 0)
function add(map: Map<string, number[]>, key: string, n: number) {
  if (!map.has(key)) map.set(key, [])
  map.get(key)!.push(n)
}
function row(r: Doc, j: Doc, steps: Map<string, number[]>) {
  const queue = secs(j.created_at, j.started_at),
    times = { setup: 0, run_s: 0 }
  for (const step of docs(j.steps)) {
    const seconds = secs(step.started_at, step.completed_at)
    add(steps, [r.name, j.name, step.number, step.name].join("\0"), seconds)
    times[setup.test(str(step.name)) ? "setup" : "run_s"] += seconds
  }
  return {
    run: r.id,
    event: r.event,
    branch: r.head_branch,
    workflow: r.name,
    job: j.name,
    runner: j.runner_name ?? null,
    labels: j.labels ?? null,
    conclusion: j.conclusion ?? null,
    queue: Math.round(queue),
    setup: Math.round(times.setup),
    run_s: Math.round(times.run_s),
    total: Math.round(queue + secs(j.started_at, j.completed_at)),
  }
}
run(() => {
  const a = args("runs branch event", "steps json", { usage: "OWNER/REPO" }),
    repo = a.pos[0],
    limit = a.num("runs", 50)
  ensure(
    repo && Number.isInteger(limit) && limit > 0,
    "usage: ci-timings OWNER/REPO [--runs N] [--steps] [--json]",
    2,
  )
  const gh = (path: string) =>
    parse<Doc>(
      exec([
        "gh",
        "api",
        "-H",
        "Accept: application/vnd.github+json",
        "repos/" + repo + "/actions/runs" + path,
      ]),
    )
  const query = new URLSearchParams({ status: "completed", per_page: String(Math.min(100, limit)) })
  for (const k of ["branch", "event"]) if (a.has(k)) query.set(k, a.need(k))
  const runs = docs(gh("?" + query).workflow_runs).slice(0, limit)
  const steps = new Map<string, number[]>(),
    critical = new Map<string, number[]>()
  const rows = runs.flatMap((r) => {
    add(critical, str(r.name), secs(r.created_at, r.updated_at))
    return docs(gh("/" + r.id + "/jobs?per_page=100").jobs)
      .filter((j) => j.conclusion !== "skipped" && j.started_at)
      .map((j) => row(r, j, steps))
  })
  const mode: { readonly _tag: "Json" } | { readonly _tag: "Summary" } = a.has("json")
    ? { _tag: "Json" }
    : { _tag: "Summary" }
  Match.value(mode).pipe(
    Match.tag("Json", () => rows.forEach((r) => console.log(JSON.stringify(r)))),
    Match.tag("Summary", () => {
      console.log(
        `${repo}: ${runs.length} runs, ${rows.length} jobs\nworkflow / job   n   queue p50/p90   setup p50/p90   run p50/p90   fail`,
      )
      const groups = new Map<string, typeof rows>()
      for (const row of rows) {
        const key = row.workflow + " / " + row.job
        groups.set(key, [...(groups.get(key) ?? []), row])
      }
      const total = (items: typeof rows) => sum(items.map((r) => r.total))
      for (const [key, items] of [...groups].sort((a, b) => total(b[1]) - total(a[1])))
        console.log(
          key.slice(0, 48).padEnd(48),
          items.length,
          ...(["queue", "setup", "run_s"] as const).map((k) => pair(items.map((r) => r[k]))),
          items.filter((r) => r.conclusion !== "success").length,
        )
      if (a.has("steps")) {
        console.log("\nSteps (p50/p90 seconds, slowest first):")
        for (const [key, v] of [...steps].sort((a, b) => pct(b[1], 0.5) - pct(a[1], 0.5)))
          if (pct(v, 0.9) >= 2)
            console.log(
              pair(v),
              key
                .split("\0")
                .filter((_, i) => i !== 2)
                .join(" / "),
            )
      }
      console.log("\nWall clock per workflow run (what a PR waits for):")
      for (const [name, v] of [...critical].sort())
        console.log(
          `${name} p50 ${String(pct(v, 0.5)).padStart(5)}s  p90 ${String(pct(v, 0.9)).padStart(5)}s  mean ${Math.round(sum(v) / v.length)}s  n=${v.length}`,
        )
    }),
    Match.exhaustive,
  )
})
