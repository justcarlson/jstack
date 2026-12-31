---
name: code-review
description: Review a diff blind across independent model families. Identify blocking defects with a reproduction, invariant or behavioral trace.
---

# Review the behavior

## Blind review

Freeze the intended outcome, base and head SHAs, scoped diff and
[proof](../project-goals/SKILL.md). Strip authorship, commit messages,
model names and prior verdicts. Give each reviewer the same packet and a
clean environment. Keep credentials with the coordinator.

Never review your own work. Use independent reviewer families distinct from
each other and every builder. For factory-core, assign two builder families
and two reviewer families. Share only the blinded packet. Collect both
verdicts before comparing them.

## Blocking evidence

Block only on a live reproduction, a violated invariant or a behavioral
defect reachable on the target. Give the location, input, expected and actual
result, and a command or concrete trace. [Test competing explanations](../empirical-research/SKILL.md).
Omit preferences, speculative failures and style changes.

Stop after one clean round. For a demonstrated defect, fix the cause and
submit the new head to one fresh blind round. Stop unresolved after round
two. The factory-core Lander verifies the assembled candidate before landing.

<!-- jstack:slot:review-roles -->
<!-- /jstack:slot:review-roles -->
