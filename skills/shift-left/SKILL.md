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

Choose the earliest rung that prevents the class.

`architecture / spec -> types / lint / hook -> test / replay proof -> narrow prose (last resort)`

- Model protocol, concurrency or state-machine invariants with [model-protocol](../model-protocol/SKILL.md).
- Use [distill](../distill/SKILL.md) to simplify structure, introduce discriminated
  unions, tighten types or add AI lint rules. Make a single small fix directly.
- Use [no-prose](../no-prose/SKILL.md) to turn enforceable rules into hooks or
  guards and remove obsolete or duplicate instructions.
- For slow, late or flaky CI feedback, use [ci-retro](../ci-retro/SKILL.md).

If only execution exposes the bug, use [prove](../prove/SKILL.md) to decide
whether to keep a regression test. Gate every new mechanical check with
`proof-pack.py init --guard` and `proof-pack.py replay --commit <sha>`.
Verify that the same check fails on the original bug or its repro and passes on HEAD.

Only for a judgment call that no check can cover, add one short line to the
narrowest applicable `AGENTS.md`. Never restate a check there.

Report the failure class, chosen rung, why earlier rungs fell short, which
jstack skills you used and the replay or other proof.
