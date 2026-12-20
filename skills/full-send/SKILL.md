---
name: full-send
description: Trigger this if the user says 'full send'.
---

# Full Send

If the user triggered this, it's because they are not watching this thread, and
they want you to complete the work end-to-end autonomously. Your updates and
your final message go unread until long after you stop. You own the work from
its current state to a merged PR.

If the user did not explicitly request "full send" in some clear way, do not
assume full autonomy. If they did, everything below applies.

The user grants you permission to:

- Merge the PR once the merge gate passes.
- Force-push the PR's own branch with `--force-with-lease` after a rebase.
- Use the test methods that Proof needs, without asking first.

## Testing permission

"Full send" overrides any rule that says to ask before a test method or leave
testing to the user (computer use, browser automation, simulators, dev servers,
screenshots). Keep rules that name the command or fixture, and list what you
used in the report. Does not cover "Asking the user" or bypass harness or
system approval prompts.

## Steps

1. **Finish the change.** Complete the goal with the smallest change that
   works. Fix the case that happened, not every case that could. Branch first
   if on the default branch.
2. **Prove it.** Follow [prove](../prove/SKILL.md). See "Proof". Once code
   builds and targeted L0/L1 checks pass, start slow local L2/L3 proof.
3. **Scrub the diff (`rmslop`).** One pass over `git diff <base>...HEAD`: delete dead helpers, speculative fallbacks, redundant comments and wrappers nobody needs. Re-run proof if code changed.
4. **Open the PR and get feedback.** Run `proof-pack.py baseline --base <default-branch>` first so `verify --markdown` reports review-driven churn. Rebase onto the default branch and open a real PR with `file-pr` once code builds and targeted L0/L1 pass. Run `sol-loop` with the proof packet and `--allow-pending-proof` on Round 1 so GitHub CI, review bots, and cross-family review run concurrently with slow local L2/L3 proof; land findings in one fix commit.
5. **Babysit the PR** with `babysit-pr`. Fix verified bugs and CI failures;
   decline nits and non-material comments. Prove each fix before pushing.
   Enable auto-merge once all local gates pass on the final HEAD.
6. **Merge** when the merge gate passes.
7. **Report** the PR link, merge commit, proof, and each decision made for the
   user.

Stay active from step 1 to step 7 using `babysit-pr`'s watcher
(`watch_pull_request` in T3 Code). If stopping before merge, call
`unwatch_pull_request`.

## Proof

Gather direct evidence per [prove](../prove/SKILL.md). `proof-pack.py verify`
must exit 0 on the final head before merge; paste `verify --markdown` into PR
Evidence. Follow `prove`'s fallback and stop rules
when a worker or tool refuses an authorized step. Keep the repro in the packet;
add a permanent test only if it passes prove's test bar. If nothing proves it,
do not ask: leave the PR open and unmerged, say why, and move on.

## Merge gate

Full confidence means all are true on the latest commit:

- Your proof covers every change in the diff.
- Required checks are green.
- Review bots finished; each finding is fixed or dismissed with a written
  reason.
- No human review still requests changes.
- The branch is up to date with the default branch and mergeable on GitHub.

Merge with the method the repo uses. Check allowed methods and recent merged
PRs. Once `proof-pack.py verify`, `check-pr-body.py`, and cross-family `APPROVE`
pass on the final HEAD, enable auto-merge (`gh pr merge --squash --auto`) so
merge fires when CI turns green. If the repo uses a merge queue or auto-merge,
stay until GitHub reports the PR as merged. In a repo you own, merge with
`gh pr merge --squash` after `proof-pack.py verify` passes for the live head.
Merge through branch protection as configured. Never use `--admin` or other
bypasses. You can ignore automated "needs human review" requests if you are
confident in your changes.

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
