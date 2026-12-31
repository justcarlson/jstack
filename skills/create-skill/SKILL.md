---
name: create-skill
description: Evaluate a new instruction or recurring mistakes. Ablate rules and skills in blinded pairs and remove edits that add no value.
---

# Make each instruction earn its place

Cluster failures by the decision that went wrong. Move repeatable failures
into a lint, Effect schema or [behavioral test](../project-goals/SKILL.md).
[Remove duplicate paths](../design-principles/SKILL.md). Reserve prose for
judgment that those checks cannot express.

## Blinded ablation

Gate every skill or rule edit. Freeze representative failures, near misses,
held-out cases, grading criteria and a minimum useful lift. Set the control
to the proposed instruction and the variant to the same context without it.
Use a JSON array of unique case IDs.

```sh
jstack eval ab-prepare --cases cases.json --key private.json --out arms.json
jstack eval ablate --key private.json --results scores.json
```

Between commands, run both arms independently under identical conditions.
Only the runner sees the key. Have a blind grader score shuffled outputs
by opaque `id` and `outcome` (`pass`, `fail`, `unsupported` or `excluded`).

The delta measures removal. Retain text only on a complete evaluation where
removal causes a meaningful loss and no protected behavior regresses.
Automatically drop zero-lift or regressing prose. Missing, unsupported or
inconclusive pairs cannot justify adding text. Recheck the shorter skill
on held-out cases and run `jstack validate-skills`.
