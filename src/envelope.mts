import type { Doc } from "./cli.mts"
export type Client = "claude" | "antigravity" | "codex" | "opencode"
export function client(p: Doc): Client {
  if (p.client === "codex" || p.client === "opencode" || p.client === "antigravity" || p.client === "claude")
    return p.client
  if ("turn_id" in p || "permission_mode" in p) return "codex"
  return "toolCall" in p ||
    (!p.tool_name &&
      ["conversationId", "hookEventName", "workspacePaths", "continuationActive", "terminationReason"].some(
        (k) => k in p,
      ))
    ? "antigravity"
    : "claude"
}
export function envelope(kind: Client, reason: string | undefined, postCompact = false) {
  if (kind === "opencode" || kind === "antigravity")
    return reason ? { decision: "deny", reason } : { decision: "allow" }
  if (reason && postCompact) return { continue: false, stopReason: reason }
  if (reason)
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }
}
