# From draft to handoff

## Body

Match recent titles. Name the benefit. Use the repo glossary. Preview Markdown,
quotes, links and attachments for secrets or private details. Follow this order.

- `## Summary` starts the body. Explain the problem and fix beside a small
  fenced diff, tree, diagram or linked image showing what changed.
- `## Evidence` has concrete `**Before:**` and `**After:**` results. Link authorized
  media through the configured uploader. Paste `jstack gate proof verify --markdown`
  below them. Add `### New tests` for net additions and name the regression,
  refactor-safe behavior and why static tools cannot catch it.
- `## Merge Danger` includes `**Door:** one-way` or `two-way`, and
  `**Blast Radius:**` with affected consumers and actual recovery cost.
- Include applicable domain checklist, review ledger and review summary.
  End with `Created with <model> in <harness>.` Include contributing models.

Save first. Run `jstack ship pr-body --require-new-tests FILE` before creating
or editing, including ledger edits. CI may skip body changes. See `templates/pr-body.yml`.

## Comments

Posting requires authority, including follow-ups. For top-level, inline, bot
and resolution replies use verified model (harness if unavailable) and user
name or login. Preview this exact structure with the reply outside the note.

```md
> [!NOTE]
> 🤖 **<model> responding on behalf of <user>**

<conclusion and evidence>
```

No second attribution, separators or signature. Exempt descriptions, commits
and explicitly unattributed verbatim text. Separate facts from judgment. Inspect
attachments and quotes. Verify the returned URL before resolving any thread.

## Watch

One owner per PR. No parallel workflow, polling or sleep loops. T3 owner handles
actions first, calls `watch_pull_request` and ends the turn. Recheck on wakes.
`unwatch_pull_request` before questions, handoff or stopping. Elsewhere and
for delegated children use one `jstack ship wait PR --repo OWNER/REPO --until ready`.
Resume after interruptions. Exit 0 reached or merged, 1 action, 2 input or lock.
Use `green` for checks alone or `any-change` for one event. Accept zero checks
only with positive evidence the repo has no applicable PR CI. On GraphQL
exhaustion read REST or wait once for reset.

Ready requires green, active gating bots (Codex, Greptile, Macroscope) finished
on this head and zero unresolved threads. Without gating bots use green. Never
wait for CodeRabbit. Read repo Macroscope guidance first. Check new feedback
since push and outstanding threads. When authorized, batch verified P0/P1
and intended-path P2 fixes with local fixes in one proved push. Explain and
resolve declines when authorized. Cap `@codex review` at 1 batched re-run per
PR after the batch. Push alone may not trigger review.

## Merge gate

Fetch and compare files on both sides since divergence. Check protection and
mergeability even if behind. Rebase for conflicts, overlap or strict currency
only, using an explicit lease on this branch. Reprove behavior and rerun CI.
After two failed proofs on one premise route refutation through orchestrate.

Only the authorized top-level owner may merge. Recheck grant, stop, live full
head and integration tree, proof, body, required checks, ready reviews including
active GitHub Codex, human approvals, no changes requested and high-risk approval.
Use squash with expected head under protection. Never bypass or use `--admin`.
Prove every stacked layer. If only required CI remains and auto-merge is
authorized, revoke it before any later push or on grant changes. Confirm merged
on the forge. For a configured driver use `jstack ship status`, `merge` and
`sync` with the same grant and PR. Reconcile unknown outcomes before retry.
Report URL, head, proof, checks, review, decisions, merge SHA or remaining risk.
