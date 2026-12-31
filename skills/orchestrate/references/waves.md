# Two lanes

Run `jstack wave profiles` and `status`. Resolve roles, quotas and allowed
targets first. Use one private ledger per coordinator. Before dispatch use
`jstack wave admit` with profile, pool, run, task, wave and coordinator IDs,
exact provider, model and options, idempotency key and `--ticket-out`. Pass
each writer's `--path` or `--glob` against the right repo. Serialize core_solo
and overlapping scopes. Recover a lost ticket with the same request.
Never swap providers after denial.

## Read-only scour and refutation

Default to DeepSeek-first high-fan-out scour: up to 40 metered DeepSeek scouts
across disjoint angles, with pace-aware spillover so Venice never burns out
early. Burst up to 40 metered seats on green pace (<=1.00x), auto-throttle to
12 yellow seats + spill extra swarm workers to flat-rate `@helium` on yellow
(1.00–1.10x), and route swarms cleanly to flat-rate `@helium` when red (>1.10x)
or the daily cap is hit. Use epic-scout, hill-climb-scout or audit-scour. Check
fresh snapshot, pace and quota windows. Metered calls need private auth,
matching live lease (`JSTACK_WAVE_LEASE` or coordinator ledger) and final-hop
enforcement. No council exception. Shrink or report uncovered tracks on
constrained budget.

Map disjoint questions; scouts write concise <=800-word reports/cards with
verified sources and dead ends to local files and return paths and <=350-token
cards for fresh lead synthesis. Fresh synthesis reopens decisive sources,
preserves minority views and records verified, unresolved and wrong claims.
Switch family if one pool authored >=40%. For refutation use an independent
judge with `default_to_real: false`. Require a tested counterexample or direct
proof. Run a bounded spike for critical unknowns.

## Writers and selection

Default one, up to 12 isolated worktree writers (metered DeepSeek primary,
flat-rate `@helium` backup on yellow/red pace or daily cap). Use epic-code,
hill-climb-rung or hard-bug-bon. Separate ports, DBs and fixtures. Export
comma-separated `JSTACK_ALLOWED_GLOBS`. Keep briefs under 2,500 tokens. Return
patch.diff, result.json and bounded test.log. Never execute worker commands as
gates. Check worker totals with `jstack wave worker --tool-calls N --compactions N`
without hooks. Stop and split at 300 calls or over two compactions.

Use `jstack wave gate --manifest M --candidate DIR --lease-file L --state S`.
Trust the owner's allowlist, protected paths, base SHA and nonempty gate IDs.
Reject escapes, binaries and symlinks. Test a clean detached tree. Revalidate
nonce at acceptance. Run `jstack wave select --manifest M --candidates DIR ...
--lease-dir D --state S --key-out KEY`. Keep the blinding key from the judge.

- Zero pass permits one budgeted repair then block or escalate.
- One or disjoint passes integrate directly. With `--disjoint` require combined
  proof. Isolate a failed batch linearly and escalate interacting changes.
- For two to four competing passes use a separate fresh cross-family merge
  model, shuffled anonymous packets <=4K each and <=22K total. Bracket larger
  sets in groups of two to four. Preserve losing failure cases. Record pick,
  port or reject_all, base, ports, rejections, distinguishing check and
  residual risk. Rebuild on clean base and rerun all gates.

Close every lease with `jstack wave close --lease-id ID --status STATUS` and
measured cost if known. Keep the reserved ceiling on unknown spend or timeout.
Reconcile interrupted work. Distinguish compaction disabled from access or
quota failures. Stop on a circuit breaker.
