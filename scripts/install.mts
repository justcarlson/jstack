import * as fs from "node:fs"
import { homedir } from "node:os"
import { join, dirname, resolve, basename } from "node:path"
import { Predicate, Result } from "effect"
import {
  args,
  attempt,
  ensure,
  load,
  read,
  record,
  str,
  array,
  proc,
  exec,
  stat,
  remove,
  atomic,
  json,
  output,
  list,
  describe,
  CliFailure,
} from "../src/cli.mts"
import { locked } from "../src/lock.mts"
import { cap, digest, loadRig, schema } from "../src/rig.mts"
import {
  available,
  resolveSkills,
  root,
  skills,
  marker,
  version,
  tree,
  mark,
  real,
  owns,
  modified,
  place,
  status,
  slot,
  renderSkill,
  inputs,
  bundleMarker,
  publish,
  pointer,
} from "../src/skills.mts"

// A newer client may own other names in the same checkout. Only retire known v2 entries.
const retiredSkills = new Set(
  "oc-sandbox babysit-pr bug ci-retro council distill epic file-pr full-send full-stop hill-climb hindsight hindsight-setup jstack-setup leaving-pr-comments model-protocol modernize no-prose pr prove shift-left sol-loop swarm t3-ids t3-launch-worktrees takeover".split(
    " ",
  ),
)
const legacy = "jstack.install/1",
  plugins = ["claude", "antigravity"],
  clients = [...plugins, "codex", "opencode"]
const options = Result.try(() => {
  const parsed = args(
    "home only mode rig client render-dir bundle-dir claude-bin hooks-dir json-api schema inspect",
    "check reconcile uninstall install-hook no-deps json help",
  )
  ensure(
    !parsed.tail.length &&
      parsed.pos.length === Number(parsed.has("json")) &&
      !(parsed.has("json-api") && parsed.has("json")) &&
      (!parsed.has("json-api") || parsed.get("json-api")),
    "use --json-api OP or OP --json",
    2,
  )
  ensure(
    [legacy, "jstack.install/2"].includes(parsed.get("schema", legacy)),
    "unsupported installer schema",
    2,
  )
  return parsed
})
if (Result.isFailure(options)) {
  const message = describe(options.failure)
  if (process.argv.slice(2).some((v) => /^--json(?:-api)?(?:=|$)/.test(v)))
    output({ schema: legacy, code: 2, errors: [message] })
  else console.error(message)
  process.exit(2)
}
const a = options.success
const protocol = a.get("schema", legacy)
const api = a.get("json-api", a.has("json") ? a.pos[0] : "")
const env = a.has("home") ? {} : process.env
const home = resolve(a.get("home", homedir()))
const config = env.XDG_CONFIG_HOME || join(home, ".config"),
  data = join(env.XDG_DATA_HOME || join(home, ".local/share"), "jstack/rendered")
const bundle = resolve(a.get("bundle-dir", join(data, "plugin"))),
  renderRoot = resolve(a.get("render-dir", join(data, "skills")))
const rigPath = resolve(a.get("rig", join(config, "jstack/rig.json")))
const globalPlugins = join(home, ".gemini/config/plugins"),
  profileRoot = join(home, ".t3/userdata/providers/antigravity")
const apiCheck = api === "plan" || api === "check" || api === "meta"
const check = a.has("check") || apiCheck,
  uninstall = a.has("uninstall"),
  repair = a.has("reconcile") || api === "reconcile"
