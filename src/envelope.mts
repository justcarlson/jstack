import type { Doc } from "./cli.mts"
export type Client = "claude" | "antigravity" | "codex" | "opencode"
export function client(p: Doc): Client {
  if (p.client === "codex" || p.client === "opencode" || p.client === "antigravity" || p.client === "claude")
    return p.client
  return "toolCall" in p ||
    (!p.tool_name &&
      ["conversationId", "hookEventName", "workspacePaths", "continuationActive", "terminationReason"].some(
        (k) => k in p,
      ))
    ? "antigravity"
    : "claude"
}
export function envelope(kind: Client, reason: string | undefined) {
  if (kind === "opencode" || kind === "antigravity")
    return reason ? { decision: "deny", reason } : { decision: "allow" }
  if (reason)
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }
}
