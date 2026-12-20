# Prepare an independent code review

Run the installed script from the repository root with Node 24+, Git and
Python 3. Keep it beside the rest of the installed prove skill. It requires
no npm packages and never launches a reviewer.

Use the current T3 `orchestrator_capabilities` result as a private, temporary
catalog JSON file. Supply exact `providerInstanceId/model` pairs from it.
Keep private model choices out of the public repository. A model ID may hold
slashes: the provider is the text before the first `/`, the model ID is the
rest (`opencode/vendor/model`). Known families are GPT, Claude, Gemini,
DeepSeek, GLM, Kimi (also `moonshot`), Qwen, Llama and Mistral, matched at the
start of the ID or after a vendor prefix. Astra and Sol belong to the same GPT
family. Choose a different family for independent review. Pass `--effort <level>`
(or alias `--variant <level>`, default `high`) to select the reasoning tier; it
validates against the model's catalog options (`effort`, `reasoningEffort`,
`thought_level`, or `variant`) and emits `serviceTier: "default"` and
`fastMode: false` where supported.

```sh
node "$PROVE/scripts/review-context/review-brief.ts" \
  --mode sol-loop --base "$BASE" --proof "$PACK/pack.json" \
  --catalog "$CATALOG" --author "$AUTHOR" --reviewer "$REVIEWER" \
  [--effort xhigh] [--allow-pending-proof] \
  --intent "$INTENT" --out-of-scope "$EXCLUSIONS" --scratch "$SCRATCH"
```

Use an existing scratch directory outside the checkout. Set exclusions to
`none` if appropriate. Omit `--paths` for the full change or repeat it for each
literal repository-relative path. Only use the helper when the reviewer can
read this checkout, the proof and the same files. `--allow-pending-proof` lets Round 1 (rejected with `--previous` or `--ledger`)
start while slow local proof runs: it requires `pack.json` and a clean tree
(allowing only recognized proof, lock, and staging files inside the proof dir),
skips the `head_sha` and `proof-pack.py verify` pre-check, and adds a task note
that local proof runs in parallel and must pass verify before merge.

Use `--mode council` for an independent score. Each council round starts
fresh. For a later sol-loop round, pass both `--previous <reviewed-sha>`
and `--ledger <path>`. After rebasing, start a fresh review.

Pass only target and task from the result to a new review delegate.
Keep metadata local. The cache holds four counts for each comparison and
scope under the Git directory in jstack-review-v2. A hit never skips proof
validation or grants approval. Use the manual brief for uncommitted work.

## Check reviewer output

Validate a finished review and build its PR-body ledger. The reviewer ends with
one `VERDICT: APPROVE` or `VERDICT: CHANGES` line and lists findings as
`S1 [should] path/file.py:42, claim, fix, repro: <cmd/output>` (or
`static-proof: <file:line>` for compile/type/dead-code bugs; never `repro: none`).
The location may also be a Markdown link (`[file.py:42](/abs/file.py:42)` or
`file:///abs/file.py#L42`).

```sh
node "$PROVE/scripts/review-context/review-brief.ts" --parse-review \
  --review-file review.md --base "$BASE" --reviewer "$NAME" --round 1 \
  [--head HEAD] [--format markdown|json] \
  --decision S1=Accepted:fix-ref --decision S2=Declined:reason
```

`--review-file -` reads stdin. It exits 1 unless there is exactly one verdict,
every finding is `blocker`, `major` or `should` (never `nit`, `minor` or
`low`), cites concrete evidence (`repro`/`evidence` or `static-proof: <file:line>`,
never `repro: none`), each file is in `git diff <base> <head>` and each line sits
within 3 lines of a changed hunk, `APPROVE` has no findings and `CHANGES` has
some. Every finding requires an explicit `--decision ID=Accepted|Declined|Deferred:<reason>`
with a non-empty reason (no silent `Accepted` default). Round 1 `APPROVE` prints
`No findings.`. Otherwise it prints a `## Review ledger` table that
`skills/pr/scripts/check-pr-body.py` accepts. Add the earlier rounds' rows yourself.
