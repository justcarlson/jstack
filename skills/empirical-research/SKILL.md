---
name: empirical-research
description: Test assumptions against primary sources and reproduce upstream bugs with a controlled experiment before deciding to fix or stop.
---

# Try to disprove the request

Separate the desired outcome from the proposed cause. State what observation
would contradict each plausible explanation. Start with the cheapest test
that distinguishes them on the [actual target](../project-goals/SKILL.md).

Check the installed version, live state, upstream source, contract and issue
history. Cite revisions and observations. Reproduce with the smallest real
input. Change one variable in a disposable prototype, repeat the original
case and run a negative control. Capture commands, expected and observed
results, and any remaining uncertainty.

## Clean stops

- `expected_behavior` — the contract predicts the result and the control confirms it.
- `cannot_reproduce` — the relevant versions and inputs were exercised without the failure. Record what would reopen it.
- `too_risky` — the decisive experiment or fix exceeds the authorized risk. Name the affected resource and a safer test.

A missing prerequisite leaves the claim untested. If the defect survives the
controls, carry the smallest failing case into the fix and rerun it unchanged.
