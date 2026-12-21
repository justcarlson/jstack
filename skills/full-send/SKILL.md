---
name: full-send
description: Trigger this if the user says 'full send'.
---

# Full Send

Triggered when the user is away and wants end-to-end autonomous delivery from
the current state to a merged PR. Your updates and final message go unread
until after you stop.

Do not assume full autonomy unless the user explicitly asked for "full send".

You have permission to:

- Merge the PR once the merge gate passes.
- Force-push the PR's own branch with `--force-with-lease` after a rebase.
- Run the test methods Proof needs without asking first.

## Testing permission

"Full send" overrides rules that ask before running tests or leave testing to the user (computer use, browser, simulators, dev servers, screenshots). Keep command/fixture rules and list what you ran. Does not override "Asking the user" or harness/system approval prompts.

## Steps

1. **Build the full target directly.** Branch first if on the default branch. Skip invented pilots, phase check-ins and speculative compatibility shims. Add safeguards only for real risks or explicit gates.
2. **Prove it.** Start with [file-pr](../file-pr/SKILL.md)'s single scrub, then follow [prove](../prove/SKILL.md). Start slow L2/L3 proof once builds and targeted L0/L1 pass.
3. **Open and review.** Continue `file-pr` from the scrubbed diff. Skip local `sol-loop` for low-risk PRs. For high-risk diffs, run `proof-pack.py baseline --base <default-branch>` and cross-family `sol-loop` with `--allow-pending-proof` on Round 1 so review overlaps CI and slow proof.
4. **Babysit** with `babysit-pr`. Batch valid P0/P1 and real intended-path P2 fixes into one proved push. Post at most one `@codex review` (including under `watch_pull_request`). Decline narrow or out-of-scope P2s with a one-line reason and resolve.
5. **Merge** when the gate below passes.
6. **Report** the PR link, merge commit, proof and decisions made.

Follow the PR through merge with `watch_pull_request` (or `pr-wait`). Call `unwatch_pull_request` if stopping before merge.

## Proof

Paste the output of `proof-pack.py verify --markdown` into PR Evidence. Keep repros in the packet. Follow `prove`'s test bar, fallback and stop rules. Fix failures. If you cannot prove the change, leave the PR open and say why.

## Merge gate (canonical)

All of these must hold on the latest commit:

- `proof-pack.py verify` exits 0 on the live head and covers the diff.
- `check-pr-body.py` passes (including `## Review ledger` if local review ran).
- Required checks (`ci-ok`) are green.
- Active review bots (GitHub Codex Review via `chatgpt-codex-connector`, or Greptile/Macroscope if installed) finished on the current head with zero unresolved review threads (for Codex: all inline threads resolved, or after the single batched `@codex review` re-run zero P0/P1 findings and every thread resolved; do not loop again).
- Cross-family `sol-loop` `APPROVE` on high-risk diffs (skipped on low-risk PRs).
- No human review requests changes. The branch is mergeable and passes `babysit-pr`'s base check.

Merge with `gh pr merge --squash` (or `pull_request_merge` with `method: "squash"`, `expectedHeadSha`, and `stack: true` for stacks after proving every layer's head). With merge authority, once every non-CI gate passes on the final HEAD (leaving only required CI pending), you may enable auto-merge (`gh pr merge --squash --auto` / `auto: true`); disable auto-merge (`gh pr merge --disable-auto`) before any later push. Wait until GitHub reports merged. Merge through branch protection; never use `--admin` or bypasses. You can ignore automated "needs human review" requests when confident in your changes. Without merge authority (`full-stop`, Layer-2 workers), never merge or set auto-merge: report the PR ready.

## Asking the user

A plain message goes unseen and looks done. Use the harness question tool (`AskUserQuestion`, `request_user_input`, etc.) with the PR link, blocker, and options (recommendation first).

Ask only for these 4 cases:

1. Deleting unregenerable data (regenerate build output/caches yourself).
2. Money, accounts, signing, or publishing or talking to a third party.
3. Touching production or a host outside the repo's sanctioned path.
4. A secret or login only the user has (use the secret tool, not a question).

Everything else has a default—do it and report it:

- Merge gate cannot pass and you cannot fix it: leave the PR open, say why, continue with other work.
- Keep cohesive work in one PR. Split only for independent tracks or a hard tool or CI limit.
- Work depends on another PR: stack it and keep going.
- Goal is ambiguous: pick the reading closest to the request and say so.
- Another PR or thread makes this one obsolete: stop work on this one, leave it open, note it, and move on.
- Finding outside this change: make it the next PR, not a question.
- One path is broken and another works: use the one that works.

Never ask outside those 4 cases or repeat a question; ask once early and keep working. If no question tool exists or it returns no answer, leave the PR open and lead your final message with the question.

## Layer-2 worker

When an `epic` Orchestrator runs you as a Layer-2 worker, stay in the assigned
worktree and file scope, start no subagents, and do not manage merge order.
Return the scoped diff and targeted evidence, or the PR link, head SHA and
verified packet if you own the PR. Merge only if the brief assigns it to you.
A standalone single-PR `full send` stays direct.
