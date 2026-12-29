# Fix root causes

Apply when: a bug report, a failing check or a flaky test arrives.

- Reproduce it first. Write down the input and the wrong output.
- Ask why until the answer is a code or a design fact, not a symptom.
- Fix the cause. A retry, a sleep or a skip only hides it.
- Look for the same cause in other callers before you close the bug.

Check: `jstack gate proof run --expect-fail` records the red repro before the fix,
and `verify` shows it green after.

Counter-signal: an outage. Stop the harm first, then come back for the cause
in a tracked follow-up.
