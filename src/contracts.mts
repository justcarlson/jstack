export const canonical = [
  [
    "ship",
    [
      "every finding starts as **decline**",
      "deleting unregenerable data",
      "cap `@codex review` at 1 batched re-run",
      "## council (explicit-only)",
    ],
  ],
  ["project-goals", ["## refusal and avoidance", "## verification surfaces", "## ladder"]],
  ["investigate", ["## upstream reproduction"]],
  ["orchestrate", ["## worker briefs", "## lazy grouping", "## read-only scour and refutation"]],
  ["evolve", ["## hindsight setup", "## jstack setup", "## no-prose"]],
  ["principles", ["# build the lever", "# the fence and debt"]],
] as const

export const headings = {
  ship: [
    "Authority",
    "Review readiness",
    "Full stop",
    "Council (explicit-only)",
    "Modernize",
    "Takeover",
    "Upstream bug",
    "Review ledger",
  ],
  orchestrate: ["Dispatch", "Worker briefs", "Hill-climb"],
  evolve: ["Hindsight", "Hindsight setup", "Jstack setup", "No-prose", "Distill", "CI retro", "Shift left"],
  "project-goals": ["Ladder", "Packet", "Refusal and avoidance"],
  investigate: ["Upstream reproduction"],
}
export const rigSlots: Record<string, string> = {
  orchestrate: "roles",
  ship: "review-roles",
  "project-goals": "rig",
}
export const invariants = [
  ["Never push to `main` or `master`", "hooks/pre-tool-guard.mjs"],
  ["Never edit GitHub rulesets or branch protection", "hooks/pre-tool-guard.mjs"],
  ["Never run `gh auth token` or `--show-token`", "hooks/pre-tool-guard.mjs"],
  ["Never commit or push with `--no-verify` / `git commit -n`", "hooks/pre-tool-guard.mjs"],
  ["Never merge with `--admin`", "hooks/pre-tool-guard.mjs"],
  ["Never ungroup or move a thread out of its group", "hooks/pre-tool-guard.mjs"],
  ["Delegated children never call `watch_pull_request`", "hooks/pre-tool-guard.mjs"],
  ["Worktree `t3_thread_launch` supplies `baseRef`", "hooks/pre-tool-guard.mjs"],
  ["Codex non-OpenAI delegation and shell model bypasses", "bin/jstack-guard.mjs"],
  ["Worker file-scope isolation (`JSTACK_ALLOWED_GLOBS`)", "hooks/pre-tool-guard.mjs"],
  ["Wave admission, lease binding, and deterministic gate", "bin/jstack.mjs", "bin/jstack-guard.mjs"],
  ["Worker tool and compaction limits", "bin/jstack-guard.mjs", "bin/jstack.mjs"],
  ["Single canonical owner and reference byte ratchet", "scripts/validate-skills.mjs", "size-budget.json"],
  ["Liveness `checked` requires completed nonempty search", "bin/jstack.mjs"],
  ["Distill cuts must not grow `slop_signals`", "bin/jstack.mjs"],
  ["Keep `.climb/` and `holdout.pin_files` untracked", "bin/jstack.mjs"],
  ["No secrets in `~/.config/hindsight/sources.json`", "bin/jstack.mjs"],
  ["No secrets or dangling aliases in `rig.json`", "bin/jstack.mjs"],
  ["Metered workers require snapshot endpoint and private auth", "bin/jstack.mjs"],
  ["Disjoint wave scopes and brief token cap", "bin/jstack.mjs"],
  ["Proof packet, guard replay, mutation, and test-bar checks", "bin/jstack.mjs", "scripts/test-budget.mjs"],
  ["PR body shape and `## Review ledger` schema", "bin/jstack.mjs"],
  ["Review bot and CI readiness without duplicate watchers", "bin/jstack.mjs"],
  ["Every suppression has an unexpired owner and reason", "bin/jstack.mjs", "bin/jstack-guard.mjs"],
] as const
