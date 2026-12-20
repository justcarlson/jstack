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

"Full send" overrides any rule that says to ask before a test method or leave
testing to the user (computer use, browser automation, simulators, dev servers,
screenshots). Keep rules that name the command or fixture, and list what you
used in the report. Does not cover "Asking the user" or bypass harness or
system approval prompts.

## Steps

1. **Finish the change.** Ship the smallest change that works; fix what happened, not hypotheticals. Branch first if on the default branch.
2. **Prove it.** Follow [prove](../prove/SKILL.md). Start slow L2/L3 proof once builds and targeted L0/L1 pass.
3. **Scrub (`rmslop`).** One pass over `git diff <base>...HEAD`: delete dead helpers, speculative fallbacks, redundant comments and wrappers. Re-prove if code changed.
4. **Open PR & review.** Rebase onto the default branch and open a real PR with `file-pr`. Follow `sol-loop`'s risk-tiered gate: skip local `sol-loop` on low-risk PRs where CI, `proof-pack.py verify`, and Codex Review are clean; on high-risk diffs, run `proof-pack.py baseline --base <default-branch>` and `sol-loop` with `--allow-pending-proof` on Round 1 so CI, review bots, and cross-family review overlap with slow local proof, landing fixes in one commit.
5. **Babysit** with `babysit-pr` (`sol-loop` decline-by-default triage). Prove each fix before pushing.
6. **Merge** when the canonical Merge gate below passes.
7. **Report** PR link, merge commit, proof, and decisions made.

Stay active from step 1 to 7 using `watch_pull_request` (or `pr-wait`). Call `unwatch_pull_request` if stopping before merge.

## Proof

Gather direct evidence per [prove](../prove/SKILL.md). `proof-pack.py verify`
must exit 0 on the final head before merge; paste `verify --markdown` into PR
Evidence. Follow `prove`'s fallback and stop rules
when a worker or tool refuses an authorized step. Keep the repro in the packet;
add a permanent test only if it passes prove's test bar. If nothing proves it,
do not ask: leave the PR open and unmerged, say why, and move on.

## Merge gate (canonical)

All of these must hold on the latest commit:

- `proof-pack.py verify` exits 0 on the live head and covers the diff.
- `check-pr-body.py` passes (including `## Review ledger` if local review ran).
- Required checks (`ci-ok`) are green.
- Active review bots (GitHub Codex Review via `chatgpt-codex-connector`, or Greptile/Macroscope if installed) finished on the current head with zero unresolved findings or review threads.
- Cross-family `sol-loop` `APPROVE` on high-risk diffs (skipped on low-risk PRs).
- No human review requests changes, and the branch is up to date and mergeable.

Merge with `gh pr merge --squash` (or `pull_request_merge` with `method: "squash"`, `expectedHeadSha`, and `stack: true` for stacks after proving every layer's head). With merge authority, once every non-CI gate passes on the final HEAD (leaving only required CI pending), you may enable auto-merge (`gh pr merge --squash --auto` / `auto: true`); disable auto-merge (`gh pr merge --disable-auto`) before any later push. Wait until GitHub reports merged. Merge through branch protection; never use `--admin` or bypasses. You can ignore automated "needs human review" requests when confident in your changes. Without merge authority (`full-stop`, Layer-2 workers), never merge or set auto-merge: report the PR ready.

## Asking the user

A question in a normal message goes unseen, and the thread looks done. To ask
the user something, use the harness's question tool so the thread shows that
it is waiting: `AskUserQuestion` in Claude Code, `request_user_input` in Codex,
or the question tool your harness has. Put all the context in the question:
the PR link, what blocks you, and the options with your recommendation first.

Every question breaks a full send. Ask only for these 4 cases:

1. Deleting data that cannot be regenerated. (Build output, caches and
   targets can be regenerated: delete them yourself.)
2. Money, accounts, signing, or publishing or talking to a third party.
3. Touching production or a host outside the repo's sanctioned path.
4. A secret or login only the user has (use the secret tool, not a question).

Everything else has a default. Do it, and list it in the report:

- Merge gate cannot pass and you cannot fix it: leave the PR open, say why,
  continue with other work.
- Review rounds run out below the bar: split the PR or shrink it to what
  passes, and review again.
- PR is over a size or line limit: split it.
- Work depends on another PR: stack it and keep going.
- Goal is ambiguous: pick the reading closest to the request and say so.
- Another PR or thread makes this one obsolete: stop work on this one, leave
  it open, note it in the report, and continue with other work.
- Finding outside this change: make it the next PR, not a question.
- One path is broken and another works: use the one that works.

Never call the question tool outside those 4 cases or send the same question
twice. Ask early, all at once in one question, and keep working while you wait.

If no question tool is available, or the tool returns no answer, take the safe
path: leave the PR open and unmerged, and start your final message with the
question.

## Layer-2 worker

When an `epic` Orchestrator runs you as a Layer-2 worker, stay in the assigned
worktree and file scope, start no subagents, and do not manage merge order.
Merge only if the brief hands you the merge. Return the PR link, head SHA and proof packet to the
Orchestrator. A standalone single-PR `full send` stays direct.
