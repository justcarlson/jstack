export const canonical = [
  [
    "sol-loop",
    ["every finding starts as **decline**", "never upgrade a nit to", "once `verdict: approve` arrives"],
  ],
  [
    "full-send",
    [
      "disable auto-merge (`gh pr merge --disable-auto`)",
      "once every non-ci gate passes on the final head",
      "deleting unregenerable data",
      "deleting data that cannot be regenerated",
      "touching production or a host outside",
    ],
  ],
  [
    "prove",
    [
      "never bypass a `full-send` gate, captcha",
      "never route around these. record them with `block --class`",
      "proof and tests are different things",
      "source-text greps:",
    ],
  ],
  [
    "t3-launch-worktrees",
    ["never `ungroup` or move a thread", "passes the group on through `t3_thread_launch`"],
  ],
  [
    "babysit-pr",
    ["codex-review-state:v1", "cap `@codex review` at 1 batched re-run", "post at most one `@codex review`"],
  ],
  ["swarm", ["default to real: false", "lossless research / audit swarm", "lossless swarm (4 stages)"]],
  [
    "council",
    [
      "explicit-only: run `council` only when the user explicitly asks",
      "bring in your configured council delegates",
      "`<= 6/10` for missing/stale/mocked proof",
      "cap: 2 rounds",
    ],
  ],
  ["no-prose", ["architecture -> types/lint -> test -> prose"]],
  [
    "leaving-pr-comments",
    ["prefix every agent-authored comment", "if the harness does not expose a model name"],
  ],
] as const
export const invariants = [
  ["Never merge with `--admin`", "hooks/pre-tool-guard.mjs"],
  ["Never ungroup or move a thread out of its group", "hooks/pre-tool-guard.mjs"],
  ["Delegated children never call `watch_pull_request`", "hooks/pre-tool-guard.mjs"],
  ["Worktree `t3_thread_launch` supplies `baseRef`", "hooks/pre-tool-guard.mjs"],
  ["Worker file-scope isolation (`JSTACK_ALLOWED_GLOBS`)", "hooks/pre-tool-guard.mjs"],
  ["Wave admission, lease binding, and deterministic gate", "skills/swarm/scripts/wave.mjs"],
  ["Worker tool and compaction limits", "skills/swarm/scripts/worker_guard.mjs"],
  ["Single canonical owner and reference byte ratchet", "scripts/validate-skills.mjs"],
  ["Liveness `checked` requires completed nonempty search", "skills/model-protocol/scripts/spec-lock.mjs"],
  ["Distill cuts must not grow `slop_signals`", "skills/distill/scripts/distill-metrics.mjs"],
  ["Keep `.climb/` and `holdout.pin_files` untracked", "skills/hill-climb/scripts/climb.mjs"],
  ["No secrets in `~/.config/hindsight/sources.json`", "skills/hindsight/scripts/hindsight-discover"],
  ["No secrets or dangling aliases in `rig.json`", "skills/jstack-setup/scripts/jstack-rig.mjs"],
  ["Disjoint wave scopes and brief token cap", "skills/epic/scripts/epic-state.mjs"],
  ["Proof packet, guard replay, mutation, and test-bar checks", "skills/prove/scripts/proof-pack.mjs"],
  ["PR body shape and `## Review ledger` schema", "skills/pr/scripts/check-pr-body.mjs"],
  ["Review bot and CI readiness without duplicate watchers", "skills/babysit-pr/scripts/pr-wait"],
] as const
