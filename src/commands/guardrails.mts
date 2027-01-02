import { checkRepoCompliance } from "../repo-compliance.mts"
import { basename, dirname, extname, join } from "node:path"
import { args, atomic, attempt, ensure, read, report, run, stat } from "../cli.mts"
import { walk, skip, safe, source, rustLoc } from "../metrics.mts"
function privateKinds(line: string) {
  const hits: string[] = []
  if (
    [...line.matchAll(/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net\b/gi)].some(
      (m) => line[m.index - 1] !== "<" && !/^example\.ts\.net$/i.test(m[0]),
    )
  )
    hits.push("tailnet hostname")
  if (
    [
      ...line.matchAll(/(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(\d{1,3})\.(\d{1,3})(?!\d|\.\d)/g),
    ].some((m) => Number(m[1]) < 256 && Number(m[2]) < 256)
  )
    hits.push("CGNAT address")
  if ([...line.matchAll(/\/(?:Users|home)\/([A-Za-z0-9._-]+)/g)].some((m) => !safe.has(m[1]!.toLowerCase())))
    hits.push("home path")
  return hits
}
run(() => {
  const a = args("root soft hard breadth-warn breadth-error exceptions update-exceptions", "strict help")
  const cmd = a.pos[0],
    root = a.get("root", "."),
    problems: string[] = [],
    paths = ["file-size", "folder-shape", "private-strings", "repo-compliance", "all"]
  if (a.has("help")) {
    console.log(paths.join(" | "))
    return
  }
  if (cmd === "self-test") {
    ensure(
      rustLoc("code\n#[cfg(test)]\nmod tests {\n fn a() {}\n}\nmore") === 2 &&
        privateKinds(["host", "ts", "net"].join(".")).length,
      "guardrail failed",
    )
    console.log("self-test: ok")
    return
  }
  ensure(cmd && paths.includes(cmd) && stat(root)?.isDirectory(), "expected command and directory", 2)
  if (cmd === "repo-compliance" || cmd === "all") problems.push(...checkRepoCompliance(root).problems)
  if (cmd === "repo-compliance") return finish()
  const files = walk(root, skip),
    hard = a.num("hard", 1500),
    soft = a.num("soft", 800)
  function warn(s: string) {
    console.log("warn: " + s)
    if (a.has("strict")) problems.push(s)
  }
  const update = a.get("update-exceptions"),
    file = update || a.get("exceptions"),
    exceptions = new Map<string, number>(),
    next = new Map<string, number>()
  if (file && stat(file))
    for (const line of read(file).split("\n")) {
      const entry = line.split("#")[0]!.trim()
      if (!entry) continue
      const m = entry.match(/^(.+)\s+(\d+)$/)
      ensure(m, "expected path limit", 2)
      exceptions.set(m[1]!, Number(m[2]))
    }
  const folders = new Map<string, string[]>()
  for (const path of files) {
    const folder = dirname(path),
      name = basename(path),
      ext = extname(path)
    const names = folders.get(folder) ?? []
    names.push(name)
    folders.set(folder, names)
    if (cmd === "folder-shape") continue
    const full = join(root, path)
    if (stat(full)!.size > 1000000) continue
    const text = attempt(() => read(full))
    if (!text || text.includes("\0")) continue
    const lines = text.split("\n")
    if (cmd === "private-strings" || cmd === "all")
      lines.forEach((line, i) => privateKinds(line).forEach((k) => problems.push(`${path}:${i + 1}: ${k}`)))
    if (
      cmd === "private-strings" ||
      !source.has(ext) ||
      /(^|\/)(tests|__tests__|spec)\//.test(path) ||
      /^test_|[._](?:test|spec)\./.test(name)
    )
      continue
    const loc = ext === ".rs" ? rustLoc(text) : lines.filter((s) => s.trim()).length,
      limit = exceptions.get(path)
    if (update) {
      if (loc <= hard) continue
      if (limit === undefined || loc > limit) problems.push(path + ": refusing to raise or add ceiling")
      else next.set(path, loc)
    } else if (loc > (limit ?? hard)) problems.push(path + ": " + loc + " lines over cap " + (limit ?? hard))
    else if (limit === undefined && loc > soft) warn(path + ": " + loc + " lines over soft cap " + soft)
  }
  if (update && !problems.length)
    atomic(
      update,
      "# path limit. Ceilings only move down.\n" + [...next].map(([p, n]) => p + " " + n + "\n").join(""),
    )
  if (cmd === "folder-shape" || cmd === "all")
    for (const [dir, names] of folders) {
      const label = dir + "/: "
      if (names.length > a.num("breadth-error", 60)) problems.push(label + names.length + " files")
      else if (names.length > a.num("breadth-warn", 40)) warn(label + names.length + " files")
      const families = new Map<string, number>()
      for (const name of names) {
        const ext = extname(name),
          m = basename(name, ext).match(/^([^_]+)_.+$/)
        if (m && m[1] !== "test" && source.has(ext))
          families.set(m[1] + ext, (families.get(m[1] + ext) ?? 0) + 1)
      }
      for (const [k, n] of families) if (n >= 3 || (n >= 2 && names.includes(k))) warn(label + k + " family")
    }
  return finish()
  function finish() {
    return report(
      problems.length
        ? { _tag: "Refuse", problems: problems.map((s) => "error: " + s) }
        : { _tag: "Pass", message: "ok: " + cmd },
    )
  }
})
