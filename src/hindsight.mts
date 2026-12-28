export const LABELS = {
  claude_code: "Claude Code",
  codex: "Codex CLI",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
}
export const PATTERNS = {
  claude_code: [
    ["parent", ".claude/projects/*/*.jsonl"],
    ["subagent", ".claude/projects/*/*/subagents/*.jsonl"],
  ],
  codex: [
    ["session", ".codex/sessions/**/rollout-*.jsonl*"],
    ["session", ".codex/archived_sessions/**/rollout-*.jsonl*"],
  ],
  antigravity: [
    ["session", ".gemini/**/transcript.jsonl"],
    [
      "session",
      ".t3/userdata/providers/antigravity/*/antigravity-acp/brain/*/.system_generated/logs/transcript.jsonl",
    ],
  ],
  pi: [["session", ".pi/agent/sessions/*/*.jsonl"]],
}
export const CODEX_WORLD_STATE_STATIC_KEYS = [
  "agents_md",
  "apps_instructions",
  "environments_instructions",
  "host_skills",
  "managed_developer_instructions",
  "plugins_instructions",
  "skills",
  "tools",
  "top_level_tools",
]
export const STATIC_ATTACHMENT_TYPES = ["instructions", "mcp_instructions_delta", "sandbox_instructions"]
export const STATIC_REMINDER_PREFIX = "<system-reminder>\nCodebase and user instructions are shown below."
export const WORKSPACE_RE = new RegExp(
  "gmail|google[-_]|(?:drive|calendar|docs|sheets|slides|tasks|workspace)mcp|(?:mcp|people|calendar|drive|docs|sheets|slides|tasks)\\.googleapis\\.com|gwscli",
  "i",
)
export const SECRET_VALUE_RE = new RegExp(
  "(?:^|\\b)(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|Bearer\\s+[A-Za-z0-9._~+/=-]{12,})|-----BEGIN [A-Z ]*PRIVATE KEY-----",
  "",
)
