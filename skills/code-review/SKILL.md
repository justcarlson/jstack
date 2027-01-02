---
name: code-review
description: Review a diff blind across independent model families. Identify blocking defects with a reproduction, invariant or behavioral trace.
---

# Review the behavior

## Blind review

Freeze the goal, base and head SHAs, scoped diff, repo `AGENTS.md`
`## Code Review Rules` and [proof](../project-goals/SKILL.md). Strip
authorship, commit messages, model names and prior verdicts. Give each
reviewer only this blinded packet and a clean environment. Only the
coordinator holds credentials.

Never review your own work. Use reviewer families independent of each
other and all builders. For factory-core, use two builder and two
reviewer families. Compare only after both verdicts arrive.

## Blocking evidence

Block only on live reproductions, violated invariants (including
`## Code Review Rules`) or behavioral defects reachable on the target.
Give location, input, expected and actual results and a command or concrete
trace. [Test competing explanations](../empirical-research/SKILL.md).
Omit preferences, speculative failures and style changes.

Stop after a clean round. For a proven defect, fix the cause and submit
the new head to one fresh blind round. Stop unresolved after round two.
The factory-core Lander verifies the assembled candidate before landing.

<!-- jstack:slot:review-roles -->
<!-- /jstack:slot:review-roles -->
