---
name: file-pr
description: File a concise pull request. Use when the user asks to file, open, or create a PR.
---

# File PR

Check for an existing PR on this branch. This skill owns the single `rmslop`
pass, including under `full-send`. Before proof, review `git diff <base>...HEAD`
against the goal. Remove dead helpers, speculative fallbacks, redundant comments
and wrappers. Commit any edits. Reuse proof that covers the resulting head.

## Authority

A user request to open or update a PR covers its feature-branch push.
On a PR-only request, leave it open without auto-merge.
Shipping or full-auto delivery includes that PR and gated merge unless limited.
Honor the assigned stop. A coordinator can narrow the user's grant, never expand it.

Check target repo instructions. A ban limited to direct pushes to the
default branch or to deploys leaves PRs open. Never push to `main`, `master`
or the default branch. Deploys, live calls and other publication
need separate authority. Only an explicit user exception can resolve a blanket
“do not push” rule for this branch. Preserve higher-priority instructions,
approval gates and access denials. If unresolved, return the rule and local
proof to the coordinator without pushing or asking the user. The coordinator
or solo agent checks prior decisions and asks once only for a missing grant.

## Review readiness

Keep cohesive same-repo changes together. If a separate PR needs
a new command or symbol still absent from the base or branch, open a draft (`--draft`, `draft: true`).
After upstream merges, integrate the merged change and verify the new head
before marking ready or requesting review. Otherwise open ready for review.

## Body

Follow recent repo titles. Name the benefit, e.g. `perf(server): cut websocket
frame size by 70% with gzip`. Explain the user's problem and the fix briefly.

End the description with the public model name and harness that made the
changes, for example `Created with <model> in <harness>.` Include subagent
models that wrote part of the change. Use the model name the harness reports.
If model identity is unavailable, name the harness without guessing a model.

Before submission, check the title, description, quotes, and attachments for
secrets and private details.

Before filing or editing, including ledger updates, save the body and run
`pr`'s `scripts/check-pr-body.py <file>` (add `--require-new-tests` for new
tests). Fix failures first. CI does not rerun on edits.

If GraphQL quota blocks `gh pr create`, use `gh api repos/<owner>/<repo>/pulls -f title=... -f head=... -f base=... -F body=@<file>` (add `-F draft=true` for drafts). Continue with `babysit-pr` when requested.

Do not post a follow-up PR comment unless it serves the user's request. When a
comment is needed, use the `leaving-pr-comments` skill.
