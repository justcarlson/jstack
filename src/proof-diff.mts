import { join, relative } from "node:path"
import { attempt, ensure, exec, proc, temporary, type Options } from "./cli.mts"
import { banned, tests } from "./budget.mts"

const skip = ".git .proof __pycache__ node_modules .venv venv dist build .pytest_cache".split(" ")
export function diffTools(repo: string, dir: string) {
  const git = (...args: string[]) => exec(["git", ...args], repo)
  const diff = (base: string, tree: string) =>
    git("diff", "-U0", "--no-ext-diff", "--no-color", "--no-renames", base, tree)
  function analyze(old: string, tree: string, check = false) {
    const files: Record<string, number[]> = Object.create(null),
      counts = new Map<string, number>(),
      failures: string[] = []
    let file = "",
      inHunk = false,
      net = 0,
      plus = 0,
      minus = 0
    for (const line of diff(old, tree).split("\n")) {
      if (line.startsWith("diff --git ")) {
        file = ""
        inHunk = false
      }
      if (line.startsWith("@@ ")) inHunk = true
      if (!inHunk) {
        const path = line.match(/^(?:--- a|\+\+\+ b)\/(.*)/)?.[1]?.trimEnd()
        if (path) file = path
        continue
      }
      if (!file || !/^[-+]/.test(line)) continue
      const added = line.startsWith("+"),
        test = tests.test(file)
      if (check && added) {
        const floor = line.match(banned.minimum_floor)?.[0].match(/\d+$/)
        if (floor && Number(floor[0]) > 1) failures.push("test bar: " + file + " count floor")
        if (test && banned.source_read.test(line))
          failures.push("test bar: " + file + " reads a repo source file")
      }
      if (test) {
        net += added ? 1 : -1
        continue
      }
      if (file.split("/").some((p) => skip.includes(p))) continue
      const key = file + "\0" + line,
        index = added ? 0 : 1
      const stats = (files[file] ??= [0, 0])
      stats[index] = stats[index]! + 1
      counts.set(key, (counts.get(key) ?? 0) + 1)
      if (added) plus++
      else minus++
    }
    return { files, counts, plus, minus, net, failures }
  }
  function snapshot(base_ref: string) {
    const merge_base = git("merge-base", "HEAD", base_ref)
    const tree = temporary((tmp) => {
      const top = git("rev-parse", "--show-toplevel"),
        rel = relative(top, dir)
      function index(...p: string[]) {
        const r = proc(["git", ...p], top, { env: { ...process.env, GIT_INDEX_FILE: join(tmp, "index") } })
        ensure(!r.status, r.stderr, 2)
        return r.stdout.trim()
      }
      index("read-tree", "HEAD")
      index(
        "add",
        "-A",
        "--",
        ":/",
        ...skip.map((x) => ":(top,exclude,glob)**/" + x + "/**"),
        ...(!rel || rel.startsWith("..") || !proc(["git", "check-ignore", "-q", rel], top).status
          ? []
          : [":(top,exclude)" + rel]),
      )
      return index("write-tree")
    })
    const stats = analyze(merge_base, tree)
    return { base_ref, merge_base, tree, stats }
  }
  function review(
    base: { base_ref: string; merge_base: string; tree: string },
    a: Options,
    justified: boolean,
    failures: string[],
    warnings: string[],
  ) {
    const b = analyze(base.merge_base, base.tree),
      c = snapshot(base.base_ref).stats
    let churn = 0
    for (const [key, n] of c.counts) churn += Math.max(0, n - (b.counts.get(key) ?? 0))
    const limit = a.num("max-review-churn", 15)
    if (!justified && churn > limit) {
      if (a.has("max-review-churn"))
        failures.push(
          "review churn " +
            churn +
            " LOC is over --max-review-churn " +
            limit +
            " with no review-growth justification",
        )
      else
        warnings.push(
          "review churn " + churn + " LOC exceeds default 15 LOC without review-growth justification",
        )
    }
    const signed = (n: number, sign: string) => (n < 0 ? (sign === "+" ? "-" : "+") : sign) + Math.abs(n)
    return `baseline +${b.plus}/-${b.minus} -> current +${c.plus}/-${c.minus} (delta ${signed(c.plus - b.plus, "+")}/${signed(c.minus - b.minus, "-")}, review churn ${churn} LOC)`
  }
  function mix(base: string) {
    const ref = [base, "origin/main", "main"].find((s) => s && attempt(() => git("merge-base", "HEAD", s)))
    if (!ref) return ""
    const groups = [
      { name: "app", c: "█", a: 0, d: 0 },
      { name: "tests", c: "▓", a: 0, d: 0 },
      { name: "docs", c: "░", a: 0, d: 0 },
    ]
    for (const row of git("diff", "--numstat", "--no-renames", ref + "...HEAD").split("\n")) {
      const [a, d, file] = row.split("\t")
      if (!file || a === "-") continue
      const g =
        groups[
          tests.test(file)
            ? 1
            : /(^|\/)docs?\/|\.(mdx?|rst|txt)$|(^|\/)(README|CHANGELOG|LICENSE)/i.test(file)
              ? 2
              : 0
        ]!
      g.a += Number(a)
      g.d += Number(d)
    }
    const total = groups.reduce((s, g) => s + g.a + g.d, 0)
    if (!total) return ""
    const pct = (g: (typeof groups)[number]) => ((g.a + g.d) * 100) / total
    return (
      "`" +
      groups.map((g) => g.c.repeat(Math.round(pct(g) / 5))).join("") +
      "` " +
      groups.map((g) => `${g.name} ${Math.round(pct(g))}% (+${g.a}/-${g.d})`).join(" · ")
    )
  }
  return { git, snapshot, review, mix, analyze }
}
