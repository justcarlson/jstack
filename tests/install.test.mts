import { expect } from "@effect/vitest"
import { realpathSync, symlinkSync, readlinkSync } from "node:fs"
import { cli, ok, root, test, env, interruptAtRename } from "./helpers.mts"
import { atomic, json, load, mkdir, parse, proc, read, stat, remove, type Doc } from "../src/cli.mts"
import { digest } from "../src/rig.mts"
import { marker, owns, resolveSkills } from "../src/skills.mts"
const script = "scripts/install.mjs"
const install = (d: string, ...args: string[]) => cli(d, script, ["--home", d, ...args])
const rig = { schema: "jstack.rig/1", lanes: { web: ["browser"] } }
const bundle = "/.local/share/jstack/rendered/plugin"
test("closure installs dependencies, rejects unknown skills and stock links run from anywhere", (d) => {
  const deps = ["code-review", "design-principles", "empirical-research", "project-goals"]
  expect(resolveSkills(["code-review"])).toEqual(deps)
  expect(install(d, "--client", "codex", "--only", "missing").status).toBe(2)
  mkdir(d + "/.codex")
  mkdir(d + "/.config/opencode")
  ok(proc([root + "/install.sh", "--home", d, "--only", "code-review"], "/", { env: env(d) }))
  for (const dir of ["/.codex", "/.config/opencode"])
    expect(realpathSync(d + dir + "/skills/project-goals")).toBe(root + "/skills/project-goals")
  expect(stat(d + "/.local/share/jstack/rendered/skills")).toBeUndefined()
})
test("copy, stale, conflict, retirement and uninstall respect ownership and local edits", (d) => {
  const dir = d + "/.codex/skills",
    pr = dir + "/code-review",
    run = (...args: string[]) =>
      install(d, "--client", "codex", "--mode", "copy", "--only", "code-review", "--no-deps", ...args)
  mkdir(pr)
  expect(run().status).toBe(1)
  remove(pr)
  const mark = (name: string) =>
    atomic(dir + "/" + name + "/" + marker, json({ source: root, skill: name, digest: "bad" }))
  mark("synced")
  const retired = ["full-send", "ship", "orchestrate", "investigate", "principles", "evolve"]
  for (const name of retired) symlinkSync(root + "/skills/" + name, dir + "/" + name)
  ok(run())
  ok(install(d, "--client", "codex"))
  for (const name of retired) expect(stat(dir + "/" + name)).toBeUndefined()
  ok(run())
  ok(run("--check"))
  expect(owns(pr)).toBe(true)
  expect(owns(dir + "/synced")).toBe(false)
  const info = load<Doc>(pr + "/" + marker)
  atomic(pr + "/" + marker, json({ ...info, version: "0" }))
  expect(run("--check").status).toBe(1)
  ok(run())
  for (const path of [pr + "/local", pr + "/local.mts"]) {
    atomic(path, "mine")
    for (const flags of [["--check"], [], ["--uninstall"]]) expect(run(...flags).status).toBe(1)
    expect(read(path)).toBe("mine")
    remove(path)
  }
  symlinkSync(pr, dir + "/renamed")
  expect(owns(dir + "/renamed")).toBe(false)
  atomic(pr + "/" + marker, json({ ...info, source: "." }))
  expect(owns(pr)).toBe(false)
  remove(pr + "/" + marker)
  symlinkSync(dir + "/synced/" + marker, pr + "/" + marker)
  expect(owns(pr)).toBe(false)
  remove(pr)
  ok(run())
  ok(install(d, "--client", "codex", "--uninstall"))
  expect(stat(pr)).toBeUndefined()
  expect(stat(dir + "/synced")).toBeDefined()
})
test("v1 API plans without writing, renders bounded overlays, reports drift and repairs owned entries only", (d) => {
  const dir = d + "/.codex/skills",
    entry = dir + "/project-goals",
    render = d + "/render",
    rigPath = d + "/rig.json"
  mkdir(dir)
  atomic(rigPath, json(rig))
  const selected = ["--rig", rigPath, "--render-dir", render, "--only", "project-goals", "--no-deps"]
  const api = (op: string, ...extra: string[]) => install(d, "--json-api", op, ...selected, ...extra)
  const plan = api("plan")
  expect(parse(plan.stdout)).toMatchObject({
    schema: "jstack.install/1",
    plugin_clients: ["claude", "antigravity"],
    overlay_cap: 1024,
    detected: { codex: true },
    rig_digest: digest(rig),
    marker,
    slots: expect.arrayContaining([
      expect.objectContaining({ name: "project-goals", has_slot: true, over_cap: false, owned: false }),
    ]),
  })
  expect(stat(render)).toBeUndefined()
  expect(stat(entry)).toBeUndefined()
  ok(api("render"))
  expect(stat(entry)).toBeUndefined()
  ok(api("apply"))
  ok(api("check"))
  expect(realpathSync(entry)).toBe(render + "/project-goals")
  expect(parse(ok(api("meta", "--inspect", entry)))).toMatchObject({ inspection: { owned: true } })
  atomic(rigPath, json({ ...rig, lanes: { web: ["playwright"] } }))
  expect(api("check").status).toBe(1)
  ok(api("apply", "--reconcile"))
  expect(read(entry + "/SKILL.md")).toContain("playwright")
  atomic(render + "/project-goals/local", "edit")
  expect(api("check").stdout).toContain("edited")
  ok(api("apply", "--reconcile"))
  ok(api("check"))
  remove(entry)
  ok(api("apply", "--reconcile"))
  expect(stat(entry)).toBeUndefined()
  remove(render + "/project-goals/" + marker)
  expect(api("render").status).toBe(1)
  atomic(rigPath, "{}")
  expect(api("apply").status).toBe(2)
})
test("managed hooks preserve paths and never clobber user hooks", (d) => {
  const hooks = d + "/my hooks",
    dirs = ["--hooks-dir=" + hooks, "--render-dir=" + d + "/my render"]
  const args = ["--client=codex", "--only=project-goals", "--install-hook", ...dirs]
  atomic(hooks + "/post-merge", "mine")
  expect(install(d, ...args).status).toBe(1)
  expect(read(hooks + "/post-merge")).toBe("mine")
  expect(read(hooks + "/post-checkout")).toContain(d + "/my render")
  ok(proc(["sh", hooks + "/post-checkout"], d, { env: env(d) }))
  expect(stat(d + "/.codex/hooks.json")).toBeUndefined()
})
test("a symlinked home and its real path share the same installed plugin", (d) => {
  const home = d + "/home",
    alias = d + "/alias"
  mkdir(home)
  symlinkSync(home, alias)
  ok(install(alias, "--client", "antigravity"))
  for (const dir of [alias, home]) ok(install(dir, "--client", "antigravity", "--check"))
})
test("twin install keeps the previous complete release reachable across an atomic generation switch", (d) => {
  const argv = ["--home", d, "--client", "antigravity"]
  const run = (...args: string[]) => cli(d, "scripts/install.mts", [...argv, ...args])
  const path = d + bundle,
    profile = d + "/.t3/userdata/providers/antigravity/one/config"
  mkdir(profile)
  mkdir(d + "/.gemini/config")
  ok(run())
  const first = readlinkSync(path)
  ok(run("--check"))
  expect(read(path + "/hooks/pre-tool-guard.mjs")).toMatch(/^#!\/usr\/bin\/env node/)
  for (const f of [
    "bin/jstack.mjs",
    "bin/jstack-guard.mjs",
    ".codex-plugin/plugin.json",
    "plugins/opencode/jstack-guard.ts",
  ])
    expect(stat(path + "/" + f)?.isFile()).toBe(true)
  expect(load(profile + "/plugins.json")).toMatchObject({
    entries: [{ path: d + "/.gemini/config/plugins" }],
  })
  atomic(d + "/.config/jstack/rig.json", json(rig))
  expect(cli(d, "scripts/install.mts", argv, "", interruptAtRename(d, path)).status).toBe(86)
  expect(readlinkSync(path)).toBe(first)
  expect(run("--check").status).toBe(1)
  ok(run())
  expect(readlinkSync(path)).not.toBe(first)
  expect(load(first + "/" + marker).bundle).toBe(true)
  expect(read(path + "/skills/project-goals/SKILL.md")).not.toBe(
    read(first + "/skills/project-goals/SKILL.md"),
  )
  ok(run("--check"))
  ok(run("--uninstall"))
  expect(stat(path)).toBeUndefined()
})
test("Claude registration is idempotent and cache digest drift triggers reinstall", (d) => {
  const run = (...args: string[]) => install(d, "--client", "claude", "--claude-bin", d + "/claude", ...args)
  const records = d + "/.claude/plugins/installed_plugins.json"
  expect(run().stderr).toContain("claude plugin marketplace add")
  const claude = `#!/bin/sh
echo "$*" >> calls
if [ "$2" = uninstall ]; then rm -f "${records}"; fi
`
  atomic(d + "/claude", claude, 0o755)
  ok(run())
  expect(read(d + "/calls")).toContain("plugin install jstack@jstack")
  const register = (path: string) =>
    atomic(records, json({ plugins: { "jstack@jstack": [{ installPath: path }] } }))
  register(d + bundle)
  ok(run("--check"))
  atomic(d + "/calls", "")
  ok(run())
  expect(read(d + "/calls")).toBe("")
  register(d + "/older")
  expect(run("--check").status).toBe(1)
  ok(run())
  expect(read(d + "/calls")).toContain("plugin uninstall")
  register(d + bundle)
  ok(run("--uninstall"))
  expect(stat(d + bundle)).toBeUndefined()
})
test("metadata and invalid JSON commands cannot write, even when clients are present", (d) => {
  mkdir(d + "/.codex")
  for (const args of [
    ["--json"],
    ["--json-api", "apply", "--client", "--uninstall"],
    ["--json-api", "apply", "--uninstall=false"],
    ["--json-api"],
    ["--json-api", "typo"],
    ["--json-api", "meta", "--oops"],
    ["meta", "--json", "--reconcile"],
  ]) {
    const r = install(d, ...args)
    expect(r.status).toBe(2)
    expect(parse(r.stdout)).toMatchObject({ schema: "jstack.install/1", code: 2 })
  }
  expect(parse(ok(install(d, "meta", "--json")))).toMatchObject({ operation: "meta", clients: ["codex"] })
  expect(stat(d + "/.codex/skills")).toBeUndefined()
})
test("a stale copy is never trusted through a symlinked marker or a foreign plugin", (d) => {
  const plugin = d + "/.gemini/config/plugins/jstack"
  mkdir(plugin)
  atomic(plugin + "/mine", "keep")
  const run = (...a: string[]) => install(d, "--client", "antigravity", ...a)
  expect(run().status).toBe(1)
  expect(run("--check").stdout).toContain("conflict")
  expect(run("--uninstall").status).toBe(1)
  expect(read(plugin + "/mine")).toBe("keep")
})
test("T3 profiles share one plugin path, omit linked configs and keep foreign entries", (d) => {
  const profile = d + "/.t3/userdata/providers/antigravity",
    config = d + "/.gemini/config"
  mkdir(config)
  mkdir(profile + "/a/config")
  mkdir(profile + "/b")
  symlinkSync(config, profile + "/b/config")
  const list = profile + "/a/config/plugins.json"
  atomic(list, json({ entries: [{ path: "/other" }] }))
  const result = parse(ok(install(d, "apply", "--json", "--client", "antigravity")))
  expect(result).toMatchObject({ plugin_dirs: [config + "/plugins", profile + "/a/config/plugins"] })
  expect(load(list).entries).toEqual([{ path: "/other" }, { path: config + "/plugins" }])
  expect(stat(config + "/plugins.json")).toBeUndefined()
  ok(install(d, "--client", "antigravity", "--uninstall"))
  expect(load(list).entries).toEqual([{ path: "/other" }])
})
test("over-cap overlays refuse the custom text and retain stock", (d) => {
  const tools = (i: number) => Array.from({ length: 8 }, (_, j) => `tool-${i}-${j}-padding-padding`)
  const lanes = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["lane" + i, tools(i)]))
  atomic(d + "/rig.json", json({ schema: "jstack.rig/1", lanes }))
  const r = install(d, "--client", "codex", "--only", "project-goals", "--no-deps", "--rig", d + "/rig.json")
  expect(r.status).toBe(1)
  expect(r.stderr).toContain("1024-byte cap")
  const stock = "/skills/project-goals/SKILL.md"
  expect(read(d + "/.codex" + stock)).toBe(read(root + stock))
})
test("Codex trusts only installed commands, repairs drift and preserves user slots on uninstall", (d) => {
  const bin = d + "/mock.mjs",
    file = d + "/.codex/hooks.json",
    state = d + "/.codex/state"
  const user = { hooks: [{ type: "command", command: "echo user" }] }
  atomic(file, json({ hooks: { Stop: [user] } }))
  atomic(state, "{}")
  const server = `#!/usr/bin/env node
import fs from "node:fs"
import {createInterface} from "node:readline"
const sourcePath=process.env.CODEX_HOME+"/hooks.json", state=process.env.CODEX_HOME+"/state"
const trust=JSON.parse(fs.readFileSync(state))
for await (const line of createInterface({input:process.stdin})) {
  const {method,id,params}=JSON.parse(line)
  if (!id) continue
  if (method==="config/batchWrite") {
    for(const {keyPath,value} of params.edits) {
      const key=keyPath.split('"')[1]
      if(value===null) delete trust[key]
      else trust[key]=value
    }
    fs.writeFileSync(state,JSON.stringify(trust))
  }
  const hooks=Object.entries(JSON.parse(fs.readFileSync(sourcePath)).hooks).flatMap(([eventName,groups])=>
    groups.map(({hooks:[{command}]},i)=>{
      const key=sourcePath+":"+eventName.replace(/[A-Z]/g,c=>"_"+c.toLowerCase()).slice(1)+":"+i+":0"
      const trustStatus=!trust[key]?"untrusted":trust[key]===command?"trusted":"modified"
      return {key,sourcePath,eventName,command,currentHash:command,trustStatus,enabled:trust[key]!==false}
    }))
  console.log(JSON.stringify({id,result:{data:[{hooks}]}}))
}`
  atomic(bin, server, 0o755)
  const args = ["--home", d, "--client", "codex", "--hooks-only", "--codex-bin", bin]
  const api = (op: string) => cli(d, script, [...args, "--json-api", op])
  for (const op of ["apply", "check"]) ok(api(op))
  expect(stat(d + "/.codex/skills")).toBeUndefined()
  const { hooks } = load<{ hooks: Record<string, Doc[]> }>(file)
  expect(hooks.PreToolUse?.[0]?.matcher).toBe(".*")
  const slots = ["post_compact:0", "pre_tool_use:0", "stop:1"]
  expect(Object.keys(load(state)).sort()).toEqual(slots.map((slot) => file + ":" + slot + ":0"))
  const prior = { [file + ":stop:0:0"]: "echo user" }
  const modified = { [file + ":stop:1:0"]: "old" }
  atomic(state, json({ ...prior, ...modified }))
  const drift = api("check")
  expect(drift.status).toBe(1)
  for (const status of ["untrusted", "modified"]) expect(drift.stdout).toContain(status)
  for (const op of ["reconcile", "check"]) ok(api(op))
  atomic(state, json({ ...load<Doc>(state), ...modified, [file + ":post_compact:0:0"]: false }))
  expect(cli(d, script, [...args, "--uninstall"], "", interruptAtRename(d, file)).status).toBe(86)
  expect(load(state)).toEqual(prior)
  ok(cli(d, script, [...args, "--uninstall"]))
  expect(load(state)).toEqual(prior)
  expect(load(file)).toEqual({ hooks: { Stop: [user] } })
})
