import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"

// Structural subset of the OpenCode 2.6.7 promise API. No client SDK in a plugin cache.
type Hook<Name extends string, Event> = {
  hook(name: Name, handler: (event: Event) => void): Promise<unknown>
}
type Context = {
  tool: Hook<"execute.before", { tool: string; input: unknown }>
  permission: Hook<
    "evaluate",
    { action: string; resources: readonly string[]; effect: string; message?: string }
  >
  session: Hook<"compaction", unknown>
}
const guard = fileURLToPath(new URL("../../bin/jstack-guard.mjs", import.meta.url))
function check(tool: string, args: unknown, mode = "pre-tool", preview = false) {
  const result = spawnSync("node", [guard, mode, ...(preview ? ["--evaluate-only"] : [])], {
    input: JSON.stringify({ client: "opencode", tool, args, cwd: process.cwd() }),
    timeout: 8000,
    encoding: "utf8",
  })
  return result.status === 0 && result.stdout.trim() === '{"decision":"allow"}'
}

export const policy = {
  policies: [
    "shell:git commit *--no-verify*",
    "shell:git commit -n*",
    "shell:git push *--no-verify*",
    "shell:gh pr merge *--admin*",
  ].map((resource) => ({ action: "tool.use", resource, effect: "deny" })),
}

export default {
  id: "jstack.guard",
  async setup(ctx: Context) {
    await ctx.tool.hook("execute.before", (event) => {
      assert(check(event.tool, event.input), "jstack denied this tool or could not verify it")
    })
    await ctx.permission.hook("evaluate", (event) => {
      for (const resource of event.resources) {
        const args = ["bash", "shell"].includes(event.action) ? { command: resource } : { path: resource }
        if (!check(event.action, args, "pre-tool", true)) {
          event.effect = "deny"
          event.message = "jstack policy denied this resource"
          return
        }
      }
    })
    await ctx.session.hook("compaction", () => {
      assert(check("", {}, "post-compact"), "jstack worker limit or guard error")
    })
  },
}
