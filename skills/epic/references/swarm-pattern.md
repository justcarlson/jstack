# Swarm patterns

Cheap worker swarms (`worker_cheap` / `swarm_worker`) are the default workhorse whenever work splits into 2+ disjoint read-only tracks or bounded independent slices — not a rare fallback. Cheap workers find, audit and implement; reserve `worker_strong` / `review` strictly for synthesis, verification, judging, review, and hard escalations (after 2 cheap-worker failures on the same slice). Read role bindings from `## Roles` in [../SKILL.md](../SKILL.md) or your harness rules. Workers are leaves: no subagents, no messages to Main.

## Lossless swarm (4 stages)

1. **Stage 0, scouts (optional).** 3-5 cheap read-only scouts each map one area and return a list of disjoint tracks: a name, the files or sources, and one question. Skip when the split is already clear.
2. **Stage 1, workers.** One cheap worker per track, in parallel, no overlap. Each writes a raw, unfiltered dump (quotes, numbers, file:line, commands run) to a scratch or artifact file on disk and returns only the path and a 3-line status. Parent context stays clean. Workers do not summarize away detail.
3. **Stage 2, synthesis. Never skip.** One strong model reads every complete dump, not the status lines. It spot-checks the high-impact claims against the raw source (file, log, API, diff) and marks each claim `verified`, `unverified` or `wrong`. Hard rule: never pass a cheap worker's number or quote to the user without this check.
4. **Stage 3, spike (optional).** If Stage 2 leaves a load-bearing guess, run one small profile, repro or experiment to settle it. Then update the synthesis.

Report from the synthesis, with the dump paths as evidence.

## Adversarial refutation

For findings that gate a decision (bugs, risks, root causes):

1. Finders emit structured candidates: `id`, `claim`, `file:line`, `repro`, `impact`.
2. Give each candidate to an independent verifier that did not find it. Its job is to disprove it: read the code, run the repro, look for a guard. Brief it with `Default to real: false`. It flips to `real: true` only with direct evidence (repro output or `file:line`).
3. Keep only candidates with `real: true`. Log the rest as refuted, with the reason. Prefer a verifier from another model family than the finder.

## Several attempts, then judge

For a hard or ambiguous task where one attempt may go the wrong way:

1. Run 2-4 cheap workers in parallel on the same brief, each in its own worktree or scratch folder, each ending with its own proof.
2. A strong judge reads the diffs and proofs. It picks the cleanest passing diff, or synthesizes one from the best parts. It never merges by default.
3. Apply the [proof gate](../../prove/SKILL.md) to the chosen head. Reuse current proof. Delete the other attempts.

Do not use this for routine slices. It costs several workers for one result.
