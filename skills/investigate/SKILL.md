---
name: investigate
description: Research primary sources, challenge assumptions, reproduce upstream bugs and find duplicates. Use before selecting a design or asking ship to file a report.
---

# Investigate

Define the decision and the observation that would reverse it. Read
[project goals](../project-goals/SKILL.md) and [principles](../principles/SKILL.md).
Check installed code, current upstream source and releases, prior decisions
and live behavior before relying on summaries. Record version, date, scope,
source permalink or file and line, command, result and uncertainty.

For broad codebase, web or literature investigation, cast parallel read-only
scouts (5–20+ DeepSeek scouts on disjoint angles), saving concise evidence
cards with dead ends and verified links to local files before fresh lead
synthesis.

Start each disputed claim at `default_to_real: false`. Try to disprove it
independently on the intended path. Compare reuse, deletion and new work under
the same constraints. In disposable scratch build the smallest falsifying
prototype with a negative control. Measure cost, correctness and resource use.
Keep contradictory evidence. Separate verified, refuted and unresolved claims.

Return one evidence card per track, **<=350 tokens**. Include claim, primary
source, observation, strongest counterexample, confidence, impact and next
decision. Keep raw authorized evidence local. Reopen decisive originals during
synthesis. A missing result leaves the claim open.

## Upstream reproduction

Locate the exact diagnostic in installed source. Compare last good, first bad
and upstream default HEAD. Check local configuration, forks, release notes
and fixing commits. Search open and closed issues and PRs by error, symptom,
component and synonyms. Read the closest matches, including comments and status.
Distinguish duplicates, fixed but unreleased regressions and new bugs.

Reproduce in a clean supported build with minimal inputs. Drive the real app
or browser path and a working control. Record environment versions, expected
and actual results, frequency, stack frames, revision range and workaround.
Keep local patches separate. Inspect cropped screenshots and logs for account
details, unrelated conversations, private paths, hosts, metadata and secrets.
Use synthetic examples. Verify redaction by reopening every artifact.

Investigation alone grants no filing, upload, public comment or fix. Return a
sanitized draft and links. For authorized publication use ship's Upstream bug mode.

`npx skills add` provides judgment only. For packet commands run
`node bin/jstack.mjs doctor`. Missing runtime? Use `./install.sh` or the full Claude/Codex plugin.
