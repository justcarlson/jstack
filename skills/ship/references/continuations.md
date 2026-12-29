# Existing and upstream work

## Modernize

Record the actual remote base, PR head and merge base. Read discussions,
intent, changed interfaces, deleted behavior and open or merged replacements.
A conflict-free patch can still restore an obsolete path. State the decision.

- MODERNIZE when the benefit and shape still fit. Use a disposable branch at
  the recorded head. Resolve by current intent and architecture, inspect
  `git range-diff`, compare focused checks with base and reprove the result.
  Push only with authority and `--force-with-lease=REF:OBSERVED_SHA`.
- REWORK when the goal survives but ownership, dependencies or design changed.
  Identify the smallest new design and obtain scope before replacing work.
- Recommend closure for superseded, harmful or uneconomic work. Link evidence
  and leave open without closure authority.

Report decisions, meaningful conflict resolutions, checks and remaining risk.

## Takeover

Read the source branch, thread and PR including later corrections. Inventory
untracked and staged work. Preserve it. Join an existing T3 group only when
ungrouped and permitted. Honor requested in-place or stacked work. For a
replacement import original commits onto a fresh branch, then commit fixes
separately. Preserve authors, co-author trailers and verified human credit
through squash. Link and credit the original in the body. Never guess email.
Modernize within the original goal and recheck source changes before handoff.
Verify original failure and real workflows independently. Report inherited
work, edits, evidence, credit, unresolved rights and gaps.

## Upstream bug

Read the contribution guide, issue forms, PR template and security reporting
policy. Use the project's labels, versions, fields and checks. Follow private
disclosure instructions. Reopen sanitized artifacts before sharing. An existing
report calls for a link. Add distinct evidence only with comment permission.
Otherwise file only the approved draft. Check returned URL and rendered links.
No public gist or attachment hosting without upload permission.

For an authorized fix pin upstream default HEAD, reproduce with a disposable
home and realistic state, compare UI display with stored data and server
behavior. Name the root cause by line. Fix the shared invariant. Show the red
case with the fix reverted, green after, focused checks, real before/after,
intentional exclusions and verified contributor/reviewer credit. Follow a
linked fix only if asked. Compare alternatives on the same repro. Offer one
concise evidence-based reply only within the posting grant.
