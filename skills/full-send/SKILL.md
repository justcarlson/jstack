---
name: full-send
description: Trigger this if the user says 'full send'.
---

# Full Send

An explicit “full send” authorizes delivery through gated merge. Follow
[file-pr authority](../file-pr/SKILL.md#authority) in every mode. Workers keep
their assigned stop even when following the steps below. After a rebase, use `--force-with-lease` only on this PR's branch.

## Testing permission

"Full send" overrides rules that ask before running tests or leave testing to the user (computer use, browser, simulators, dev servers, screenshots). Keep command/fixture rules and list what you ran. Does not override "Asking the user" or harness/system approval prompts.

## Steps

1. **Build the full target directly.** Branch first if on the default branch. Skip invented pilots, phase check-ins and speculative compatibility shims. Add safeguards only for real risks or explicit gates.
2. **Prove it.** Start with [file-pr](../file-pr/SKILL.md)'s single scrub, then follow [prove](../prove/SKILL.md). Start slow L2/L3 proof once builds and targeted L0/L1 pass.
3. **Open and review.** Continue `file-pr` from the scrubbed diff. Skip local `sol-loop` for low-risk PRs. For high-risk diffs, run `proof-pack.mjs baseline --base <default-branch>` and cross-family `sol-loop` with `--allow-pending-proof` on Round 1 so review overlaps CI and slow proof.
4. **Babysit** with `babysit-pr` (batch valid P0/P1 and intended-path P2 fixes into one proved push; follow its `@codex review` cap and decline/resolve rules).
5. **Merge** only with authority and a passing gate.
6. **Report** the PR link, merge commit, proof and decisions made.

Follow the PR to the assigned stop with `watch_pull_request` (or `pr-wait`). Call `unwatch_pull_request` if stopping before merge.

## Proof

Paste `proof-pack.mjs verify --markdown` into PR Evidence. Keep repros in the packet. Follow `prove`'s test bar, fallback, and stop rules. Routine single-PR work stays direct (1 writer, zero swarm overhead); after 2 failed proof attempts on one premise, escalate via [swarm](../swarm/references/orchestrator.md) Lane A `refutation` or Lane B `hard-bug-bon` (`wave.mjs select` + Dedicated Merge Model). If unprovable, leave open and say why.

## Merge gate (canonical)

All of these must hold on the latest commit:

- `proof-pack.mjs verify` exits 0 on the live head and covers the diff.
- `check-pr-body.mjs` passes (including `## Review ledger` if local review ran).
- Required checks (`ci-ok`) are green.
- Active gating review bots pass `babysit-pr`'s review gate (`pr-wait --until ready`: finished on the current head with zero unresolved review threads).
- Cross-family `sol-loop` `APPROVE` on high-risk diffs (skipped on low-risk PRs).
- No human review requests changes. The branch is mergeable and passes `babysit-pr`'s base check.

Merge with `gh pr merge --squash` (or `pull_request_merge` with `method: "squash"`, `expectedHeadSha`, and `stack: true` for stacks after proving every layer's head). With merge authority, once every non-CI gate passes on the final HEAD (leaving only required CI pending), you may enable auto-merge (`gh pr merge --squash --auto` / `auto: true`); disable auto-merge (`gh pr merge --disable-auto`) before any later push. Wait until GitHub reports merged. Merge through branch protection; never use `--admin` or bypasses. You can ignore automated "needs human review" requests when confident in your changes. Without merge authority, never merge or enable auto-merge. Hand back the ready PR.

## Asking the user

A plain message goes unseen and looks done. Use the harness question tool (`AskUserQuestion`, `request_user_input`, etc.) with the PR link, blocker, and options (recommendation first).

Ask only for these 4 cases:

1. Deleting unregenerable data (regenerate build output/caches yourself).
2. Money, accounts, signing, or unapproved publication or third-party contact.
3. Touching production or a host outside the repo's sanctioned path.
4. A secret or login only the user has (use the secret tool, not a question).

Everything else has a default—do it and report it:

- Blocked merge gate: leave open, say why, continue.
- Cohesive work stays in one PR; stack dependencies per [file-pr readiness](../file-pr/SKILL.md#review-readiness).
- Ambiguous goal: pick the closest reading and note it.
- Superseded PR: stop, leave open, note it.
- Out-of-scope finding: file the next PR, not a question.
- Broken path: use the working one.

Never ask outside those 4 cases or repeat a question. If no question tool exists or answers, leave open and lead your reply with the ask.

## Layer-2 worker

When an `epic` Orchestrator runs you as a Layer-2 worker, stay in the assigned
worktree and file scope, start no subagents, and do not manage merge order.
Return the scoped diff and targeted evidence, or the PR link, head SHA and
verified packet if you own the PR. Merge only if the brief assigns it to you.
A standalone single-PR `full send` stays direct.
