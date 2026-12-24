---
name: shift-left
description: Use when the user says "shift left" or invokes /shift-left to prevent repeat mistakes, especially after correcting an agent or catching a bug in review, QA or production.
---

# Shift left

Name the failure class and where it first became possible.

- For a correction or bug in this session, start with [principles](../principles/SKILL.md).
  Use `fix-root-causes` and `encode-lessons-in-structure`. For invalid data, pick
  `model-the-domain`, `boundary-discipline` or `type-system-discipline`.
- For a pattern across sessions, logs or PRs, use [hindsight](../hindsight/SKILL.md)
  to measure `N` and fix it at the lowest effective tier.

Choose the earliest rung that prevents the class (see [no-prose](../no-prose/SKILL.md) for the twice-means-a-check ladder and [prove](../prove/SKILL.md) for `init --guard` + `replay --commit` verification):

- Model protocol, concurrency or state-machine invariants with [model-protocol](../model-protocol/SKILL.md).
- Use [distill](../distill/SKILL.md) to simplify structure, introduce discriminated
  unions, tighten types or add AI lint rules. Make a single small fix directly.
- Use [no-prose](../no-prose/SKILL.md) to turn enforceable rules into hooks or
  guards and remove obsolete or duplicate instructions.
- For slow, late or flaky CI feedback, use [ci-retro](../ci-retro/SKILL.md).

If only execution exposes the bug, use [prove](../prove/SKILL.md) to decide
whether to keep a regression test and prove every new guard with `init --guard`
and `replay --commit <sha>`. Only for a judgment call that no check can cover,
add one short line to the narrowest applicable `AGENTS.md`. Never restate a
check there.

Report the failure class, chosen rung, why earlier rungs fell short, which
jstack skills you used and the replay or other proof.
