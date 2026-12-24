# Prepare an independent code review

Run the installed script from the repository root with Node 24+, Git and
Python 3. Keep it beside the rest of the installed prove skill. It requires
no npm packages and never launches a reviewer.

Use the current T3 `orchestrator_capabilities` result as a private, temporary
catalog JSON file (keep private model choices out of the public repo). Pass
exact `providerInstanceId/model` pairs (`--author`, `--reviewer`) from different
model families; `--effort <level>` (alias `--variant`, default `high`) validates
against the catalog.

```sh
node "$PROVE/scripts/review-context/review-brief.ts" \
  --mode sol-loop --base "$BASE" --proof "$PACK/pack.json" \
  --catalog "$CATALOG" --author "$AUTHOR" --reviewer "$REVIEWER" \
  [--effort xhigh] [--allow-pending-proof] \
  --intent "$INTENT" --out-of-scope "$EXCLUSIONS" --scratch "$SCRATCH"
```

Use an existing scratch directory outside the checkout, only when the reviewer
can read this checkout, the proof, and the same files. Omit `--paths` for the
full change or repeat it per literal repo-relative path. `--allow-pending-proof`
(Round 1 only) lets review start while local proof runs in parallel.

Use `--mode council` for a fresh score; for a later `sol-loop` round pass
`--previous <reviewed-sha>` and `--ledger <path>` (start fresh after rebasing).
Pass only `target` and `task` to the delegate and keep `metadata` local. Use the
manual brief for uncommitted work.

## Check reviewer output

```sh
node "$PROVE/scripts/review-context/review-brief.ts" --parse-review \
  --review-file review.md --base "$BASE" --reviewer "$NAME" --round 1 \
  [--head HEAD] [--format markdown|json] \
  --decision S1=Accepted:fix-ref --decision S2=Declined:reason
```

`--review-file -` reads stdin. The script validates the verdict, finding
severities (`blocker`/`major`/`should`), concrete evidence (`repro` or
`static-proof: <file:line>`, never `repro: none`), diff-hunk locations, and
explicit non-empty `--decision` reasons, then prints `No findings.` (Round 1
`APPROVE`) or a `## Review ledger` table accepted by `check-pr-body.py`. Add
earlier rounds' rows yourself.
