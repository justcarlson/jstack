---
name: model-protocol
description: Model stateful protocols with TLA+ (tla-ts) or Quint before coding. Use for crash-between-writes, retries after unknown outcomes, sweeps, alarms, Effect + XState lifecycles, or concurrent writers.
---

# Model a protocol

A protocol is a set of steps that share durable state: a request, background delivery, recovery sweep, alarm, or erase on one record. Example tests run one order. A model checker explores every interleaving within small bounds, including a crash between any two steps.

Model before design review or coding waves so reviewers argue over a counterexample trace instead of prose.

## When to model (and when to skip)

Model when steps can interleave or stop halfway:

- A crash can land between two writes or between a read and a write.
- A retry re-sends after a timeout or unknown outcome.
- An alarm, cron sweep, outbox, or `waitUntil` finishes work a request started.
- Two writers or fibers mutate one record, or an XState lifecycle shares state with Effect background work.

Skip a formal model for a pure fold, a read-only path, or a single atomic write; use property-based or deterministic model tests (`tear` in [prove](../prove/SKILL.md)). An urgent fix to an unmodeled protocol does not wait for a model: land it with a failing-then-passing behavior test, then model the protocol if the race surface stays active.

## Tooling

`jstack` stays a pure plugin (skills, rules, hooks, stdlib Python). Model checkers live in the target repository:

- **TLA+ with pinned `tla-ts`:** keep specs in plain TLC-compatible TLA+ (`.tla` and `.cfg`). Pin an exact `tla-ts` version in `devDependencies` and run it in a bounded Node child process or CLI (`npx tla-ts -config spec/<Name>.cfg spec/<Name>.tla`).
- **Quint + `quint-connect-ts`:** for Effect + XState systems, mirror or author the protocol in Quint (`.qnt`) and replay generated traces through typed Effect drivers via `quint-connect-ts` with post-action state comparison enabled.
- **`everystate`:** check observed runtime or test logs against a TLA+ spec in the reverse direction to confirm real executions stay within the model.

See [references/patterns.md](references/patterns.md) for `.cfg` templates, `tla-ts` runner JSON, `spec-lock.json`, and Effect replay recipes.

## Workflow

1. **Make every `await` a step.** Match the store's real atomicity. Writing a record and its recovery index in two calls needs two steps so a crash or sweep can land between them.
2. **Document assumptions and action map.** In the spec folder's `README.md`, list every store assumption, the exact bounds checked, and the function/`await` behind each spec action.
3. **State each invariant in words.** Put a one-line prose rule beside every formula. Protocols that owe later work (sweep, alarm, outbox) need a findability invariant (such as `OwedIsFindable`).
4. **Maintain three config shapes:**
   - **Safety (`.cfg`):** `INVARIANTS` at small bounds plus a minimum distinct-state floor (`min_states`). A drop in explored states flags unreachable branches or broken `Init`/`Next`.
   - **Liveness (`.cfg`):** `PROPERTY` under fairness (`WF`/`SF`) and a finite crash/retry budget. Keep every invariant in a safety config too.
   - **Weaker-assumption (`.cfg`):** relax an assumption the store cannot enforce (split writes, commit races). Must **fail** with the exact expected invariant name and a nonempty trace (`trace_len >= 1`). Record the harm and production backstop in `README.md`; for countable work, add a non-blocking balance alarm (`accepted = delivered + pending + erased`).
5. **Flip every guard.** For every invariant except `TypeOK`, remove or weaken the guard line once (must occur in the spec exactly once) and check that invariant alone to prove it violates by name.
6. **Pair every flip with a twin test and mutation proof.** Replay the counterexample against real code (for example, pausing two Effect fibers at the read/write seam). Prove the twin catches the bug with `proof-pack.py mutation --file <src> --find <guard> --replace <broken> -- <test cmd>`. Never treat a source-text grep of the guard as proof.

## Anti-verification-theater rules

Classify every checker run into three outcomes:

| Outcome | Meaning |
| --- | --- |
| `checked` | Search completed (`queue_empty: true`) with `distinct_states >= min_states` |
| `counterexample` | Invariant, property, or deadlock violation with a nonempty trace |
| `not-checked` | Timeout, budget cap, invalid input, empty or incomplete search, or runner crash |

- **`not-checked` is never a pass.** Safety `not-checked` fails CI. Liveness `not-checked` emits `::warning::not-checked: <config>: <reason>` and leaves the claim open; a liveness counterexample still fails CI.
- **Bound every claim.** Write "checked at these bounds", never "proved".
- **Lock specs against `origin/main`.** Run `spec-lock.py` in CI so a PR cannot drop invariants, disable `CHECK_DEADLOCK`, lower `min_states`, or omit weaker configs or flips.

## Base-branch spec lock and CI gate

Run `scripts/spec-lock.py` (stdlib Python) locally and alongside `ci-ok`:

```sh
python3 scripts/spec-lock.py lock --base origin/main
python3 scripts/spec-lock.py check-report spec-report.json --base origin/main
```

Wire it into [prove](../prove/SKILL.md) with `proof-pack.py verify --check-spec-lock origin/main --spec-report spec-report.json`, and install [templates/spec-gate.yml](templates/spec-gate.yml) beside `ci-ok` so CI executes the base branch's own `spec-lock.py`.

## Layer-2 worker

Under an `epic` Orchestrator, model flagged protocols before coding waves (or update specs, twins, and `spec-lock.json` inside your file scope) without starting subagents. Return checked bounds, counterexamples, `spec-lock.py` output, and a verified `proof-pack.py` packet with `mutation` proofs.

## Files

- [references/patterns.md](references/patterns.md): `.cfg` shapes, `tla-ts` report schema, `spec-lock.json`, Quint + `quint-connect-ts`, `everystate`, and `mutation` recipes.
- [templates/spec-gate.yml](templates/spec-gate.yml): reusable base-branch CI gate beside `ci-ok`.
- `scripts/spec-lock.py`: stdlib Python CLI (`lock`, `check-report`, `self-test`).
