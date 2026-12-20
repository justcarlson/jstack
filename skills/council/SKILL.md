---
name: council
description: Trigger only when the user says 'council' (explicit-only).
---

# Council

Explicit-only: run `council` only when the user explicitly asks for it (never as a default PR or epic gate).

Before an audit, address known issues and run relevant checks unless the user wants to discard and rethink the implementation. If asked only for feedback, change no files, commits, or PR descriptions.

Bring in your configured council delegates (usually three cross-family models) at each member's configured reasoning effort (default `high`; honor `xhigh` or other `variant`). Use user-named members first, then `## Review roles` below, then distinct model families from your live catalog. In T3 Code, resolve models with `orchestrator_capabilities` and launch one parallel `delegate_task` per model; elsewhere use native subagents. Report unavailable models; never substitute silently.

Give each reviewer the same task and independent checkout access using the [brief builder](../prove/scripts/review-context/README.md) with `--mode council` (`--effort <variant>` when configured). Keep review rules first and identical, pass paths/SHAs/proof by path (never inline transcripts or diffs), keep reviewers read-only with no subagents, and check findings as results arrive without editing while a delegate still reads the checkout. Non-blocking delegates are advisory and unrecorded.

For code review, ask each delegate for a `/10` score and verified `[blocker]`/`[should]` bugs only, each backed by concrete run evidence (repro command/output or `static-proof: <file:line>`, never `repro: none`; no findings is valid). Caps: `<= 6/10` with an in-scope blocker for missing/stale/mocked proof; `<= 7/10` when added tests fail `prove`'s test bar (`references/test-bar.md`). Each fresh pass is one round with new delegates and no prior findings attached.

Follow `sol-loop`'s canonical decline-by-default triage and ledger rules: stop as soon as no verified in-scope blocker remains (cap: 3 rounds), require a non-empty `Reason` on every Accepted/Declined/Deferred row, and run `check-pr-body.py` before any `gh pr edit`.

If the work ends in a PR, place this section before the closing model line (edit the PR body; never post a comment). With no PR, include it in the final reply only:

```markdown
## Council review

Rounds: 2

| Delegate | Round 1 | Round 2 |
| --- | --- | --- |
| Reviewer A | 7/10 | 9/10 |
| Reviewer B | 8/10 | 10/10 |
```

Write `no score` when a delegate omits one.

## Review roles

<!-- jstack:slot:review-roles -->
Stock defaults, no local review roles. Pick cross-family models named in your harness rules.
<!-- /jstack:slot:review-roles -->

## Layer-2 worker

Under an `epic` Orchestrator, review only the assigned scope read-only, start no subagents beyond the council delegates, do not manage merge order, and return scores, findings, and proof. Standalone `council` stays direct.
