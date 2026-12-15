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
family. Choose a different family for independent review. The reviewer must
offer `high` as `effort`, `reasoningEffort`, `thought_level` or `variant`.

```sh
node "$PROVE/scripts/review-context/review-brief.ts" \
  --mode sol-loop --base "$BASE" --proof "$PACK/pack.json" \
  --catalog "$CATALOG" --author "$AUTHOR" --reviewer "$REVIEWER" \
  --intent "$INTENT" --out-of-scope "$EXCLUSIONS" --scratch "$SCRATCH"
```

Use an existing scratch directory outside the checkout. Set exclusions to
`none` if appropriate. Omit `--paths` for the full change or repeat it for each
literal repository-relative path. Only use the helper when the reviewer can
read this checkout, the proof and the same files.

Use `--mode council` for an independent score. Each council round starts
fresh. For a later sol-loop round, pass both `--previous <reviewed-sha>`
and `--ledger <path>`. After rebasing, start a fresh review.

Pass only target and task from the result to a new review delegate.
Keep metadata local. The cache holds four counts for each comparison and
scope under the Git directory in jstack-review-v2. A hit never skips proof
validation or grants approval. Use the manual brief for uncommitted work.
