---
name: no-prose
description: "Turn agent-facing prose into code: list rules and skills by bytes, delete text that restates code, move enforceable claims into hooks, lints or tests proven by replay, prune the rest. Use to shrink always-on text."
---

# No prose

Each byte of always-on text costs every turn. Prose works only when read and obeyed; a hook, lint, type, or test works every time. Move enforceable claims into code and delete the rest.

## Twice-means-a-check (`correct` ladder)

If the same mistake or correction happens twice, promote it up the ladder instead of patching prose again:

`architecture -> types/lint -> test -> prose (last resort)`

Never leave duplicate prose beside a mechanical check or copy-paste a policy block across two skills. Keep one canonical owner and enforce it with a validator.

## Loop

1. **Inventory.** List the agent-facing text in scope with its bytes. Start with always-on text (`rules/AGENTS.md`, a root `AGENTS.md` or `CLAUDE.md`), then skill bodies, then references. Sort by bytes times how often it loads. When scanning multiple skills, rules or folders, fan out parallel read-only `worker_cheap` / `swarm_worker` tracks (Lossless Swarm raw dumps on disk); the lead synthesizes and spot-checks before acting.
2. **Classify each claim.** One of:
   - *restates code*: a script, hook or check already does this, and the text adds nothing a caller needs;
   - *enforceable*: a hook, lint, type, test or setting could make it fail;
   - *judgment*: no mechanical check fits.
3. **Convert, then delete.**
   - Delete restatements.
   - For each enforceable claim, write the enforcer. Prove it with `proof-pack.mjs init --guard` and `replay` on a real past commit that broke the rule (see `principles` card `encode-lessons-in-structure`). Then delete the prose.
   - Keep a security or ops guardrail in prose until its enforcer runs in **every** client that loads the prose. A hook that one client runs does not cover a client that only reads the text. Mark that row `hook + prose`.
   - Record each claim in a rule-to-enforcer table, such as `ENFORCEMENT.md`, with the enforcer path or `judgment`. Make the validator fail when a rule has no row or a row names a missing path.
4. **Ablate what survives.** Only if judgment prose is still large, test whether it changes behavior. Follow [ablation](references/ablation.md). Keep text that wins; delete text that does not.
5. **Report.** Give bytes before and after for each file, the rule-to-enforcer table, the replay ids from the proof packet, and each claim you kept with its reason.

## Scope text to the subtree

- Move a folder-only rule into that folder's `AGENTS.md`: 0 tokens outside the subtree, loaded when working there.
- When a skill's description undertriggers, add a 1-line pointer to root `AGENTS.md` (`Before X, use skill Y`).
- Put GitHub Codex Review `## Code Review Rules` in the narrowest `AGENTS.md` (root for repo-wide invariants, nested package `AGENTS.md` for package rules so root costs 0 tokens) with explicit safe-path exceptions and zero lint/style rules.

## Guardrails

- Never delete a guardrail on the claim that a hook covers it without checking which clients run that hook.
- A check that fails on no real past commit has not proven it would catch the mistake. Keep the prose until it does.
- Do not move prose into a reference just to lower the always-on count when the agent still needs it every turn.

## Files

- [ablation](references/ablation.md): the manual, live test for judgment prose.
