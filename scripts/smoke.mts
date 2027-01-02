import { cpSync, globSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { join, resolve, dirname } from "node:path"
import { atomic, ensure, json, proc, temporary } from "../src/cli.mts"

const root = resolve(import.meta.dirname, "..")
temporary((home) => {
  const cache = join(home, "marketplace cache/jstack")
  const env = {
    HOME: home,
    PATH: home + ":" + dirname(process.execPath) + ":/usr/bin:/bin",
    NODE_PATH: "",
    npm_config_offline: "true",
    COREPACK_ENABLE_NETWORK: "0",
  }
  const offline = join(home, "offline.mjs")
  atomic(
    offline,
    `import {Socket} from 'node:net'
const denied = () => {console.error("offline smoke attempted network access");process.exit(70)}
Socket.prototype.connect = denied
globalThis.fetch = denied
`,
  )
  function check(argv: string[], input = "", isolated = true) {
    const result = proc(argv, "/", {
      env: isolated ? { ...env, NODE_OPTIONS: "--import=" + offline } : env,
      input,
    })
    ensure(result.status === 0, argv.join(" ") + " " + result.stderr + result.stdout)
    return result.stdout
  }
  check([join(root, "install.sh"), "--home", home, "--client", "antigravity"])
  const bundle = realpathSync(join(home, ".gemini/config/plugins/jstack"))
  cpSync(bundle, cache, { recursive: true })
  ensure(
    !globSync(["**/node_modules", "**/*.mts", "**/*.py"], { cwd: cache }).length,
    "cache contains build inputs",
  )
  const main = join(cache, "bin/jstack.mjs")
  ensure(check([main, "doctor", "--json"]).includes('"full_install": true'), "incomplete copied install")
  const partial = join(home, "partial/bin/jstack.mjs")
  cpSync(main, partial)
  const diagnosis = proc([process.execPath, partial, "doctor"], "/", { env })
  ensure(diagnosis.status === 1 && diagnosis.stdout.includes("npx skills add"), "missing runtime diagnosis")
  check([main, "gate", "proof", "self-test"])
  check([main, "wave", "self-test"])
  check([main, "gate", "prose", "--root", root])
  check([main, "gate", "guardrails", "repo-compliance", "--root", root])
  const pre = [join(cache, "hooks/pre-tool-guard.mjs")]
  for (const [command, reason] of [
    ["gh repo create sample", "--template <owner/repo>"],
    ["gh repo create sample --source .", ""],
    ["rm /opt/t3code/main.js", "installed host application"],
    ["cat /opt/t3code/main.js", ""],
  ] as const) {
    const args = { command }
    for (const event of [
      { tool_name: "Bash", tool_input: args },
      { toolCall: { name: "run_command", args } },
      { turn_id: "t", tool_name: "Bash", tool_input: args },
      { client: "opencode", tool: "bash", args },
    ]) {
      const reply = check(pre, json({ ...event, cwd: root })).trim()
      ensure(reason ? reply.includes(reason) : !reply || reply === '{"decision":"allow"}', command)
    }
  }
  check([main, "eval", "scenarios", "--self-test"])
  check([join(cache, "bin/jstack-guard.mjs"), "self-test"])
  check([
    process.execPath,
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict"
    import {readFileSync} from "node:fs"
    import adapter, {policy} from ${JSON.stringify(pathToFileURL(join(cache, "plugins/opencode/jstack-guard.ts")).href)}
    const events = {}
    const api = {async hook(k, f) { events[k] = f }}
    await adapter.setup({tool: api, permission: api, session: api})
    assert(policy.policies.every(p => p.action === "tool.use" && p.effect === "deny"))
    const command = "git commit -n"
    events["execute.before"]({tool:"bash", input:{command:"git status"}})
    assert.throws(() => events["execute.before"]({tool:"bash", input:{command}}), /jstack denied/)
    const event = { action:"shell", resources:[command] }
    events.evaluate(event)
    assert.equal(event.effect, "deny")
    events.compaction()
    const load = file => JSON.parse(readFileSync(${JSON.stringify(cache + "/")} + file))
    const { hooks } = load(load(".codex-plugin/plugin.json").hooks)
    for (const name of ["PreToolUse", "PostCompact", "Stop"]) {
      const command = hooks[name][0].hooks[0].command
      assert(command.includes("CLAUDE_PLUGIN_ROOT"))
      assert(command.endsWith(name === "Stop" ? 'stop-proof-guard.mjs"' : 'pre-tool-guard.mjs"'))
    }
  `,
  ])
  for (const args of [
    ["wave", "climb"],
    ["wave", "checkpoint"],
    ["rig"],
    ["gate", "spec"],
    ["gate", "distill"],
    ["gate", "prose"],
    ["gate", "guardrails"],
  ])
    check([main, ...args, "self-test"])
  check([main, "eval", "discover", "--home", home, "--no-gh"])
  atomic(
    join(home, "gh"),
    `#!/bin/sh
case "$2" in
  graphql) echo '{"data":{"repository":{"pullRequest":{"state":"MERGED","url":"fixture"}}}}';;
  -H) echo '{"workflow_runs":[]}' ;;
  *) exit 1 ;;
esac
`,
    0o755,
  )
  ensure(check([main, "ship", "wait", "7", "--repo", "example/repo"]).includes("merged"), "PR fixture")
  ensure(check([main, "eval", "ci-timings", "example/repo"]).includes("0 runs"), "CI fixture")
  const cases = [
    [
      "guard",
      json({ tool_name: "execute", tool_input: { code: "tools.t3.delegate_task(dynamic)" } }),
      "deny",
    ],
    ["pre-tool", json({ tool_name: "Bash", tool_input: { command: "git push origin HEAD:main" } }), "deny"],
    ["stop-proof", json({ conversationId: "test", workspacePaths: ["/"] }), "allow"],
  ] as const
  for (const [name, payload, want] of cases) {
    const hook =
      name === "guard"
        ? [join(cache, "bin/jstack-guard.mjs"), "pre-tool"]
        : [join(cache, "hooks", name + "-guard.mjs")]
    ensure(check(hook, payload).includes(want), "offline " + name + " decision")
    const coldProcessTimes = Array.from({ length: 31 }, () => {
      const t = performance.now()
      const result = check([process.execPath, ...hook], payload, false)
      const elapsed = performance.now() - t
      ensure(result.includes(want), "unexpected " + name + " response")
      return elapsed
    }).sort((a, b) => a - b)
    const median = coldProcessTimes[15]!
    console.log(
      name +
        " cold start (31 processes) p50 " +
        median.toFixed(1) +
        " ms, p95 " +
        coldProcessTimes[29]!.toFixed(1) +
        " ms",
    )
    ensure(median < 60, name + " median cold start exceeded 60 ms")
  }
  console.log("offline plugin cache from / passed on " + process.version)
})
