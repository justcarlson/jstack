const rules: [string, RegExp][] = [
  [
    "linux home path",
    new RegExp(
      "/home/(?!(?:<[^>/\\s]+>|\\$USER|\\$\\{USER\\}|user|username|you|me|example|runner|ubuntu)(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+(?![A-Za-z0-9._-])",
      "",
    ),
  ],
  [
    "macOS home path",
    new RegExp(
      "/Users/(?!(?:<[^>/\\s]+>|\\$USER|\\$\\{USER\\}|user|username|you|me|example|runner|ubuntu)(?![A-Za-z0-9._-])|Shared(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+(?![A-Za-z0-9._-])",
      "",
    ),
  ],
  [
    "tailnet hostname",
    new RegExp("(?<![<\\w-])(?!example\\.ts\\.net)[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.ts\\.net\\b", "i"),
  ],
  [
    "CGNAT address",
    new RegExp(
      "(?<![\\d.])100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}(?!\\d|\\.\\d)",
      "",
    ),
  ],
]
import { basename, join, resolve } from "node:path"
import { readFileSync, readlinkSync } from "node:fs"
import { args, attempt, ensure, proc, report, run, stat } from "../src/cli.mts"
export function forbidden(path: string) {
  const name = basename(path)
  if (name.startsWith(".env") && !/\.(example|sample|template)$/.test(name)) return "secret file (.env)"
  if (/\.(pem|key|p12|pfx)$|^id_(ed25519|rsa|ecdsa)|^\.(netrc|npmrc)$/.test(name))
    return (
      "secret file (" +
      (name.match(/\.(pem|key|p12|pfx)$/) ? "*" + name.slice(name.lastIndexOf(".")) : name) +
      ")"
    )
  if (["rig.json", "profile.toml"].includes(name)) return "private config file"
}
run(() => {
  const a = args("range root", "all require-deny help"),
    root = resolve(a.get("root", join(import.meta.dirname, "..")))
  if (a.has("help")) {
    console.log("check-privacy [--root DIR] [--range A..B | --all] [--require-deny]")
    return
  }
  const deny = process.env.PRIVATE_DENY_REGEX?.split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .join("|")
  ensure(!a.has("require-deny") || deny, "PRIVATE_DENY_REGEX is required but unset")
  if (deny) {
    const pattern = attempt(
      () => new RegExp(deny.replace(/^\(\?i\)/, ""), deny.startsWith("(?i)") ? "i" : ""),
    )
    ensure(pattern, "PRIVATE_DENY_REGEX is not a valid regular expression", 2)
    rules.push(["private deny pattern", pattern])
  }
  const findings = new Set<string>()
  function git(...argv: string[]) {
    const r = proc(["git", "-c", "core.quotepath=false", ...argv], root, { timeout: 120000 })
    ensure(!r.status, "git failed during privacy scan", 2)
    return r.stdout
  }
  const safe = (label: string) =>
    rules
      .reduce(
        (s, [, pattern]) => s.replace(new RegExp(pattern.source, pattern.flags + "g"), "<redacted>"),
        label,
      )
      .replace(/[\r\n]/g, " ")
  function scan(where: string, text: string, number = true) {
    let n = 0
    for (const line of text.split("\n")) {
      n++
      for (const [rule, pattern] of rules)
        if (pattern.test(line)) findings.add(safe(where) + (number ? ":" + n : "") + ": " + rule)
    }
  }
  function checkName(name: string, prefix = "") {
    const reason = forbidden(name)
    if (reason) findings.add(safe(prefix + name) + ": " + reason)
    scan(prefix + name + " (path)", name, false)
  }
  for (const name of git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    .split("\0")
    .filter(Boolean)) {
    const file = join(root, name),
      s = stat(file)
    checkName(name)
    if (s?.isSymbolicLink()) scan(name + " (symlink)", readlinkSync(file))
    else if (s?.isFile()) {
      const bytes = readFileSync(file)
      scan(name, bytes.toString(bytes.subarray(0, 8192).includes(0) ? "latin1" : "utf8"))
    }
  }
  if (a.has("all") || a.has("range")) {
    ensure(!(a.has("all") && a.has("range")) && !a.get("range").startsWith("-"), "invalid range", 2)
    const rev = a.has("all") ? ["--all", "HEAD"] : [a.need("range")]
    const common = ["log", ...rev, "-m", "--no-renames"]
    for (const block of git(
      ...common,
      "--diff-filter=AMCR",
      "--name-only",
      "-z",
      "--format=%x1ecommit %H%x00",
      "--",
    )
      .split("\x1ecommit ")
      .slice(1)) {
      const [sha, ...paths] = block.split("\0")
      for (const p of paths) if (p) checkName(p.replace(/^\n/, ""), "commit " + sha!.slice(0, 12) + " ")
    }
    for (const block of git(
      ...common,
      "--text",
      "--no-color",
      "--no-ext-diff",
      "-U0",
      "--format=%x00commit %H%n%an <%ae>%n%cn <%ce>%x1f%B%x00",
      "-p",
      "--",
    )
      .split("\0commit ")
      .slice(1)) {
      const commit = "commit " + block.slice(0, 12),
        split = block.indexOf("\0"),
        header = block.slice(block.indexOf("\n") + 1, split)
      scan(commit + " metadata", header.slice(0, header.indexOf("\x1f")))
      scan(commit + " message", header.slice(header.indexOf("\x1f") + 1))
      let path = "?",
        hunk = false
      for (const line of block.slice(split + 1).split("\n")) {
        if (line.startsWith("diff --git ")) {
          hunk = false
          path = "?"
        } else if (!hunk && line.startsWith("+++ ")) path = line.replace(/^\+\+\+ (?:b\/)?/, "")
        else if (line.startsWith("@@ ")) hunk = true
        else if (hunk && line.startsWith("+")) scan(commit + " " + path, line.slice(1), false)
      }
    }
    if (a.has("all"))
      for (const tag of git(
        "for-each-ref",
        "refs/tags",
        "--format=%(refname:short)%1f%(taggername) %(taggeremail)%0a%(contents)%00",
      ).split("\0")) {
        const i = tag.indexOf("\x1f")
        if (i < 0) continue
        const name = tag.slice(0, i).trim()
        scan("tag " + name + " (path)", name, false)
        scan("tag " + name + " message", tag.slice(i + 1))
      }
  }
  for (const item of findings) console.log("::error title=privacy::" + item)
  return report(
    findings.size
      ? { _tag: "Refuse", problems: ["privacy: " + findings.size + " finding(s)"] }
      : { _tag: "Pass", message: "privacy: clean (" + (deny ? "with" : "without") + " private pattern)" },
  )
})
