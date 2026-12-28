---
name: ci-retro
description: Make a repository's CI faster from its own run history, then keep it fast. Use when CI is slow, queued, flaky or cold-cached, when auditing CI performance, or after a session that spent its time waiting on or retrying CI.
---

# CI retro

A **retro** for CI: read the CI record, find where PRs wait, and change the
environment so the next run waits less. [GUIDE.md](GUIDE.md) is the playbook
(nine changes, with Boardy's measured results). This file is the procedure.

The CI record is the session log here. Every candidate traces to runs you
measured: a job, a step, a run ID and seconds. Discard a candidate you cannot
trace. A candidate with no measured win stays a proposal.

## Steps

0. **Earned CI.** Put the repo in a lane. `gate`: one `ci-ok` job, no
   `edited` trigger, `push` to main only for deploy or a lockfile cache seed,
   weekly grouped bots. `local`: no CI, for a private solo repo with a
   deterministic `just check`, clean-env `prove`, and no bot auto-PRs. Cut
   what the lane does not need before you tune what is left.

1. **Read the repo's own checks.** Workflows, the build tool's `lint`,
   `typecheck` and `test` scripts, hooks, and the repo's CI notes. A check that
   exists but is unwired, skipped or silently broken is the finding, not a
   reason to build a new one. A repo with no guardrail (no hook and no CI job
   that runs lint, typecheck and tests) is a finding of its own.
   Done when you can list every job, what triggers it and what it runs.

2. **Measure.** Run `scripts/ci-timings OWNER/REPO --runs 100 --steps` for PRs
   (`--event pull_request`) and for main (`--event push`). Split every job into
   queue, setup and run. Note the critical path: the slowest job plus its
   queue. Note cache misses, retries of the same commit and flaky failures.
   Done when each job has p50 and p90 for queue, setup and run.

3. **Find candidates.** Walk the guide's sections against the numbers. Each
   candidate names its category, its evidence, its fix and the seconds it
   should remove from the critical path.

   | Category | Evidence | Fix it with |
   | --- | --- | --- |
   | Queue | queue p90 above the job's run time | a runner change (Runners and gates below) |
   | Setup | install, checkout or toolchain above 10 s; cold PR caches | a cache seeded from main, blobless clone, persistent tool cache |
   | Run | one step dominates the job | faster tool, shared test workers, bigger cores, then shards |
   | Critical path | jobs in sequence, or one job carrying extra work | parallel jobs; move the extra work out |
   | Scope | full suite on a docs-only or one-package change | affected-only runs, a nightly full run, and a test that the skip cannot hide a real change |
   | Local guardrail | CI fails on lint or types an agent could catch locally | a pre-push hook on changed files, under 10 s |
   | Flake | the same commit fails, then passes | fix or quarantine it with an owner; lower parallelism if it races |
   | Dead weight | a job that never failed in 90 days and duplicates another | delete it |

   Follow [no-prose](../no-prose/SKILL.md) when adding rules: mechanical rules become checks that can fail; only judgment calls belong in narrow `AGENTS.md` / coding standards.

4. **Rank.** Order by seconds removed times runs/month, most first. For multi-workflow repos, scour via Lane A `audit-scour` (`wave.py`) and refute weak candidates per [swarm](../swarm/references/orchestrator.md) before picking. Present the evidence-backed list.

5. **Pick.** Apply the candidates the user picks. "Full send" picks every
   candidate in the list. A candidate that cannot show a measured win in step 6
   is reverted and reported, not kept.

6. **Apply and measure again.** One commit per candidate. For each, record
   before and after from the same `ci-timings` columns, on at least three runs.
   Try a new check on a PR before it can block merges. Done when every picked
   candidate is kept with a measured win or reverted with its numbers.

7. **Make it stick.** A required check is the gate (Runners and gates below). Run the full
   suite on main on a schedule when PRs run less than everything. Put the
   before and after table in the PR's Evidence section. Pair with `hindsight`'s
   Weekly waste audit (`ci_runs`, `review_findings_current`, Codex leaks, and
   `no-prose` byte budgets) to catch regressions early.

## Runners and gates

These rules hold for any repository. A team with a private runner pool can
record its labels, capacity and monthly budget in its own `AGENTS.md` or
`CLAUDE.md`; this skill needs none of them.

- **Never register a self-hosted runner on a public repo** (fork PRs run untrusted code); use hosted `ubuntu-24.04`.
- **Keep tiny checks off hosted runners on private repos with a pool.** Hosted bills 1 min minimum, so fold 3-second checks (`pr-body`, `actionlint`, `ci-ok`, `lint`) into existing self-hosted jobs. Use hosted only for secret-isolated deploys, KVM, or repos without a pool.
- **Gate merges on one always-running aggregator (`ci-ok`)** that `needs` every job; filter paths inside the workflow, never `on: paths-ignore`. Require it in a ruleset only after green on main and a PR.

## Files

- [GUIDE.md](GUIDE.md): the playbook behind step 3. Read it before you pick
  candidates, and when you explain a candidate to the user.
- `scripts/ci-timings`: run it in steps 2 and 6. It needs `python3` and an
  authenticated `gh`. Run `scripts/ci-timings --help` first when unsure.
