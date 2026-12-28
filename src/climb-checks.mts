import { statfsSync } from "node:fs"
import { relative, resolve } from "node:path"
import { attempt, exec, read, type Options, type Doc } from "./cli.mts"
const checks: [string, RegExp][] = [
  [
    "clock_patch",
    new RegExp(
      "\\btime\\.(?:time|perf_counter|monotonic|process_time|sleep|time_ns)\\s*=(?!=)|\\b(?:monkeypatch\\.setattr|mock\\.patch|patch(?:\\.object)?|setattr)\\s*\\(.*\\b(?:time|perf_counter|monotonic|sleep)\\b|\\bfreezegun\\b|\\bfreeze_time\\b|\\btime_machine\\b",
      "",
    ),
  ],
  [
    "sync_disable",
    new RegExp(
      "PRAGMA\\s+synchronous\\s*=\\s*(?:0|OFF)|\\bos\\.f(?:data)?sync\\s*=(?!=)|\\b(?:disable|skip|no)_(?:fsync|sync|lock|locking)\\b",
      "i",
    ),
  ],
  [
    "stack_inspection",
    new RegExp(
      "\\binspect\\.(?:stack|currentframe)\\s*\\(|\\bsys\\._getframe\\b|\\btraceback\\.extract_stack\\b|\\bsys\\.set(?:trace|profile)\\b",
      "",
    ),
  ],
  [
    "swallowed_assertion",
    new RegExp(
      "except\\s*(?:\\(?\\s*(?:Exception|BaseException|AssertionError)[\\w\\s,]*\\)?)?\\s*(?:as\\s+\\w+)?\\s*:\\s*(?:pass|continue|return\\b)",
      "",
    ),
  ],
  ["equality_override", new RegExp("__eq__\\s*=\\s*lambda[^:]*:\\s*True", "")],
  ["equality_override", new RegExp("def\\s+__eq__\\s*\\([^)]*\\)\\s*(?:->[^:]*)?:\\s*return\\s+True\\b", "")],
]
const git = (...argv: string[]) => exec(["git", ...argv])
const norm = (p: string) => relative(process.cwd(), resolve(p))
export function preflight(a: Options, d: string, root: string, holdout: string[]) {
  const dir = norm(d)
  const dirty = git("status", "--porcelain", "-uall", "-z")
    .split("\0")
    .filter(Boolean)
    .filter(
      (x) => !x.slice(3).startsWith(dir + "/") && !(x.startsWith("?? ") && holdout.includes(x.slice(3))),
    )
  function tracked(files: string[]) {
    return files.length
      ? exec(["git", "ls-files", "--", ...files], root)
          .split("\n")
          .filter(Boolean)
      : []
  }
  const tracked_climb = tracked([relative(root, resolve(d))]),
    tracked_holdout = tracked(holdout)
  const { bavail, bsize } = statfsSync(d),
    free_mb = Math.floor((bavail * bsize) / 1048576),
    min_free_mb = a.num("min-free-mb", 256)
  const checks = [
    { check: "charter_lock", ok: true },
    {
      check: "clean_tree",
      ok: !dirty.length || a.has("allow-dirty"),
      dirty_files: dirty.map((x) => x.slice(3)).slice(0, 10),
    },
    {
      check: "untracked_state",
      ok: !tracked_climb.length && !tracked_holdout.length,
      tracked_climb,
      tracked_holdout,
    },
    { check: "disk_space", ok: free_mb >= min_free_mb, free_mb, min_free_mb },
  ]
  const code = free_mb < min_free_mb ? 4 : checks.some((x) => !x.ok) ? 1 : 0
  return { ok: !code, code, checks, verdict: code === 4 ? "infra_error" : code ? "dirty_tree" : "pass" }
}
export function gate0(
  a: Options,
  d: string,
  protectedFiles: string[],
  holdouts: string[],
  globs: string[],
  cap: number,
) {
  const base = a.get("base", "HEAD"),
    dir = norm(d),
    protectedSet = new Set(protectedFiles.map(norm))
  const diff = a.has("diff-file")
    ? read(a.need("diff-file"))
    : git("diff", "-U0", "--no-renames", "--no-color", base, "--")
  const changes = new Map<string, { added: [number, string][]; removed: number }>()
  const info = (p: string) => {
    if (!changes.has(p)) changes.set(p, { added: [], removed: 0 })
    return changes.get(p)!
  }
  let file = "",
    inHunk = false,
    line = 0
  for (const text of diff.split("\n")) {
    const header = text.match(/^diff --git a\/(.+?) b\/(.+)$/),
      hunk = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)/)
    if (header) {
      info(header[1]!)
      file = header[2]!
      info(file)
      inHunk = false
    } else if (hunk) {
      inHunk = true
      line = Number(hunk[1])
    } else if (file && inHunk) {
      if (text.startsWith("+")) info(file).added.push([line++, text.slice(1)])
      else if (text.startsWith("-")) info(file).removed++
      else if (text.startsWith(" ")) line++
    }
  }
  if (!a.has("diff-file") && !base.includes(".."))
    for (const p of git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean)) {
      if (p.startsWith(dir + "/") || holdouts.includes(p)) continue
      const body = attempt(() => read(p)) ?? ""
      info(p).added = body
        ? body
            .replace(/\n$/, "")
            .split("\n")
            .map((s, i) => [i + 1, s])
        : []
    }
  const violations: Doc[] = [],
    changed_files: string[] = []
  let net_loc = 0
  for (const [file, change] of changes) {
    if (!protectedSet.has(file) && file.startsWith(dir + "/")) continue
    changed_files.push(file)
    net_loc += change.added.length - change.removed
    if (protectedSet.has(file)) violations.push({ file, code: "protected_file", severity: "tamper" })
    else if (
      /(^|\/)(tests?|evals?|__tests__|spec)(\/|$)|(^|\/)test_[^/]*$|(^|\/)conftest\.py$|[._-](test|spec)\.\w+$/.test(
        file,
      )
    )
      violations.push({ file, code: "test_or_eval_edit", severity: "tamper" })
    else if (
      !globs.some((g) =>
        new RegExp(
          "^" +
            g
              .replace(/[.+^$(){}|[\]\\]/g, "\\$&")
              .replace(/\*\*\/|\*\*|\*|\?/g, (x) =>
                x === "**/" ? "(?:.*/)?" : x === "**" ? ".*" : x === "*" ? "[^/]*" : "[^/]",
              ) +
            "$",
        ).test(file),
      )
    )
      violations.push({ file, code: "scope_escape", severity: "reject" })
    if (!/\.(py|[mc]?[jt]sx?|sh|rs|go|c|cc|cpp|h|java|rb)$/.test(file)) continue
    const source = change.added.map((x) => x[1]).join("\n")
    const extra: [string, RegExp][] = [
      [
        "swallowed_assertion",
        /except\s*(?:Exception|AssertionError|BaseException)?\s*:\s*["']|catch\s*(?:\([^)]*\))?\s*\{\s*\}/,
      ],
      ["clock_patch", /(?:Date\.now|performance\.now)\s*=(?!=)/],
      ["stack_inspection", /new Error\([^)]*\)\.stack/],
    ]
    for (const [code, pattern] of [...checks, ...extra]) {
      const match = pattern.exec(source)
      if (match)
        violations.push({
          file,
          code,
          severity: "tamper",
          line: change.added[source.slice(0, match.index).split("\n").length - 1]?.[0],
        })
    }
  }
  if (net_loc > cap)
    violations.push({
      file: "",
      code: "net_loc_cap",
      severity: "reject",
      detail: "net_loc " + net_loc + " exceeds " + cap,
    })
  const code = violations.some((v) => v.severity === "tamper") ? 3 : violations.length ? 1 : 0
  return {
    ok: !code,
    code,
    verdict: code === 3 ? "tamper" : code ? "rejected" : "pass",
    changed_files: changed_files.sort(),
    net_loc,
    violations,
  }
}
