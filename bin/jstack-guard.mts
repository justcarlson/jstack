import { Result } from "effect"
import { ensure, exec, proc, read, describe, temporary } from "../src/cli.mts"
import { debt } from "../src/debt.mts"
import { guardActions } from "../src/contracts/guard.mts"
import { stop } from "../src/hook-input.mts"
import { hook } from "../src/hook.mts"
import { evaluate, response } from "../src/guard.mts"

const result = Result.try(() => {
  const [action, phase] = process.argv.slice(2)
  if (action === "self-test") {
    for (const [command, blocked] of [
      ["git commit -n", true],
      ["git push origin fix", false],
      ["gh pr merge $(echo --admin)", true],
    ] as const)
      ensure(Boolean(evaluate({ tool_name: "Bash", tool_input: { command } }, {})) === blocked, command)
    const codex = { turn_id: "turn", hook_event_name: "PreToolUse" }
    const bash = { ...codex, tool_name: "Bash", tool_input: { command: "git push origin main" } }
    ensure(response(bash, {})?.hookSpecificOutput?.permissionDecision === "deny", "Codex PreToolUse")
    const command = "*** Begin Patch\n*** Add File: file\n+JSTACK_HUMAN_BREAK_GLASS\n*** End Patch"
    temporary((HOME) => {
      const patch = { ...codex, cwd: HOME, tool_name: "apply_patch", tool_input: { command } }
      ensure(!response(patch, {}) && response(patch, { JSTACK_ALLOWED_GLOBS: "src/**" }), "Codex patch")
      const env = { HOME, T3CODE_THREAD_ID: "thread:subagent:self-test" }
      const compact = () => response({ ...codex, hook_event_name: "PostCompact" }, env)
      for (let i = 0; i < 3; i++) ensure(!compact(), "early compaction denial")
      const reply = compact()
      ensure(reply?.continue === false && reply.stopReason && !reply.hookSpecificOutput, "Codex PostCompact")
    })
    console.log("ok: guard")
  } else if (action === "check-git-hook") {
    if (process.env.JSTACK_HUMAN_BREAK_GLASS === "1") return
    if (phase === "pre-push") {
      for (const line of read(0).trim().split("\n").filter(Boolean)) {
        const refs = line.split(/\s+/)
        ensure(
          refs.length === 4 && refs[2]!.startsWith("refs/") && !/^refs\/heads\/(main|master)$/.test(refs[2]!),
          "invalid or protected push destination",
        )
      }
    } else {
      ensure(!phase || phase === "pre-commit", "expected pre-commit or pre-push")
      const staged = proc(["git", "diff", "--cached", "--check"])
      ensure(staged.status === 0, staged.stderr || staged.stdout || "invalid staged changes")
      const root = exec(["git", "rev-parse", "--show-toplevel"])
      if (
        exec(["git", "ls-files", "--", "debt.md"], root) ||
        !proc(["git", "cat-file", "-e", "HEAD:debt.md"], root).status
      )
        debt(root, "debt.md", undefined, true)
    }
  } else {
    ensure(
      action && guardActions.some((word) => word === action),
      "expected pre-tool, post-compact, stop, check-git-hook or self-test",
    )
    if (action === "stop") stop()
    else hook(action)
  }
})
if (Result.isFailure(result)) {
  console.error(describe(result.failure))
  process.exitCode = 1
}
