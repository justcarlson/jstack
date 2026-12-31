import * as fs from "node:fs"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { homedir } from "node:os"
import { join, dirname, resolve, basename, delimiter } from "node:path"
import { Effect, Predicate, Result } from "effect"
import {
  args,
  attempt,
  ensure,
  load,
  read,
  record,
  docs,
  compact,
  parse,
  type Doc,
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
import { acquire } from "../src/lock.mts"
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

export { loadRig as load_rig, digest as rig_digest, render as render_text } from "../src/rig.mts"
export {
  hasSlot as has_slot,
  isRenderedDir as is_rendered_dir,
  renderState as render_state,
  renderSkill as render_skill,
} from "../src/skills.mts"

// Retire only known v2 and v3 entries owned by this checkout.
const retiredSkills = new Set(
  "principles investigate ship orchestrate evolve oc-sandbox babysit-pr bug ci-retro council distill epic file-pr full-send full-stop hill-climb hindsight hindsight-setup jstack-setup leaving-pr-comments model-protocol modernize no-prose pr prove shift-left sol-loop swarm t3-ids t3-launch-worktrees takeover".split(
    " ",
  ),
)
const legacy = "jstack.install/1",
  plugins = ["claude", "antigravity"],
  clients = [...plugins, "codex", "opencode"]
export async function runInstaller() {
  const options = Result.try(() => {
    const parsed = args(
      "home only mode rig client render-dir bundle-dir claude-bin codex-bin hooks-dir json-api schema inspect",
      "check reconcile uninstall install-hook hooks-only no-deps json help",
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
  const hooksOnly = a.has("hooks-only")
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
  function codexBinary() {
    const requested = a.get("codex-bin", process.env.JSTACK_CODEX_BIN || "codex")
    const dirs = process.env.PATH?.split(delimiter) ?? []
    if (requested === "codex") dirs.push(join(home, ".local/bin"))
    return (requested.includes("/") ? [resolve(requested)] : dirs.map((d) => resolve(d, requested))).find(
      (file) =>
        attempt(() => {
          fs.accessSync(file, fs.constants.X_OK)
          return fs.statSync(file).isFile()
        }),
    )
  }

  type CodexSlot = { event: string; index: number; command: string }
  type Rpc = (method: string, params: Doc) => Promise<Doc>
  async function withCodex(binary: string, dir: string, run: (call: Rpc) => Promise<void>) {
    const child = spawn(binary, ["app-server", "--listen", "stdio://"], {
      cwd: dir,
      env: { ...process.env, HOME: home, CODEX_HOME: dir },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 15000,
      killSignal: "SIGKILL",
    })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    child.on("error", () => child.stdout.destroy())
    child.stdin.on("error", () => child.kill())
    let sequence = 0
    const call: Rpc = async (method, params) => {
      const id = method === "initialized" ? undefined : ++sequence
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      if (!id) return {}
      for (;;) {
        const next = await lines.next()
        ensure(!next.done, "Codex app-server closed during " + method)
        const message = parse<Doc>(next.value)
        if (message.id !== id) continue
        ensure(!message.error && Predicate.isObject(message.result), "Codex " + method + " failed")
        return message.result
      }
    }
    async function session() {
      await call("initialize", {
        clientInfo: { name: "jstack", version },
        capabilities: { experimentalApi: true },
      })
      await call("initialized", {})
      await run(call)
    }
    await session().finally(() => child.stdin.end())
  }

  // Match a complete invocation, never a path embedded in someone else's command.
  function guardCommand(value: unknown) {
    const command = str(record(value).command)
    const args =
      /^node\s+(?:"((?:[^"\\]|\\.)+)"|'([^']+)'|([^\s"';&|]+))(?:\s+(pre-tool|post-compact|stop))?$/.exec(
        command,
      )
    if (record(value).type !== "command" || !args) return
    const path = args[1] ?? args[2] ?? args[3]!
    if (
      basename(path) === "jstack-guard.mjs" ||
      /(?:^|\/)hooks\/(?:pre-tool|stop-proof)-guard\.mjs$/.test(path)
    )
      return command
  }

  async function listedHooks(call: Rpc, file: string, entries: CodexSlot[]) {
    const { data } = await call("hooks/list", { cwd: dirname(file) })
    const result = record(array(data)[0]).hooks
    ensure(Array.isArray(result), "Invalid Codex hooks/list response")
    const hooks = docs(result)
    return entries.map(({ event, index, command }) => {
      // Codex reports camelCase event names but embeds snake_case in state keys.
      const name = event.replace(/[A-Z]/g, (s) => "_" + s.toLowerCase()).slice(1)
      const key = file + ":" + name + ":" + index + ":0"
      const hook = hooks.find(
        (h) =>
          h.sourcePath === file &&
          h.key === key &&
          h.command === command &&
          str(h.eventName).toLowerCase() === event.toLowerCase(),
      )
      return { event, key, hook }
    })
  }

  async function codexHooks(inspect: (name: string, state: string) => void, log: (line: string) => void) {
    const dir = real(resolve(targets.codex!)),
      file = join(dir, "hooks.json")
    const exists = stat(file)
    ensure(!exists || exists.isFile(), file + ": conflict")
    const original = exists ? read(file) : undefined
    const data = original === undefined ? {} : parse<Doc>(original)
    ensure(
      Predicate.isObject(data) && (!("hooks" in data) || Predicate.isObject(data.hooks)),
      file + ": invalid hooks",
    )
    const events = record(data.hooks)
    const slots: CodexSlot[] = [],
      retired: CodexSlot[] = []
    const script = join(root, "bin/jstack-guard.mjs").replace(/["\\$`]/g, "\\$&")
    let changed = false
    for (const [event, action, timeout] of [
      ["PreToolUse", "pre-tool", 10],
      ["PostCompact", "post-compact", 10],
      ["Stop", "stop", 15],
    ] as const) {
      ensure(!(event in events) || Array.isArray(events[event]), file + ": invalid " + event)
      const groups = array(events[event])
      const command = 'node "' + script + '" ' + action
      const wanted = {
        ...(event === "PreToolUse" ? { matcher: ".*" } : {}),
        hooks: [{ type: "command", command, timeout }],
      }
      const owned: CodexSlot[] = []
      for (const [index, group] of groups.entries()) {
        const handlers = array(record(group).hooks)
        const existing = handlers.map(guardCommand).find(Boolean)
        if (!existing) continue
        ensure(handlers.length === 1, file + ": mixed hook group at " + event + "[" + index + "]")
        owned.push({ event, index, command: existing })
      }
      if (uninstall && !owned.length) continue
      const index = owned[0]?.index ?? groups.length
      const state = !owned.length
        ? "missing"
        : owned.length === 1 && compact(groups[index]) === compact(wanted)
          ? "ok"
          : "drift"
      if (check) inspect(file + " " + event, state)
      if (!uninstall) {
        slots.push({ event, index, command })
        groups[index] = wanted
      }
      // Codex uses both indices in the trust key. Leave an empty group before any later user group.
      for (const slot of owned.slice(uninstall ? 0 : 1).reverse()) {
        retired.push(slot)
        if (slot.index === groups.length - 1) groups.pop()
        else groups[slot.index] = { hooks: [] }
      }
      if (groups.length) events[event] = groups
      else delete events[event]
      changed ||= uninstall || state !== "ok"
    }
    if (api === "plan" || (!slots.length && !retired.length)) return
    const binary = codexBinary()
    if (!binary) log("Codex executable unavailable. Hook trust was not verified.")
    let expected = original
    function unchanged() {
      ensure((stat(file) ? read(file) : undefined) === expected, file + ": changed during installation")
    }
    async function trust(entries: CodexSlot[], removing: boolean) {
      if (!binary || !entries.length || expected === undefined) return
      await withCodex(binary, dir, async (call) => {
        let rows = await listedHooks(call, file, entries)
        unchanged()
        if (!check) {
          const edits = rows.flatMap(({ key, hook }) => {
            if (!hook) return []
            const editable = removing
              ? hook.trustStatus !== "untrusted" || hook.enabled === false
              : hook.enabled !== false &&
                str(hook.currentHash) &&
                (hook.trustStatus === "modified" || hook.trustStatus === "untrusted")
            if (!editable) return []
            const keyPath = "hooks.state." + JSON.stringify(key) + (removing ? "" : ".trusted_hash")
            return [{ keyPath, value: removing ? null : hook.currentHash, mergeStrategy: "upsert" }]
          })
          if (edits.length) {
            ensure(!stat(join(dir, "config.toml"))?.isSymbolicLink(), "Codex config.toml is a symlink")
            await call("config/batchWrite", { edits })
            rows = await listedHooks(call, file, entries)
            unchanged()
          }
        }
        for (const { event, hook } of rows) {
          const state = hook?.enabled === false ? "disabled" : str(hook?.trustStatus) || "missing"
          if (!removing) inspect("codex: " + event + " trust", state === "trusted" ? "ok" : state)
          else ensure(state === "untrusted", "Could not retire " + event + " hook state: " + state)
        }
      })
    }
    // Retire trust while the old file still proves slot ownership, then list the published definitions.
    if (!check && changed) {
      await trust(retired, true)
      unchanged()
      if (Object.keys(events).length) data.hooks = events
      else delete data.hooks
      if (Object.keys(data).length) {
        expected = json(data)
        atomic(file, expected)
      } else fs.unlinkSync(file)
      log(file + (uninstall ? ": removed jstack hooks" : ": installed jstack hooks"))
    }
    await trust(slots, false)
  }

  async function execute() {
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
    const rig = !hooksOnly && !uninstall && fs.existsSync(rigPath) ? loadRig(rigPath) : null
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
    const chosen = (client === "all" ? clients.filter((c) => detected[c]) : [client]).filter(
      (c) => !hooksOnly || c === "codex",
    )
    ensure(!hooksOnly || client === "all" || client === "codex", "--hooks-only requires Codex", 2)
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
    const names = hooksOnly ? [] : uninstall ? picked : resolveSkills(picked, !a.has("no-deps"))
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
    const slots = (hooksOnly ? [] : available)
      .map((n) => slot(n, renderRoot, rig ?? {}, rigDigest))
      .filter((s) => s.has_slot)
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
          renderSkill(s.name, rig, rigDigest, renderRoot)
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
          path +
            ": " +
            (state === "ok" ? "ok" : "installed (" + desired + (target ? ", rendered" : "") + ")"),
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
      const args = [
        "client",
        "mode",
        "home",
        "rig",
        "render-dir",
        "bundle-dir",
        "claude-bin",
        "codex-bin",
        "only",
      ]
        .filter((k) => a.has(k))
        .flatMap((k) => [
          "--" + k,
          ["client", "mode", "claude-bin", "codex-bin", "only"].includes(k) ? a.get(k) : resolve(a.get(k)),
        ])
      if (hooksOnly) args.push("--hooks-only")
      if (a.has("no-deps")) args.push("--no-deps")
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
      if (chosen.includes("codex") && (hooksOnly || !a.has("only"))) await codexHooks(inspect, log)
      for (const c of chosen) if (!hooksOnly && !plugins.includes(c)) skillsFor(c)
      if (a.has("install-hook")) hooks()
    }
    const code = errors.length ? 1 : 0
    if (api) output({ ...meta, lines, errors, code })
    return code
  }
  if (a.has("help"))
    console.log(
      "install.sh [--client all|codex|opencode|antigravity|claude] [--only LIST|--hooks-only] [--codex-bin PATH] [--mode symlink|copy] [--check|--reconcile|--uninstall] [--json-api meta|plan|check|render|apply|reconcile] [--schema jstack.install/1|jstack.install/2]",
    )
  else {
    const install = Effect.gen(function* () {
      if (!check) {
        for (const file of [
          join(home, ".local/share/jstack/install.lock"),
          join(dirname(bundle), "." + basename(bundle) + ".lock"),
        ])
          yield* Effect.acquireRelease(Effect.try({ try: () => acquire(file), catch: (e) => e }), (release) =>
            Effect.sync(release),
          )
      }
      return yield* Effect.tryPromise({ try: execute, catch: (e) => e })
    })
    const result = await Effect.runPromise(Effect.result(Effect.scoped(install)))
    if (Result.isFailure(result)) {
      const problem = result.failure
      const code = problem instanceof CliFailure ? problem.code : 2
      if (api) output({ schema: protocol, errors: [describe(problem)], code })
      else console.error(describe(problem))
      process.exitCode = code
    } else process.exitCode = result.success
  }
}

if (import.meta.main && basename(import.meta.filename) === "install.mts") await runInstaller()
