import { extname, join, resolve } from "node:path"
import {
  args,
  atomic,
  attempt,
  ensure,
  exec,
  json,
  load,
  output,
  proc,
  read,
  report,
  run,
  stat,
} from "../cli.mts"
import { tests } from "../budget.mts"
import { walk, ignore, lex, syntax, sourceCandidate } from "../metrics.mts"
const schema = "jstack.distill/1",
  defaultFile = ".distill/baseline.json"
const fields = ["source_loc", "branches", "files", "tiny_files", "slop_signals"] as const
const titles = [
  "Source LOC",
  "Branches",
  "Source files",
  "Tiny files (<= 25 LOC)",
  "Type-escape / slop signals",
]
function metric(path: string, tokens: NonNullable<ReturnType<typeof lex>>) {
  const { lang, code, violations, suppressions } = tokens
  const patterns = syntax[lang]!
  return {
    path,
    lang,
    loc: code.split("\n").filter((x) => x.trim()).length,
    branches: code.match(patterns[0]!)?.length ?? 0,
    slop_signals: violations.length + (code.match(patterns[1]!)?.length ?? 0) + suppressions,
  }
}
function measure(repo: string, paths: string[], include_tests: boolean, top: number) {
  const git = proc(["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], repo)
  const names = git.status ? walk(repo, ignore) : git.stdout.split("\0").filter(Boolean)
  const rows: ReturnType<typeof metric>[] = []
  for (const path of names) {
    if (path.split("/").some((x) => ignore.has(x)) || (!include_tests && tests.test(path))) continue
    if (
      paths.length &&
      !paths.some((p) => p === "." || path === p || path.startsWith(p.replace(/\/$/, "") + "/"))
    )
      continue
    const ext = extname(path).toLowerCase(),
      file = join(repo, path)
    if (!sourceCandidate(ext) || !stat(file)?.isFile()) continue
    const tokens = lex(read(file), ext)
    if (tokens) rows.push(metric(path, tokens))
  }
  const sum = (k: "loc" | "branches" | "slop_signals") => rows.reduce((s, r) => s + r[k], 0)
  return {
    schema,
    head: attempt(() => exec(["git", "rev-parse", "HEAD"], repo)) ?? null,
    paths,
    include_tests,
    files: rows.length,
    tiny_files: rows.filter((x) => x.loc > 0 && x.loc <= 25).length,
    source_loc: sum("loc"),
    branches: sum("branches"),
    slop_signals: sum("slop_signals"),
    hotspots: rows
      .sort((x, y) => y.branches - x.branches || y.loc - x.loc || y.path.localeCompare(x.path))
      .slice(0, top),
  }
}
run(() => {
  const a = args("repo baseline out top", "paths json include-tests markdown fail-on-shell-game help")
  const [cmd, ...scope] = a.pos,
    repo = resolve(a.get("repo", "."))
  if (a.has("help")) {
    console.log("baseline | report | compare | self-test")
    return
  }
  if (cmd === "self-test") {
    const tokens = lex("#!/usr/bin/env node\n// if\nconst x = /can't/;\nif (a && b) return 'if'", "")
    ensure(tokens, "missed extensionless script")
    const sample = metric("bin/tool", tokens)
    ensure(sample.branches === 2 && sample.loc === 2 && sample.slop_signals === 1, "incorrect script metrics")
    console.log("self-test: ok")
    return
  }
  ensure(stat(repo)?.isDirectory(), "repo must be a directory", 2)
  const before =
    cmd === "compare"
      ? load<ReturnType<typeof measure>>(resolve(repo, a.get("baseline", defaultFile)))
      : undefined
  if (before)
    ensure(
      before.schema === schema && fields.every((k) => Number.isInteger(before[k])),
      "invalid baseline",
      2,
    )
  const paths = a.has("paths") ? scope : (before?.paths ?? [])
  const data = measure(repo, paths, a.has("include-tests") || !!before?.include_tests, a.num("top", 10))
  if (!before) {
    ensure(cmd === "report" || cmd === "baseline", "invalid command", 2)
    if (cmd === "baseline") {
      const out = resolve(repo, a.get("out", defaultFile))
      atomic(out, json(data))
      console.log("wrote", out)
    }
    if (a.has("json")) output(data)
    else
      console.log(
        [
          ...fields.map((k, i) => titles[i] + ": " + data[k]),
          ...data.hotspots.map((x) => x.path + " " + x.branches + " branches, " + x.loc + " LOC"),
        ].join("\n"),
      )
    return
  }
  const warnings: string[] = []
  if (data.branches > before.branches) warnings.push("branches grew")
  else if (
    (data.files > before.files || data.tiny_files - before.tiny_files >= 3) &&
    (!before.branches || data.branches > before.branches * 0.85)
  )
    warnings.push("shell-game risk: more files without reducing branches")
  if (data.slop_signals > before.slop_signals) warnings.push("slop_signals grew")
  const signed = (n: number) => (n >= 0 ? "+" + n : String(n))
  const metrics = Object.fromEntries(
    fields.map((k) => {
      const b = before[k],
        after = data[k],
        delta = after - b
      const change = !b
        ? after
          ? signed(after)
          : "0%"
        : (delta >= 0 ? "+" : "") +
          ((100 * delta) / b).toFixed(1) +
          "%" +
          (delta < 0 && after ? " (" + (b / after).toFixed(2) + "x smaller)" : "")
      return [k, { before: b, after, delta, change }]
    }),
  )
  if (a.has("json"))
    output({
      schema,
      before_head: before.head,
      after_head: data.head,
      paths,
      metrics,
      warnings,
      shell_game_detected: !!warnings.length,
      problems: a.has("fail-on-shell-game") ? warnings : [],
    })
  else
    console.log(
      [
        "### Distill metrics (`" + (paths.join(", ") || ".") + "`)",
        "",
        "| Metric | Before | After | Delta | Change |",
        "| --- | ---: | ---: | ---: | --- |",
        ...fields.map((k, i) => {
          const row = metrics[k]!
          return `| ${titles[i]} | ${row.before} | ${row.after} | ${signed(row.delta)} | ${row.change} |`
        }),
        ...warnings.map((s) => "- **Warning:** " + s),
      ].join("\n"),
    )
  return report(
    warnings.length && a.has("fail-on-shell-game")
      ? { _tag: "Refuse", problems: warnings }
      : { _tag: "Pass", message: "" },
  )
})
