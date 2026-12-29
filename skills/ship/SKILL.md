---
name: ship
description: Handle PR bodies, filing, comments, watching, sol-loop, explicit council, full send, full stop, modernize, takeover and upstream filing or fixes. Route ship epic to orchestrate first.
---

# Ship within the grant

Apply Full stop first, including to an epic. Route `ship epic` to
[orchestrate](../orchestrate/SKILL.md). Select only the requested modes.
`npx skills add` installs judgment only. If `node bin/jstack.mjs doctor` is
missing, report missing runtime and use `./install.sh` or the full Claude/Codex plugin.
Use the absolute plugin CLI as `jstack`.

## Authority

Read repo rules, grant and latest corrections. Check for an existing PR.
Drafting a body grants no push or publication. Opening or updating a PR permits
its feature-branch push and stops open without auto-merge. Watch-only grants
observation. Full send grants testing (including browser, simulator and capture)
through gated merge within scope. Honor narrower limits. Coordinators may only
narrow grants. Delegated children never merge, queue or settle.

Never push to main, master or the default branch. A direct-push ban leaves PRs
available. A blanket push ban requires an explicit permitted exception.
Return unresolved conflicts and local proof to the owner. Preserve command,
fixture, access and approval rules. Deploys and other publication need separate
authority. Ask once with link, options and recommendation only for

1. Deleting unregenerable data.
2. Money, accounts, signing, unapproved publication or third-party contact.
3. Production or hosts outside the sanctioned path.
4. A user-only secret or login via the secret tool.

Make reversible decisions and log them. Leave blocked or superseded work open.

## Full stop

Even a closing “Full stop.” bars merge, auto-merge, queueing and delegation of
those actions throughout. Disable existing auto-merge and dequeue before work
and before each push. Report changes. If automation cannot be stopped, block
before proceeding. Follow full send to ready handoff within the grant. Never
run a merge command. Recheck open, non-draft, automation off and final gate.
Report ready, waiting for required human approval, blocked with evidence or
already merged elsewhere. Unwatch and leave the thread open.

## Review readiness

Fetch the real base and head. Keep cohesive work together. Scrub the scoped
diff once against intent before proof. Remove dead paths. Never stash or
overwrite unrelated edits. Stop on entanglement. Follow [project goals](../project-goals/SKILL.md).
Keep dependencies missing a required symbol or command in draft until integrated
and reproved. Otherwise open ready. Overlap slow proof, review and CI.
Use [delivery](references/delivery.md) for body, comments, watch and final gate.

## Local review

Skip sol-loop on low-risk docs, chores or small fixes with clean proof and CI.
Require cross-family sol-loop for auth, secrets, firewall, security, data,
migrations, concurrency, public contracts, core runtime or large logic changes.
Use [review rounds](references/review.md). Every finding starts as **decline**.
Require concrete evidence on the intended path. Stop immediately on
`VERDICT: APPROVE`. Stop unresolved at the cap.

<!-- jstack:slot:review-roles -->
Use the harness's configured cross-family reviewers. Report unavailable models.
<!-- /jstack:slot:review-roles -->

## Council (explicit-only)

Only on explicit user request, never automatic even for bugs or epics. Obtain
independent scores from three models under [review rounds](references/review.md).
Feedback-only grants no file, commit or PR edits. Return scores and findings.

## Review ledger

After review add this heading after Merge Danger with no nested headings.
Use columns Id, Reviewer, Round, Severity, Decision, Reason. One row per finding,
including declines. `No findings.` only for a clean single round. Prefix each
decline with one of `already_handled:`, `by_design:`, `duplicate:`, `follow_up:`,
`incorrect:`, `low_value:`, `out_of_scope:`, `too_risky:` then a space, location
and explanation. Never defer a blocker. Decline minor and nit. Validate every edit.

## Modernize

Before pushing, compare intent and base changes, competing fixes and architecture.
Choose MODERNIZE, REWORK or recommend closure. A rebase request grants neither
rework nor closure. Follow [continuations](references/continuations.md).

## Takeover

Recover original goal, user corrections, reviews and uncommitted changes.
Recheck the source before finishing. Preserve contributor credit and track rights
per PR, including original closure. Follow [continuations](references/continuations.md).

## Upstream bug

[Investigate](../investigate/SKILL.md) first. Check separate grants to investigate,
file, upload, comment and fix. Follow upstream templates, sanitize evidence and
use [continuations](references/continuations.md). Never auto-invoke council.
