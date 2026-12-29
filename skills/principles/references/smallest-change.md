# Smallest change

Apply when: a fix or feature could land as one narrow diff or as a sweep.

- Change only what the task needs. Leave nearby code that works alone.
- Do not rename, reformat or reorder lines the change does not need.
- A cleanup you notice goes in its own commit or PR, with its own proof.
- Review fixes answer a finding. They do not start a rewrite.

Check: `jstack gate proof verify --max-review-churn N` fails when code grows
after review without a finding to cite.

Counter-signal: the narrow fix repeats a bug class in many places. Fix the
class once, and say so in the PR.
