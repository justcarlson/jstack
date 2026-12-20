---
name: pr
description: "Use when writing a PR body."
metadata:
  credits:
    skill: show-me
    author: Dex Horthy
    organisation: Humanlayer
    url: "https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md"
---

Use this template for writing the PR body:

```markdown
## Summary

<diagram, diff-sketch, or tree>

## Evidence

- **Before:** <screenshot/output/failing test run>
  **After:** <screenshot/output/passing test run>

## Merge Danger

**Door:** <one-way or two-way>

<optional: description>

**Blast Radius:** <one-word description>

<optional: potential ramifications of merge>
```

## Files

- `scripts/check-pr-body.py`: the canonical body check. Stdlib Python; reads a file, `-` for stdin, or `PR_BODY`. `--require-new-tests` also wants `### New tests` when the diff adds net test lines. It also checks `## Review ledger` (below).
- `templates/pr-body.yml`: optional. Copy it to `.github/workflows/pr-body.yml`, with the script at `.github/scripts/check-pr-body.py`, to enforce this format in CI. It has no `edited` trigger.

## Sections

Skip all preambles and keep prose brief. Use the user's domain language from `GLOSSARY.md` when present.

### Summary

Pick the smallest view that makes the key point clear.

- Show logic or an algorithm as pseudocode:

```text
on(save)
  if content is unchanged
    return cached result
  write new content
  return fresh result
```

- Show runtime control flow as a call tree:

```text
submitForm
  createSession
    persistPrompt
    launchAgent
  navigateToSession
```

- Show UI structure as a component tree, including state and module boundaries that matter:

```text
<SessionPage> (apps/example/src/routes/session.tsx)
  useSessionEvents()
  <SessionToolbar>
    <RunSkillButton> (packages/ui)
```

- Show file responsibility or a broad refactor as a shallow file tree:

```text
src/
├── commands/       # parses user actions
├── sessions/       # owns session state
└── transport/      # sends API requests
```

- Show component interaction, control flow, or data flow with Mermaid:

```mermaid
sequenceDiagram
    participant User
    participant UI
    participant Daemon
    User->>UI: choose command
    UI->>Daemon: send expanded prompt
    Daemon-->>UI: stream result
```

- Use `diff` when the point is what changes and the surrounding shape already exists. Match the diff shape to the topic.

For a component change:

```diff
 <SessionPage>
   useSessionEvents()
   <SessionToolbar>
+    <RunSkillButton />
   <SessionTimeline>
+    <SkillResultCard />
```

For a file-layout change:

```diff
 src/
 ├── commands/
+│   └── show-me.ts       # expands the slash command
 ├── sessions/
-└── transport.ts
+└── transport/
+    ├── client.ts
+    └── stream.ts
```

For a call-tree or call-stack change:

```diff
 submitForm
   createSession
     persistPrompt
+    expandSkillMention
     launchAgent
-  navigateToSession
+  navigateToSession
+    subscribeToEvents
```

For a state or control-flow change:

```diff
 on(save)
-  write content
+  if content is unchanged
+    return cached result
+  write new content
+  invalidate cache
```

- Show the whole block when most of it is new, when omitted context would hide ownership or order, or when the user needs a copyable target shape:

```ts
function expandSkill(command: string): string {
  const skillName = command.slice(1);
  return `use the ${skillName} skill`;
}
```

#### Guidance

Place each visual next to the short text it supports. Keep only the calls, files, props, states, and boundaries needed to answer the user's current question or the options to resolve the current discussion point.

You may use one of these, you may use several, it is unlikely you will use all of them. Use your judgement and don't overwhelm the user.

### Evidence

Concrete evidence that the change works. Show a before and after.

Screenshots are S-tier - when the environment is set up for it and the change is visual.

When a `prove` packet exists, upload attached screenshots or media with the rig's configured media uploader, link them under `**Before:**` / `**After:**`, then paste `proof-pack.py verify --markdown` below them (`### Proof packet` nests inside `## Evidence`). Keep the three level-2 headings above exactly; `scripts/check-pr-body.py` checks them.

Execution-based evidence is A-tier. Test results, console output. Show the exact test that now fails and passes, using pseudocode.

### Merge Danger

Describe whether it's a one-way or two-way door. You can walk back through two-way doors, but not one-way doors. A PR that is cheap to roll back is lower risk. Changes that involve destructive actions or hard-to-reverse decisions are one-way doors.

The blast radius is the potential impact or scope of the changes introduced by this PR. Consider all possibilities. Examples are layout shift, breakages for consumers, mobile responsiveness, etc.

### Review ledger

Optional when a low-risk PR skips local model review (CI + `proof-pack.py verify` + clean GitHub Codex Review). Required after `sol-loop` or `council`: add a level-2 `## Review ledger` after Merge Danger, with no `###` inside it. Use one table row per finding:

```markdown
## Review ledger

| Id | Reviewer | Round | Severity | Decision | Reason |
| --- | --- | --- | --- | --- | --- |
| S1 | reviewer | 1 | should | Accepted | fixed null guard in abc1234 |
| S2 | reviewer | 1 | nit | Declined | style only, no bug |
```

- `Id` looks like `S1`, `F2` or `R2-1`. `Decision` is accepted, declined or deferred; **every** row (including Accepted) needs a non-empty `Reason` (fix ref/evidence for Accepted, one-line evidence for Declined/Deferred).
- `Severity` is yours, after you verify the finding: blocker, major, should, minor or nit. Reviewer labels such as P1 or high map to it.
- A `minor` or `nit` row must be declined. Accept one only after you show a real bug and reclassify it to should or blocker.
- Write `No findings.` instead of a table only for a clean single-round review. After two or more rounds, log every round's findings.
- Policy checks that grade a PR read their rules and budgets from the base branch, so a PR cannot weaken its own gate.
- Add a domain-invariant checklist to the body when the repo keeps one.
