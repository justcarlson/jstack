---
name: council
description: Trigger this if the user says 'council'.
---

# Council

Before an audit, address outstanding PR comments, fix known issues, and run
relevant checks. Give council the updated implementation; do not defer known
fixes until reviews return. If the user wants to discard the implementation
and explore new ideas, skip fixes to code being replaced.

If the user asks only for review or feedback, do not change files, commits, or
PR descriptions. Report the findings instead.

Bring in your configured council delegates (usually three cross-family models)
for review or feedback at each member's configured reasoning effort (default
`high`; honor `xhigh` or other configured `variant`). If the user's instructions
name council members, use those; otherwise use the rig's configured `council`
role below (or pick strong models across distinct families from your live
provider catalog). Members may share a provider; distinct providers are not
required.

In T3 Code, use `orchestrator_capabilities` to resolve the models, then
`delegate_task` to start one delegate per model in parallel. Elsewhere, use
the harness's subagent tools. If a selected or named member is unavailable,
report it instead of substituting.

Give each reviewer the same task and independent access to the checkout.
Use the [brief builder](../prove/scripts/review-context/README.md) for each
eligible cross-family code reviewer with `--mode council` (passing
`--effort <variant>` when a member configures a tier such as `xhigh`). Keep the
review rules first and identical.
Append the user's exact request, scope and relevant constraints once per
delegate. Reference local files, commit IDs and proof artifacts by path.
Do not inline transcripts, patches or logs. When reviewers lack access, supply
only the relevant excerpts. For review or feedback, keep their work read-only. Tell
each delegate not to start subagents or delegates of its own. Collect their
responses and summarize the useful findings, disagreements, and recommended
next steps.

Do not wait idle. When a result arrives, check its findings against the code
at once and decide what to fix while the other delegates run. Do not edit
files while a delegate still reviews the same checkout. If the user's
instructions mark a delegate as non-blocking, do not wait for it; treat a
late result as feedback and do not record its score.

For a code review, ask each delegate for a score out of 10. Tell them to emit
ONLY verified `[blocker]`/`[should]` bugs on this target: zero nits, style,
minor or low items, rare or hypothetical cases, unused flags, other-target
edge cases, or post-approval suggestions. Tell them to score at most 6/10 with an in-scope blocker when testable
behavior has no direct proof (missing, stale, or mocked). That cap is about
missing proof, not test count. Score at most 7/10 with an in-scope blocker when
the diff adds tests that fail `prove`'s test bar (`references/test-bar.md`). Count each full review
pass as one round. A fresh review after fixes starts a new round. Start each
round with a new delegate per member. In T3 Code that is a new `delegate_task`,
and elsewhere a new subagent. Brief the new delegate as in round 1, with the
current diff. Do not send earlier findings or your replies to them. Check the
earlier findings against the code yourself.

Use a reviewer from another model family than the author. Record each verdict
in the PR body `## Review ledger`. `check-pr-body.py` reads it.

If the work ends in a pull request, put the results in the PR description.
Put this section before the model and harness line at the end:

```markdown
## Council review

Rounds: 2

| Delegate | Round 1 | Round 2 |
| --- | --- | --- |
| Reviewer A | 7/10 | 9/10 |
| Reviewer B | 8/10 | 10/10 |
| Reviewer C | 7/10 | 9/10 |
```

If a delegate gives no score, write `no score`. Do not invent one.
If the PR is open, edit the description. Do not post a comment for this.
If there is no PR, put the same results in the final reply only.

Every finding starts as **decline**. Reclassify severity yourself and fix only
verified in-scope blockers or real bugs in the intended path on this target.
Factually true nits, rare or hypothetical cases, unused-config paths, extra
guards, and polish to raise a score are declines — never fix or bundle them,
even while editing the same file. Never apply a declined finding anyway, and
never upgrade a nit to `should` to justify fixing it.

Stop editing as soon as no verified in-scope blocker remains, or after three
rounds. Record each accepted and declined finding with a one-line reason.
Before any `gh pr edit` that adds or updates `## Review ledger`, run the `pr`
skill's `scripts/check-pr-body.py`.

## Review roles

<!-- jstack:slot:review-roles -->
Stock defaults, no local review roles. Pick cross-family models named in your harness rules.
<!-- /jstack:slot:review-roles -->

## Layer-2 worker

When an `epic` Orchestrator runs you as a Layer-2 worker, review only the
assigned scope read-only, start no subagents beyond the council delegates, and
do not manage merge order. Return
the scores, accepted and declined findings, and proof to the Orchestrator.
Standalone `council` stays direct.