const mode = a.get("mode", "symlink")
const targets: Record<string, string> = {
  codex: env.CODEX_HOME || join(home, ".codex"),
  opencode: join(config, "opencode"),
  claude: join(home, ".claude"),
  antigravity: dirname(globalPlugins),
}
const profiles = () => {
  const seen = new Set([real(dirname(globalPlugins))])
  return list(profileRoot)
    .map((p) => join(profileRoot, p, "config"))
    .filter((folder) => {
      const key = real(folder)
      if (seen.has(key) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return false
      seen.add(key)
      return true
    })
}
function pluginDirs() {
  const dirs = new Map([[real(globalPlugins), globalPlugins]])
  for (const p of profiles()) {
    const folder = join(p, "plugins")
    if (!dirs.has(real(folder))) dirs.set(real(folder), folder)
  }
  return [...dirs.values()]
}
const id = "jstack@jstack"
function registered() {
  const file = join(home, ".claude/plugins/installed_plugins.json")
  const data = record(attempt(() => load(file).plugins))
  return Object.entries(data)
    .filter(([k]) => k === "jstack" || k.startsWith("jstack@"))
    .flatMap(([, v]) => (Array.isArray(v) ? v : [v]))
    .map(record)
}
function execute() {
  ensure(
    !api || ["plan", "meta", "check", "render", "apply", "reconcile"].includes(api),
    "invalid --json-api",
    2,
  )
  ensure(
    ["symlink", "copy"].includes(mode) &&
      [check, uninstall, repair].filter(Boolean).length <= 1 &&
      !(a.has("install-hook") && (check || uninstall || repair)) &&
      !(api === "render" && (check || uninstall || repair || a.has("install-hook"))),
    "invalid or exclusive options",
    2,
  )
  ensure(!a.has("rig") || fs.existsSync(rigPath), "--rig does not exist", 2)
  const rig = !uninstall && fs.existsSync(rigPath) ? loadRig(rigPath) : null
  const rigDigest = rig ? digest(rig) : ""
  const client = a.get("client", "all")
  const detected = Object.fromEntries(
    clients.map((c) => [
      c,
      c === "antigravity"
        ? fs.existsSync(join(home, ".gemini")) || fs.existsSync(profileRoot)
        : fs.existsSync(targets[c]!),
    ]),
  )
  const chosen = client === "all" ? clients.filter((c) => detected[c]) : [client]
  ensure(
    chosen.every((c) => clients.includes(c)) && (chosen.length || api),
    "no supported client found. Pass --client",
    2,
  )
  const picked = a.has("only")
    ? a
        .get("only")
        .split(",")
        .map((n) => n.trim())
        .filter(Boolean)
    : available
  ensure(picked.length && picked.every((x) => /^[a-z0-9][a-z0-9-]*$/.test(x)), "invalid --only", 2)
  const names = uninstall ? picked : resolveSkills(picked, !a.has("no-deps"))
  const added = names.filter((n) => !picked.includes(n))
  const lines: string[] = [],
    errors: string[] = [],
    checks: { name: string; state: string }[] = []
  function log(message: string) {
    lines.push(message)
    if (!api) console.log(message)
  }
  function refused(message: string) {
    errors.push(message)
    if (!api) console.error(message)
  }
  function inspect(name: string, state: string) {
    checks.push({ name, state })
    log(name + ": " + state)
    if (state !== "ok") errors.push(name + ": " + state)
  }
  if (added.length) log("adding dependencies: " + added.join(", "))
  const slots = available.map((n) => slot(n, renderRoot, rig ?? {}, rigDigest)).filter((s) => s.has_slot)
  const meta = {
    schema: protocol,
    operation: api,
    ...(protocol === "jstack.install/2"
      ? { runtime: { cli: join(root, "bin/jstack.mjs"), guard: join(root, "bin/jstack-guard.mjs") } }
      : {}),
    bin: { jstack: "bin/jstack.mjs", guard: "bin/jstack-guard.mjs" },
    checks,
    version,
    source: root,
    rig_schema: schema,
    rig_path: rigPath,
    rig,
    rig_digest: rigDigest,
    overlay_cap: cap,
    plugin_clients: plugins,
    plugin_dirs: pluginDirs(),
    detected,
    clients: chosen,
    skill_dirs: Object.fromEntries(clients.map((k) => [k, join(targets[k]!, "skills")])),
    bundle,
    render_root: renderRoot,
    skills: names,
    slots,
    marker,
  }
  if (a.has("inspect")) {
    const path = resolve(a.need("inspect"))
    const bundleInfo = bundleMarker(path)
    Object.assign(meta, {
      inspection: {
        path,
        owned: owns(path),
        bundle_owned: bundleInfo.bundle === true,
        marker: bundleInfo.bundle === true ? bundleInfo : mark(path),
        tree_digest: stat(path)?.isDirectory() ? tree(path) : null,
        registered: registered().length > 0,
      },
    })
  }
  const rendered = new Map<string, ReturnType<typeof slot>>()
  if (
    api !== "meta" &&
    rig &&
    (chosen.some((c) => !plugins.includes(c)) || api === "render" || api === "plan")
  ) {
    for (const s of slots.filter((s) => names.includes(s.name))) {
      if (s.over_cap || s.conflict) {
        refused(s.name + ": " + (s.over_cap ? "overlay over the 1024-byte cap" : "foreign render folder"))
        continue
      }
      if (s.drift && !check) {
        renderSkill(s, rigDigest)
        s.drift = null
        s.owned = true
      }
      rendered.set(s.name, s)
    }
  }
  function skillsFor(c: string) {
    const dir = join(targets[c]!, "skills")
    const requested = uninstall && !a.has("only") ? list(dir) : names
    const retired = list(dir).filter((n) => retiredSkills.has(n) && (n === "oc-sandbox" || !a.has("only")))
    for (const name of new Set([...retired, ...requested])) {
      const path = join(dir, name),
        owned = owns(path)
      if (uninstall || retired.includes(name)) {
        if (!owned) continue
        if (modified(path)) {
          refused(path + ": modified locally")
          continue
        }
        if (check) inspect(path, "retired")
        else {
          remove(path)
          log(path + ": removed")
        }
        continue
      }
      if (repair && !owned) continue
      const target = rendered.get(name),
        src = target?.out ?? join(skills, name)
      const desired = repair ? (stat(path)?.isSymbolicLink() ? "symlink" : "copy") : mode
      const state = status(path, src, desired)
      if (check) {
        inspect(path, state === "ok" && target?.drift ? "drift (" + target.drift + ")" : state)
        continue
      }
      if (state === "modified" || state === "conflict") {
        refused(path + ": skipped, " + state)
        continue
      }
      if (state !== "ok") place(path, src, desired)
      log(
        path + ": " + (state === "ok" ? "ok" : "installed (" + desired + (target ? ", rendered" : "") + ")"),
      )
    }
  }
  function linkState(path: string) {
    if (!stat(path)) return "missing"
    if (!stat(path)?.isSymbolicLink()) return "conflict"
    const dest = resolve(dirname(path), fs.readlinkSync(path))
    return real(dest) === real(bundle)
      ? fs.existsSync(path)
        ? "ok"
        : "broken"
      : bundleMarker(dest).bundle
        ? "stale"
        : "conflict"
  }
  function registry(folder: string) {
    const file = join(folder, "plugins.json")
    const data = stat(file) ? (stat(file)?.isFile() ? attempt(() => load(file)) : null) : {}
    if (!Predicate.isObject(data) || ("entries" in data && !Array.isArray(data.entries))) {
      refused(file + ": conflict")
      return false
    }
    const entries = array(data.entries)
    const matches = (v: unknown) => {
      const path = str(record(v).path).replace(/^~\//, home + "/")
      return path.startsWith("/") && real(path) === real(globalPlugins)
    }
    const same = entries.filter(matches).map(record)
    for (const item of same) {
      const excluded = array(item.exclude),
        included = array(item.include_only)
      if (
        [item.exclude, item.include_only].some(
          (v) => v != null && (!Array.isArray(v) || v.some((n) => typeof n !== "string")),
        ) ||
        (included.length && !included.includes("jstack")) ||
        excluded.some(
          (x) => x === "jstack" || (str(x).includes("/") && join(globalPlugins, "jstack").endsWith(str(x))),
        )
      ) {
        refused(file + ": conflict (jstack filtered out)")
        return false
      }
    }
    if (check) inspect(file, same.length ? "ok" : "missing")
    else if (uninstall && same.length) {
      data.entries = entries.filter((v) => !matches(v) || Object.keys(record(v)).length !== 1)
      if (!array(data.entries).length && Object.keys(data).length === 1) remove(file)
      else atomic(file, json(data))
    } else if (!same.length && !uninstall)
      atomic(file, json({ ...data, entries: [...entries, { path: globalPlugins }] }))
    return true
  }
  function antigravity() {
    const entry = join(globalPlugins, "jstack"),
      state = linkState(entry)
    if (check) inspect(entry, state)
    else if (state === "conflict") {
      refused(entry + ": conflict")
      return
    } else if (uninstall) {
      if (state !== "missing") remove(entry)
    } else if (state !== "ok") pointer(entry, bundle)
    for (const dir of profiles()) {
      const folder = join(dir, "plugins"),
        legacy = join(folder, "jstack"),
        status = linkState(legacy)
      if (status === "conflict") {
        refused(legacy + ": conflict")
        continue
      }
      if (!registry(dir) || real(folder) === real(globalPlugins) || status === "missing") continue
      if (check) inspect(legacy, "duplicate")
      else remove(legacy)
    }
  }
  function claude(wanted: string, rebuilt: boolean) {
    const records = registered()
    const stale = records.some(
      (r) => str(r.installPath) && attempt(() => load(join(str(r.installPath), marker)).inputs) !== wanted,
    )
    if (check) {
      inspect("claude: plugin " + id, !records.length ? "missing" : stale ? "stale" : "ok")
      return
    }
    if ((!records.length && (repair || uninstall)) || (records.length && !uninstall && !rebuilt && !stale))
      return
    const binary = a.get("claude-bin", env.JSTACK_CLAUDE_BIN || "claude")
    const call = (...argv: string[]) =>
      proc([binary, "plugin", ...argv], home, { env: { ...process.env, HOME: home } }).status === 0
    if (records.length) {
      if (!call("uninstall", id)) {
        refused("claude plugin uninstall " + id + " failed")
        return
      }
      call("marketplace", "remove", "jstack")
    }
    if (!uninstall && (!call("marketplace", "add", bundle) || !call("install", id)))
      refused("Run claude plugin marketplace add " + bundle + " && claude plugin install " + id)
  }
  function native() {
    const linked = () =>
      pluginDirs().some((d) => ["ok", "broken", "stale"].includes(linkState(join(d, "jstack"))))
    const selected = chosen.filter(
      (c) => plugins.includes(c) && (!repair || (c === "antigravity" ? linked() : registered().length)),
    )
    if (!selected.length || a.has("only")) return
    const wanted = inputs(rigDigest),
      m = bundleMarker(bundle)
    const state = !stat(bundle)
      ? "missing"
      : !m.bundle
        ? "conflict"
        : m.inputs === wanted && m.bundle_digest === tree(bundle)
          ? "ok"
          : "stale"
    if (check) inspect("plugin", state)
    else if (state === "conflict") {
      refused(bundle + ": conflict")
      return
    } else if (state !== "ok" && !uninstall) {
      const overlays = rig ? slots : []
      for (const s of overlays) if (s.over_cap) refused(s.name + ": over 1024-byte cap")
      publish(bundle, overlays, wanted)
      log("plugin: staged " + bundle)
    }
    for (const c of selected) {
      if (c === "claude") claude(wanted, state !== "ok")
      else antigravity()
      if (uninstall) continue
      for (const folder of [targets[c]!, ...(c === "antigravity" ? profiles() : [])])
        for (const name of list(join(folder, "skills"))) {
          const path = join(folder, "skills", name)
          if (!available.includes(name) && !(retiredSkills.has(name) && owns(path))) continue
          if (!stat(path)) continue
          if (check) inspect(path, owns(path) ? "duplicate" : "conflict")
          else if (owns(path) && !modified(path)) remove(path)
          else refused(path + ": shadows the plugin skill")
        }
    }
    if (uninstall && m.bundle && !linked() && !registered().length) remove(bundle)
  }
  function hooks() {
    const dir = a.get("hooks-dir") || resolve(root, exec(["git", "rev-parse", "--git-path", "hooks"], root))
    const args = ["client", "mode", "home", "rig", "render-dir", "bundle-dir", "claude-bin"]
      .filter((k) => a.has(k))
      .flatMap((k) => ["--" + k, ["client", "mode", "claude-bin"].includes(k) ? a.get(k) : resolve(a.get(k))])
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
    for (const hook of ["post-merge", "post-checkout"]) {
      const file = join(dir, hook),
        tag = "# jstack:managed-hook"
      if (stat(file) && (!stat(file)?.isFile() || !read(file).includes(tag))) {
        refused(hook + ": skipped")
        continue
      }
      atomic(
        file,
        `#!/bin/sh\n${tag}\nnode ${quote(import.meta.filename) + (basename(import.meta.filename).startsWith("jstack.") ? " install" : "")} --reconcile ${args.map(quote).join(" ")} >/dev/null 2>&1 || true\n`,
        0o755,
      )
    }
  }
  if (api !== "meta" && api !== "render") {
    native()
    for (const c of chosen) if (!plugins.includes(c)) skillsFor(c)
    if (a.has("install-hook")) hooks()
  }
  const code = errors.length ? 1 : 0
  if (api) output({ ...meta, lines, errors, code })
  return code
}
if (a.has("help"))
  console.log(
    "install.sh [--client all|codex|opencode|antigravity|claude] [--only LIST] [--mode symlink|copy] [--check|--reconcile|--uninstall] [--json-api meta|plan|check|render|apply|reconcile] [--schema jstack.install/1|jstack.install/2]",
  )
else {
  const result = Result.try(() =>
    check
      ? execute()
      : locked(join(home, ".local/share/jstack/install.lock"), () =>
          locked(join(dirname(bundle), "." + basename(bundle) + ".lock"), execute),
        ),
  )
  if (Result.isFailure(result)) {
    const problem = result.failure
    const code = problem instanceof CliFailure ? problem.code : 2
    if (api) output({ schema: protocol, errors: [describe(problem)], code })
    else console.error(describe(problem))
    process.exitCode = code
  } else process.exitCode = result.success
}
