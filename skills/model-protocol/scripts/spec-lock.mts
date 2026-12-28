import { join, resolve, basename, posix } from "node:path"
import { existsSync } from "node:fs"
import { args, exec, ensure, read, parse, load, str, docs, report, type Doc } from "../../../src/cli.mts"
import { pipeline } from "../../../src/pipeline.mts"

const groups = ["safety", "liveness", "weaker", "flips"] as const
type Group = (typeof groups)[number]
function index(doc: Doc, key: Group) {
  const rows = doc[key] ?? []
  ensure(Array.isArray(rows), key + " must be a list", 2)
  const map = new Map<string, Doc>()
  for (const row of docs(rows)) {
    const name = str(key === "flips" ? row.name : row.config).trim()
    ensure(name && !map.has(name), "missing or duplicate " + key + " entry " + name)
    map.set(name, row)
  }
  return map
}
function cfg(text: string) {
  let clean = "",
    depth = 0
  for (let i = 0; i < text.length; i++) {
    const pair = text.slice(i, i + 2)
    if (pair === "(*") {
      depth++
      i++
    } else if (depth && pair === "*)") {
      depth--
      i++
      clean += " "
    } else if (!depth && pair === "\\*") {
      while (i < text.length && text[i] !== "\n") i++
      clean += " "
    } else if (!depth) clean += text[i]
  }
  const keys = new Set<string>()
  let section = ""
  for (const word of clean.split(/\s+/)) {
    if (
      /^(SPECIFICATION|INIT|NEXT|CONSTANTS?|INVARIANTS?|PROPERT(Y|IES)|SYMMETRY|CONSTRAINTS?|ACTION_CONSTRAINTS?|VIEW|CHECK_DEADLOCK|ALIAS|POSTCONDITION|OVERRIDE)$/.test(
        word,
      )
    )
      section = word
    else if (/^[a-z_]\w*$/i.test(word)) {
      if (section.startsWith("INVARIANT")) keys.add("INVARIANT " + word)
      if (section.startsWith("PROPERT")) keys.add("PROPERTY " + word)
      if (section === "CHECK_DEADLOCK" && word === "FALSE") keys.add("disabled")
    }
  }
  return keys
}
const floor = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0)
function compare(doc: Doc, required: Doc[], mode: "lock" | "report", strict: boolean) {
  const problems: string[] = []
  let count = 0
  for (const group of groups) {
    const seen = index(doc, group)
    count += seen.size
    for (const base of required) {
      for (const [key, row] of index(base, group)) {
        const item = seen.get(key)
        if (!item) {
          problems.push("missing required " + group + " " + key)
          continue
        }
        const expected = group === "flips" ? row.invariant : row.expected_invariant
        if (
          group === "safety" &&
          (mode === "lock" ? floor(item.min_states ?? 1) : floor(item.distinct_states)) <
            Math.max(1, floor(row.min_states))
        )
          problems.push(key + " below min_states")
        if (
          expected &&
          (mode === "lock"
            ? group === "flips"
              ? item.invariant
              : item.expected_invariant
            : item.violated_invariant) !== expected
        )
          problems.push(key + " expected " + expected)
      }
    }
    if (mode === "lock") continue
    for (const [key, r] of seen) {
      if (group === "weaker" || group === "flips") {
        if (
          r.status !== "counterexample" ||
          !str(r.expected_invariant).trim() ||
          r.expected_invariant !== r.violated_invariant ||
          !floor(r.trace_len) ||
          (group === "flips" && r.guard_occurrences !== 1)
        )
          problems.push(key + " requires named counterexample with trace and unique guard")
      } else if (
        r.status !== "checked" ||
        r.queue_empty !== true ||
        floor(r.distinct_states) < Math.max(1, floor(r.min_states))
      ) {
        if (
          group === "liveness" &&
          !strict &&
          ["checked", "notChecked", "not-checked"].includes(str(r.status))
        )
          console.log("::warning::not-checked: " + key)
        else problems.push(key + " incomplete or failed " + group + " search")
      }
    }
  }
  if (mode === "report" && !count) problems.push("empty report")
  return problems
}
function normalizeRel(raw: string, label: string) {
  const slashed = posix.normalize(raw.replace(/\\/g, "/"))
  ensure(
    !slashed.startsWith("/") && slashed !== ".." && !slashed.startsWith("../"),
    "invalid " + label + ": " + raw,
    2,
  )
  const norm = slashed.replace(/^\.\//, "").replace(/\/+$/, "")
  return norm === "." ? "" : norm
}
function evaluate(a: ReturnType<typeof args>) {
  const [cmd, file] = a.pos
  if (cmd === "self-test") {
    const row = { config: "x", status: "checked", queue_empty: true, distinct_states: 4 }
    ensure(!compare({ safety: [row] }, [], "report", true).length, "complete search refused")
    for (const patch of [{ queue_empty: false }, { distinct_states: 0 }, { status: "not-checked" }])
      ensure(compare({ safety: [{ ...row, ...patch }] }, [], "report", true).length, "bad search accepted")
    ensure(
      compare({ safety: [row] }, [{ safety: [{ config: "x", min_states: 5 }] }], "report", true).length,
      "floor",
    )
    ensure(!cfg("(* (* *) INVARIANT Fake *)").size, "comments")
    return []
  }
  const root = resolve(a.get("repo", ".")),
    dirs = a.all("spec-dir").map((d) => normalizeRel(d, "--spec-dir"))
  const allDirs = !dirs.length || dirs.includes("")
  const git = (...p: string[]) => exec(["git", ...p], root)
  const paths = (p: string) =>
    p.split("\0").filter((x) => x && (allDirs || dirs.some((d) => x.startsWith(d + "/"))))
  const ref = cmd === "lock" ? a.need("base") : a.get("base")
  const base = ref && git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")
  const old = base ? paths(git("ls-tree", "-rz", "--name-only", base)) : []
  const before = (path: string) => git("show", base + ":" + path)
  const manifest = (x: string) => basename(x) === "spec-lock.json"
  const problems: string[] = []
  if (cmd === "lock") {
    const manifestPath = a.has("manifest") ? normalizeRel(a.need("manifest"), "--manifest") : undefined
    if (manifestPath !== undefined) ensure(manifestPath, "invalid --manifest: " + a.get("manifest"), 2)
    for (const p of old) {
      const isManifest = manifestPath !== undefined ? p === manifestPath : manifest(p)
      if (!isManifest && !/\.(cfg|tla|qnt)$/.test(p)) continue
      const current = join(root, p)
      if (!existsSync(current)) {
        problems.push("deleted " + p)
        continue
      }
      if (isManifest) problems.push(...compare(load(current), [parse<Doc>(before(p))], "lock", true))
      if (p.endsWith(".cfg")) {
        const b = cfg(before(p)),
          h = cfg(read(current))
        for (const item of b) if (!h.has(item) && item !== "disabled") problems.push(p + " dropped " + item)
        if (h.has("disabled") && !b.has("disabled")) problems.push(p + " disabled CHECK_DEADLOCK")
      }
    }
    return problems
  }
  ensure(cmd === "check-report" && file, "expected lock | check-report FILE | self-test", 2)
  const required = a.has("manifest")
    ? [load(a.need("manifest"))]
    : [
        ...paths(git("ls-files", "-z", "--cached", "--others", "--exclude-standard"))
          .filter(manifest)
          .map((p) => load(join(root, p))),
        ...old.filter(manifest).map((p) => parse<Doc>(before(p))),
      ]
  return compare(parse<Doc>(read(file === "-" ? 0 : file)), required, "report", a.has("strict-liveness"))
}
await pipeline(
  () =>
    args("repo spec-dir base manifest", "strict-liveness", { usage: "lock | check-report FILE | self-test" }),
  evaluate,
  (problems) =>
    report(problems.length ? { _tag: "Refuse", problems } : { _tag: "Pass", message: "spec-lock ok" }),
)
