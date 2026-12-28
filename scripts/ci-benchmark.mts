import { resolve, join, basename } from "node:path"
import {
  args,
  read,
  load,
  attempt,
  list,
  ensure,
  record,
  output,
  run,
  report,
  type Doc,
} from "../src/cli.mts"
import { measure } from "../src/budget.mts"
type Marks = { baseline: number; floor: number; stretch: number }
const thresholds: Record<string, Marks> = {}
const labels: Record<string, string> = {}
for (const [id, label, baseline, floor, stretch] of [
  ["test_loc", "test lines", 20000, 8000, 3000],
  ["test_source_ratio", "test:source", 2, 1, 0.5],
  ["workflows", "workflows", 8, 3, 1],
  ["jobs", "jobs", 20, 4, 1],
  ["edited_triggers", "edited triggers", 3, 0, 0],
  ["push_triggers", "push triggers", 3, 1, 1],
  ["banned", "banned patterns", 40, 0, 0],
  ["median_seconds", "median CI s", 600, 180, 60],
] as const) {
  thresholds[id] = { baseline, floor, stretch }
  labels[id] = label
}
function facts(text: string) {
  const on: string[] = [],
    jobs: string[] = []
  let section = ""
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trimEnd()
    if (!line) continue
    if (/^\S/.test(line)) {
      const key = /^["']?([\w-]+)["']?\s*:(.*)$/.exec(line)
      section = key?.[1] ?? ""
      if (section === "on") on.push(key![2]!)
    } else if (section === "on") on.push(line)
    else if (section === "jobs") jobs.push(line)
  }
  const indent = (x: string[]) =>
    Math.min(...x.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length), 999)
  const events = on.join("\n")
  const pull = events.match(
    new RegExp(`\\bpull_request(?:_target)?\\b[^\\n]*(?:\\n[ \\t]{${indent(on) + 1},}[^\\n]*)*`),
  )
  return {
    pr: !!pull,
    edited: /\bedited\b/.test(pull?.[0] ?? ""),
    push:
      new RegExp(`^[ \\t]{${indent(on)}}push\\s*:|^\\s*-\\s*push\\s*$`, "m").test(events) ||
      /\bpush\b/.test(on[0] ?? ""),
    jobs: jobs.filter((l) => l.length - l.trimStart().length === indent(jobs) && /^\s*[\w-]+\s*:/.test(l))
      .length,
  }
}
function analyze(root: string, stats: Doc) {
  const repo = basename(root),
    m = measure(root, "regex"),
    folder = join(root, ".github/workflows")
  const flows = list(folder)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => facts(read(join(folder, f))))
  const lane = flows.some((f) => f.pr) ? "gate" : "local"
  const local =
    ["justfile", "Justfile", ".justfile", "Makefile"].some((f) =>
      /^check(?:[ \t][^:\n]*)?:/m.test(attempt(() => read(join(root, f))) ?? ""),
    ) || "check" in record(attempt(() => load(join(root, "package.json")).scripts))
  const metrics: Record<string, number> = {
    test_loc: m.test_loc,
    test_source_ratio: m.test_source_ratio,
    workflows: flows.length,
    jobs: flows.reduce((n, f) => n + f.jobs, 0),
    edited_triggers: flows.filter((f) => f.edited).length,
    push_triggers: flows.filter((f) => f.push).length,
    banned: Object.values(m.banned_regex).reduce((a, b) => a + b, 0),
  }
  const ci_stats = record(stats[repo])
  if (typeof ci_stats.median_seconds === "number") metrics.median_seconds = ci_stats.median_seconds
  const scores = Object.fromEntries(
    Object.entries(metrics).map(([k, n]) => [
      k,
      n <= thresholds[k]!.stretch ? "stretch" : n <= thresholds[k]!.floor ? "pass" : "fail",
    ]),
  )
  return {
    repo,
    metrics,
    scores,
    banned_detail: m.banned_regex,
    ci_stats,
    lane,
    safety_failures:
      lane === "local" && !local
        ? ["no pull_request workflow and no local check recipe: nothing gates a change"]
        : [],
  }
}
run(() => {
  const a = args("repos format thresholds ci-stats", "strict")
  for (const [k, v] of Object.entries(a.has("thresholds") ? load(a.need("thresholds")) : {})) {
    ensure(Object.hasOwn(thresholds, k), "unknown threshold " + k, 2)
    Object.assign(thresholds[k]!, record(v))
  }
  const stats = a.has("ci-stats") ? load(a.need("ci-stats")) : {}
  const repos = [a.need("repos"), ...a.pos].map((x) => analyze(resolve(x), stats))
  if (a.get("format") === "json") output({ thresholds, repos })
  else {
    const cols = Object.keys(labels).filter((k) => repos.some((r) => k in r.metrics))
    console.log(
      "### CI scorecard\n\n| Repo | Lane | " +
        cols.map((c) => labels[c]).join(" | ") +
        " | Safety |\n|" +
        " --- |".repeat(cols.length + 3),
    )
    for (const r of repos)
      console.log(
        "| " +
          [
            r.repo,
            r.lane,
            ...cols.map((k) => (k in r.metrics ? `${r.metrics[k]} (${r.scores[k]})` : "-")),
            r.safety_failures.join(", ") || "ok",
          ].join(" | ") +
          " |",
      )
    console.log(
      "\nMarks (lower is better): " +
        cols
          .map(
            (k) =>
              `${labels[k]} stretch ${thresholds[k]!.stretch} / floor ${thresholds[k]!.floor} / baseline ${thresholds[k]!.baseline}`,
          )
          .join("; "),
    )
  }
  return report(
    repos.some(
      (r) => r.safety_failures.length || (a.has("strict") && Object.values(r.scores).includes("fail")),
    )
      ? { _tag: "Refuse", problems: [] }
      : { _tag: "Pass", message: "" },
  )
})
