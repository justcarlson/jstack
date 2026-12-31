import { check } from "tla-ts"
import { spawnSync } from "node:child_process"
import { atomic, json, load, parse, read, ensure, attempt, type Doc } from "../src/cli.mts"

type Case = ({ config: string; spec?: never } | { spec: string; config?: never }) & {
  min_states?: number
  name?: string
  guard?: string
  invariant?: string
  expected_invariant?: string
}
const manifest = load<Record<string, Case[]>>("spec/spec-lock.json")
const modulePath = (config: string) => config.replace(/(\.Safe|\.?Weak|\.?Live)?\.cfg$/, ".tla")
async function model(c: Case) {
  const path = c.spec ?? modulePath(c.config)
  let source = read(path)
  const guard_occurrences = c.guard ? source.split(c.guard).length - 1 : undefined
  const configPath =
    c.config ?? manifest.safety?.find((s) => s.config && modulePath(s.config) === path)?.config
  ensure(configPath, "missing safety configuration for " + path)
  const config = read(configPath)
  if (c.guard) source = source.replace(c.guard, "IF FALSE THEN")
  const result = await check({ source, config, workers: 1, livenessCheck: "final" })
  const distinct_states = result.distinctStates,
    queue_empty = result.queuedStates === 0
  const trace = result.violation?.trace.map((s) => s.action) ?? []
  const status =
    result.status === "success" && queue_empty && distinct_states >= (c.min_states ?? 1)
      ? "checked"
      : result.status === "invariant-violation" && trace.length
        ? "counterexample"
        : "not-checked"
  return {
    status,
    queue_empty,
    distinct_states,
    guard_occurrences,
    violated_invariant: result.violation?.name,
    trace_len: trace.length,
    trace,
    reason: status === "not-checked" ? result.status : undefined,
  }
}
if (process.argv[2] === "--case") console.log(json(await model(parse<Case>(process.argv[3]!))))
else {
  const report: Record<string, Doc[]> = {}
  for (const [kind, cases] of Object.entries(manifest)) {
    report[kind] = cases.map((c) => {
      const child = spawnSync(process.execPath, [import.meta.filename, "--case", json(c)], {
        encoding: "utf8",
        timeout: 15000,
      })
      const result = child.status === 0 ? attempt(() => parse<Doc>(child.stdout)) : undefined
      return {
        ...c,
        expected_invariant: c.invariant ?? c.expected_invariant,
        ...(result ?? { status: "not-checked", reason: child.stderr || "checker timeout or invalid report" }),
      }
    })
  }
  atomic("spec-report.json", json(report))
  for (const [kind, rows] of Object.entries(report))
    for (const r of rows) {
      console.log(kind, r.name ?? r.config, r.status, r.distinct_states, r.violated_invariant ?? "")
      ensure(
        kind === "weaker" || kind === "flips"
          ? r.status === "counterexample" &&
              r.violated_invariant === r.expected_invariant &&
              (kind !== "flips" || r.guard_occurrences === 1)
          : r.status === "checked",
        json(r),
      )
    }
}
