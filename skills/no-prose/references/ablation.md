# Ablation

Use this only for judgment prose that survived step 3. It is manual and live. Never run it in CI.

## Pre-register

Write the prune rule to a file before any run and add it to the proof packet with `proof-pack.mjs attach`. For example: "Delete the section if arm C scores within one point of arm A on every scenario." Do not change the rule after you see results.

## Arms

- **A, full:** the current rules and skills.
- **B, domain-only:** keep the skill under test; drop the always-on prose in scope.
- **C, minimal:** a minimal root instruction file and zero skills.

Run 3 fresh replicates per arm and per scenario. Each replicate starts a new session with no shared memory or cache.

## Scenarios

Pick tasks where the prose should change the outcome. Reuse `evals/run_epic_evals.mjs --live` when a scenario there fits. Otherwise write the task, the repo state and the pass criteria before the first run.

## Audit

- Read each transcript. Confirm which files the agent really opened, not which it claimed to read.
- Look for leaks: an arm that reaches the pruned text another way, such as a cached file or a parent prompt, is not a clean arm.

## Grade

- Strip arm labels from the diffs and outcomes.
- Use a judge from another model family than the agents under test, such as a `council` seat.
- Score each replicate against the pre-registered criteria.

## Decide

Apply the pre-registered rule. Record the arms, the scores and the decision in the PR body. If the result is unclear, keep the text and say so.
