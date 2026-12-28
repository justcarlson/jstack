import { parse as yaml } from "yaml"
import { basename, dirname, join, resolve, relative } from "node:path"
import {
  args,
  array,
  atomic,
  attempt,
  docs,
  ensure,
  json,
  list,
  load,
  read,
  record,
  report,
  run,
  stat,
  str,
} from "../src/cli.mts"
import { canonical, invariants } from "../src/contracts.mts"
import { DEPS } from "../src/deps.mts"
const caps = { description_bytes: 250, body_bytes: 6144 }
type Sizes = Record<string, typeof caps>
const plain = (body: string) =>
  body.replace(/^(?:```|~~~)[\s\S]*?^(?:```|~~~).*$/gm, "").replace(/`[^`\n]*`/g, "")
const links = (body: string) =>
  [...plain(body).matchAll(/(?:!?\[[^\]\n]*\]\(\s*<?|^ {0,3}\[[^\]\n]+\]:\s*<?)([^)\s>]+)/gm)].map(
    (m) => m[1]!,
  )
function split(text: string) {
  const m = text.match(/^---\r?\n([\s\S]*?\n)---[ \t]*\r?\n/)
  ensure(m, "invalid frontmatter")
  const meta: unknown = yaml(m[1]!, { maxAliasCount: 0, uniqueKeys: true })
  ensure(
    meta && typeof meta === "object" && !Array.isArray(meta) && typeof record(meta).name === "string",
    "invalid frontmatter",
  )
  return { meta: record(meta), body: text.slice(m[0].length) }
}
function slots(path: string, text: string, errors: string[]) {
  let opened = ""
  for (const [, close, key] of text.matchAll(/<!-- (\/?)jstack:slot:([\w-]+) -->/g)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(key!))
      errors.push(path + ": slot name must be lowercase letters, digits and hyphens")
    if (close && opened !== key) errors.push(path + ": closing slot does not match open slot")
    if (!close && opened) errors.push(path + ": slot opened while " + opened + " is still open")
    opened = close ? "" : key!
  }
  if (opened) errors.push(path + ": unclosed slot " + opened)
}
function validate(root: string, write: boolean) {
  const errors: string[] = [],
    sizes: Sizes = {},
    refs = [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]
  const p = (s: string) => join(root, s),
    text = (s: string) => (stat(p(s))?.isFile() ? read(p(s)) : "")
  const README = text("README.md"),
    ci = text(".github/workflows/ci.yml"),
    rules = text("rules/AGENTS.md")
  const names = list(p("skills")).filter((n) => stat(p("skills/" + n))?.isDirectory())
  let total_reference_bytes = 0
  function walk(rel: string): string[] {
    return list(p(rel)).flatMap((name) => {
      const file = rel + "/" + name,
        s = stat(p(file))
      if (s?.isSymbolicLink()) {
        errors.push(file + ": symlinks are not allowed under skills/")
        return []
      }
      if (name === "__pycache__") return []
      return s?.isDirectory() ? walk(file) : [file]
    })
  }
  function skill(name: string) {
    const dir = "skills/" + name,
      file = dir + "/SKILL.md",
      body = text(file),
      parsed = attempt(() => split(body))
    if (!parsed) {
      errors.push(file + ": invalid or missing frontmatter")
      return
    }
    const desc = str(parsed.meta.description)
    sizes[name] = { description_bytes: Buffer.byteLength(desc), body_bytes: Buffer.byteLength(parsed.body) }
    if (parsed.meta.name !== name) errors.push(file + ": name must equal folder " + name)
    if (!desc.trim()) errors.push(file + ": description must be non-empty")
    if (!README.includes("`" + name + "`")) errors.push("README.md: missing " + name)
    slots(file, body, errors)
    const files = walk(dir),
      docs = files.filter((f) => f.endsWith(".md")),
      md = docs.map(text).join("\n")
    const roots = [name, ...(DEPS[name] ?? [])].map((n) => p("skills/" + n))
    for (const f of docs) {
      const raw = text(f),
        bytes = Buffer.byteLength(raw)
      if (basename(f) !== "SKILL.md") total_reference_bytes += bytes
      if (basename(f) !== "CREDITS.md")
        for (const [owner, phrases] of canonical)
          if (owner !== name && phrases.some((k) => raw.toLowerCase().includes(k)))
            errors.push(f + ": duplicates canonical " + owner + " boilerplate")
      for (const target of links(raw)) {
        if (/^(?:[a-z][\w+.-]*:|#)/i.test(target)) continue
        const link = target.split(/[?#]/)[0]!
        if (!link) continue
        const dest = resolve(dirname(p(f)), link)
        if (/^[~/]/.test(link)) errors.push(f + ": link " + target + " is absolute")
        else if (!roots.some((r) => dest === r || dest.startsWith(r + "/")))
          errors.push(f + ": link " + target + " leaves " + dir + "/")
        else if (!stat(dest)) errors.push(f + ": link " + target + " does not resolve")
      }
      if (dirname(f) !== dir + "/references") continue
      if (!md.includes(basename(f))) errors.push(f + ": dead reference")
      if (name !== "principles") continue
      const lines = raw.split("\n").filter((x) => x.trim())
      if (lines.length > 20 || bytes > 1200)
        errors.push(f + ": a card is at most 20 non-blank lines and 1200 B")
      const missing = ["Apply when:", "Check:", "Counter-signal:"].filter(
        (k) => !lines.some((l) => l.startsWith(k)),
      )
      if (!raw.startsWith("# ") || missing.length)
        errors.push(f + ": missing ['" + missing.join("', '") + "']")
      const count = links(body).filter((l) => l.split("#")[0] === relative(dir, f)).length
      if (count !== 1) errors.push(f + ": the principles index links it " + count + " times")
    }
    for (const f of files.filter((f) => f.startsWith(dir + "/scripts/"))) {
      const script = basename(f)
      if (f.endsWith(".mts")) {
        const stem = f.slice(0, -4)
        if (stat(p(stem)) || stat(p(stem + ".mjs"))) continue
      }
      if (["README.md", "package.json"].includes(script)) continue
      if (!md.includes(script) && !README.includes(script)) errors.push(f + ": unwired script")
    }
  }
  for (const name of names) skill(name)
  for (const [name, deps] of Object.entries(DEPS))
    for (const dep of deps)
      if (!names.includes(name) || !names.includes(dep))
        errors.push("unknown dependency " + name + " -> " + dep)
  const totals = {
    total_description_bytes: 0,
    total_body_bytes: 0,
    total_reference_bytes,
    rules_bytes: Buffer.byteLength(rules),
  }
  const metrics = ["description_bytes", "body_bytes"] as const
  const grandfathered: Record<string, Partial<typeof caps>> = {}
  for (const [name, size] of Object.entries(sizes))
    for (const k of metrics) {
      totals[k === "description_bytes" ? "total_description_bytes" : "total_body_bytes"] += size[k]
      if (size[k] > caps[k]) (grandfathered[name] ??= {})[k] = size[k]
    }
  const budgetPath = p("size-budget.json")
  if (write) {
    ensure(names.length === Object.keys(sizes).length && names.length, "cannot measure invalid skills")
    atomic(
      budgetPath,
      json({
        _comment:
          "Caps count UTF-8 bytes. Lower exact ceilings with scripts/validate-skills.mjs --write-budget.",
        caps: { ...caps, ...totals },
        grandfathered,
      }),
      0o644,
    )
    return { errors: [], message: "wrote size-budget.json" }
  }
  const budget = load<{ caps: Record<string, number>; grandfathered: Sizes }>(budgetPath)
  for (const k of metrics)
    if (budget.caps[k] !== caps[k]) errors.push("size-budget.json: caps." + k + " must be " + caps[k])
  for (const [k, n] of Object.entries(totals)) {
    const cap = budget.caps[k]
    if (cap !== n)
      errors.push(k + (cap !== undefined && n < cap ? " shrank to " + n : n + " > ratchet " + cap))
  }
  for (const [name, limits] of Object.entries(budget.grandfathered)) {
    if (!sizes[name]) errors.push("grandfathered skill " + name + " does not exist")
    for (const [k, n] of Object.entries(limits))
      if (!metrics.some((key) => key === k && n > caps[key])) errors.push(name + "." + k + " invalid ceiling")
  }
  for (const [name, size] of Object.entries(sizes))
    for (const k of metrics) {
      const v = budget.grandfathered[name]?.[k]
      if (size[k] > (v ?? caps[k])) errors.push(name + "." + k + " exceeds cap")
      if (v !== undefined && size[k] < v) errors.push(name + "." + k + " shrank to " + size[k])
    }
  const version = str(load(p("plugin.json")).version),
    versions: Record<string, string> = {}
  if (!version.trim()) errors.push("plugin.json: version must be non-empty")
  for (const [i, ref] of refs.entries()) {
    const plugin = load(p(ref)),
      market = i ? ".agents/plugins/marketplace.json" : ".claude-plugin/marketplace.json"
    versions[ref] = str(plugin.version)
    if (!str(plugin.skills) || !stat(p(str(plugin.skills)))?.isDirectory())
      errors.push(ref + ": skills path must be a non-empty existing directory")
    if (i && (!str(record(plugin.interface).logo) || !stat(p(str(record(plugin.interface).logo)))?.isFile()))
      errors.push(ref + ": invalid interface.logo")
    const plugins = docs(load(p(market)).plugins)
    if (!plugins.length) errors.push(market + ": plugins must be non-empty")
    plugins.forEach((entry, j) => {
      const label = market + " plugins[" + j + "]",
        src = str(i ? record(entry.source).path : entry.source)
      if (!i) versions[label] = str(entry.version)
      if (entry.name !== plugin.name) errors.push(label + ": name must match " + ref)
      if (!src || !stat(join(root, src, ref))?.isFile())
        errors.push(label + ": " + (i ? "source.path" : "source") + " must contain " + ref)
    })
  }
  const diff = Object.keys(versions).filter((k) => version !== versions[k])
  if (diff.some((k) => !versions[k]?.trim())) errors.push("manifest versions must be non-empty")
  if (diff.length)
    errors.push(
      "manifest versions must all equal " +
        version +
        " (plugin.json); differing: " +
        diff.map((k) => k + "=" + versions[k]).join(", "),
    )
  for (const k of [".claude-plugin/icon.png", "rules/AGENTS.md"])
    if (!stat(p(k))?.isFile()) errors.push(k + " is missing")
  for (const f of ["hooks.json", "hooks/hooks.json"]) {
    const data = load(p(f)),
      scripts = json(data).match(/hooks\/[\w.-]+\.m[jt]s\b/g) ?? []
    if (!scripts.length) errors.push(f + ": no hook script referenced")
    for (const script of scripts)
      if (!stat(p(script))?.isFile()) errors.push(f + ": " + script + " does not exist")
    if (f === "hooks.json")
      for (const spec of Object.values(data))
        for (const h of array(record(spec).Stop))
          if (record(h).hooks || !record(h).command)
            errors.push("hooks.json: Stop must be flat handler objects with a command")
  }
  if (!ci.includes("skills/pr/scripts/check-pr-body.mjs")) errors.push("CI must run PR-body lint")
  if (
    !ci.includes("skills/model-protocol/scripts/spec-lock.mjs self-test") ||
    !DEPS.epic?.includes("model-protocol")
  )
    errors.push("model-protocol wiring missing")
  if (stat(p("CLAUDE.md"))) errors.push("CLAUDE.md must not exist")
  const bullets = rules
      .split("\n")
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2).trim()),
    rows: string[] = [],
    seen = new Map<string, string[]>()
  let skillRows = false
  for (const line of text("ENFORCEMENT.md").split("\n")) {
    if (!line.startsWith("|")) {
      skillRows = false
      continue
    }
    const [label, enforcer, coverage] = line
      .slice(1)
      .split("|")
      .map((x) => x.trim())
    if (!label || !enforcer || /^[-: ]+$/.test(label) || label === "Rule") continue
    if (label === "Skill invariant") {
      skillRows = true
      continue
    }
    const paths = [...enforcer.matchAll(/`([^`\n]+)`/g)]
      .map((x) => x[1]!)
      .filter((x) => x.includes("/") || /\.(?:m?[jt]s|sh|json|ya?ml|md)$/.test(x))
    for (const path of paths)
      if (!stat(p(path))) errors.push("ENFORCEMENT.md names " + path + ", which does not exist")
    if (!paths.length && (!enforcer.startsWith("judgment") || (skillRows && coverage !== "judgment")))
      errors.push(label + " names no enforcer path")
    if (skillRows) {
      if (seen.has(label)) errors.push("duplicate skill invariant " + label)
      if (!["validator", "script", "hook", "hook + prose", "judgment"].includes(coverage ?? ""))
        errors.push("invalid coverage " + label)
      seen.set(label, paths)
    } else {
      rows.push(label)
      if (!bullets.some((b) => b.startsWith(label)))
        errors.push("'" + label + "' matches no rules/AGENTS.md bullet")
    }
  }
  for (const b of bullets) {
    const count = rows.filter((r) => b.startsWith(r)).length
    if (count !== 1) errors.push("'" + b.slice(0, 50) + "' has " + count + " rows")
  }
  for (const [key, path] of invariants)
    if (!seen.get(key)?.includes(path)) errors.push("missing skill invariant " + key + " enforced by " + path)
  const both = ["epic/references/orchestrator.md", "swarm/references/orchestrator.md"]
  for (const [owner, heading, callers] of [
    ["t3-launch-worktrees", "Dispatch", ["epic/SKILL.md", "swarm/SKILL.md", ...both]],
    ["t3-launch-worktrees", "Worker briefs", both],
    ["file-pr", "Authority", [...both, "full-send/SKILL.md", "takeover/SKILL.md"]],
    ["file-pr", "Review readiness", [...both, "full-send/SKILL.md", "babysit-pr/SKILL.md"]],
  ] as const) {
    if (
      !plain(text("skills/" + owner + "/SKILL.md"))
        .split("\n")
        .includes("## " + heading)
    )
      errors.push("missing contract heading " + heading)
    for (const caller of callers) {
      const target =
        relative(dirname(caller), owner + "/SKILL.md") + "#" + heading.toLowerCase().replaceAll(" ", "-")
      if (!links(text("skills/" + caller)).includes(target))
        errors.push(caller + ": missing contract link " + target)
    }
  }
  return { errors, message: names.length + " skills valid, version " + version }
}
run(() => {
  const a = args("root", "write-budget help")
  if (a.has("help")) {
    console.log("validate-skills [--root DIR] [--write-budget]")
    return
  }
  const { errors, message } = validate(
    resolve(a.get("root", join(import.meta.dirname, ".."))),
    a.has("write-budget"),
  )
  return report(errors.length ? { _tag: "Refuse", problems: errors } : { _tag: "Pass", message })
})
