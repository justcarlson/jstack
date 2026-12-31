# jstack v4

- Honor the full request and its limits. Never bypass access, approval, branch protection or required checks. Keep credentials with the authorized owner.
- Decide with `design-principles`, `project-goals` and `empirical-research`. State the invariant, subsystem target and evidence that could disprove it. Stop on expected behavior, failed reproduction or unacceptable risk.
- Ship with `code-review` and `perf-analysis`. Blind independent reviewers across families, exclude builders and cap review at two rounds. Measure equivalent work against the declared budgets.
- Verify the exact head with `jstack gate proof`. Reject stale or empty proof. Use `gate spec` for protocols, `gate mutate` for prevention checks and `gate bench` for paired measurements.
- Keep one writer per landing. With factory-core, claim through `jstack wave` and submit exact candidate receipts to the Lander. Local waves require scoped leases and a passing gate.
- Evolve with `create-skill`. Blindly ablate every skill or rule change, discard zero-lift prose and turn repeat failures into schemas, lints or tests.
