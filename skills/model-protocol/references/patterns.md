# Protocol modeling patterns

Concrete templates for TLA+ (`tla-ts`), Quint (`quint-connect-ts`), `everystate`, `spec-lock.json`, and twin mutation proofs. All checker dependencies live in the target application repo, not in `jstack`.

## 1. Three `.cfg` shapes (plain TLC-compatible TLA+)

Keep `.tla` modules portable so both pinned `tla-ts` and TLC accept them.

### Safety (`spec/OrderOutbox.cfg`)

Check every safety invariant at small bounds. Pair with a `min_states` floor in `spec-lock.json` so a broken guard that prunes the state space fails immediately.

```tla
SPECIFICATION Spec
CONSTANTS
  MaxCrashes = 1
  MaxRetries = 1
  AtomicRecordAndOutbox = TRUE

INVARIANTS
  TypeOK
  OwedIsFindable
  SameIdempotencyKey
```

### Liveness (`spec/OrderOutboxLiveness.cfg`)

Put temporal `PROPERTY` checks in their own config with fairness (`WF_vars(Sweep)`, `WF_vars(DrainOutbox)`) and finite crash/outage budgets. Keep every safety invariant in the safety config too.

```tla
SPECIFICATION LiveSpec
CONSTANTS
  MaxCrashes = 1
  MaxRetries = 1
  AtomicRecordAndOutbox = TRUE

PROPERTIES
  EventuallySettled
```

### Weaker assumption (`spec/OrderOutboxSplitWrites.cfg`)

Relax an assumption the deployed store does not guarantee (for example, writing the record and the sweep index in two calls). The suite expects a `counterexample` naming the exact violated invariant (`OwedIsFindable`) and a nonempty trace.

```tla
SPECIFICATION Spec
CONSTANTS
  MaxCrashes = 1
  MaxRetries = 1
  AtomicRecordAndOutbox = FALSE

INVARIANTS
  TypeOK
  OwedIsFindable
```

Document the failure trace, real-world harm, and production backstop in `spec/README.md`. When work is countable, add a non-blocking production balance alarm (such as `accepted = delivered + pending + erased`); a gap fires the alarm without blocking traffic.

## 2. Spec folder `README.md` template

Keep one short `README.md` beside the `.tla` or `.qnt` files:

```markdown
# <Protocol> specification

## Bounds and assumptions
- Bounds: 1 request, MaxCrashes = 1, MaxRetries = 1. Results are checked at these bounds, not proved unbounded.
- Assumptions:
  1. Record + outbox row + alarm arm commit in one transaction (verified by `<store-test>`).
  2. Sweep runs after crash recovery (weaker gap tracked by `OrderOutboxSplitWrites.cfg`; backstop: non-blocking balance alarm `accepted = delivered + pending + erased`).

## Invariants
- `OwedIsFindable`: every accepted item not yet settled is indexed or has an armed outbox entry.
- `SameIdempotencyKey`: retries for one submission reuse the same provider key.

## Action map
| Spec action | Source function | `await` boundary |
| --- | --- | --- |
| `AcceptAndArm` | `src/intake.ts:acceptOrder` | `tx.commit()` |
| `SweepTick` | `src/sweep.ts:runSweep` | `store.listOwed()` -> `deliver()` |

## Guard flips and twins
| Flip | Invariant | Twin test | Last mutation check |
| --- | --- | --- | --- |
| `same-key-guard` | `SameIdempotencyKey` | `test/intake-race.test.ts` ("reuses key after retry") | 2026-12-15 (`proof-pack.py mutation`) |
```

## 3. Runner wrapper (`tla-ts`) and JSON report schema

Pin `tla-ts` to an exact version in `package.json` (`"tla-ts": "0.0.10"` or your vetted exact version). Run each check in a bounded Node child process so a state explosion or hang hits the timeout and reports `not-checked` instead of stalling or passing silently.

Emit a JSON report matching `scripts/spec-lock.py check-report`:

```json
{
  "safety": [
    {
      "config": "spec/OrderOutbox.cfg",
      "status": "checked",
      "distinct_states": 1482,
      "min_states": 1200,
      "queue_empty": true
    }
  ],
  "liveness": [
    {
      "config": "spec/OrderOutboxLiveness.cfg",
      "status": "checked"
    }
  ],
  "weaker": [
    {
      "config": "spec/OrderOutboxSplitWrites.cfg",
      "status": "counterexample",
      "expected_invariant": "OwedIsFindable",
      "violated_invariant": "OwedIsFindable",
      "trace_len": 4
    }
  ],
  "flips": [
    {
      "name": "same-key-guard",
      "status": "counterexample",
      "expected_invariant": "SameIdempotencyKey",
      "violated_invariant": "SameIdempotencyKey",
      "guard_occurrences": 1,
      "trace_len": 3
    }
  ]
}
```

Result classification rules in your runner:
- Return `checked` only when the search completed (`queue_empty: true`) with zero violations and `distinct_states >= 1`.
- Return `counterexample` only when the checker reported an invariant, property, or deadlock violation with a trace (`trace_len >= 1`).
- Return `not-checked` with a `reason` string on timeout, state/depth cap, syntax error, empty state graph, or child process crash. Never coerce `not-checked` to `checked`.

## 4. `spec-lock.json` manifest

Place `spec-lock.json` beside the specs (or at repo root) and track it in Git. `scripts/spec-lock.py` reads the base-branch copy (`git show origin/main:...`) so a PR cannot lower a floor, delete a config, or drop a flip.

```json
{
  "safety": [
    { "config": "spec/OrderOutbox.cfg", "min_states": 1200 }
  ],
  "liveness": [
    { "config": "spec/OrderOutboxLiveness.cfg" }
  ],
  "weaker": [
    { "config": "spec/OrderOutboxSplitWrites.cfg", "expected_invariant": "OwedIsFindable" }
  ],
  "flips": [
    { "name": "same-key-guard", "invariant": "SameIdempotencyKey", "spec": "spec/OrderOutbox.tla" }
  ]
}
```

## 5. Effect + XState: Quint, `quint-connect-ts`, fiber replay, and `everystate`

When XState owns the lifecycle state machine and Effect owns I/O, retries, errors, and services:

1. **Trace generation to Effect (`Quint` + `quint-connect-ts`):**
   - Model transitions and invariants in `.qnt`.
   - Generate ITF traces (`quint run --out-itf=...`) and replay them through a typed `quint-connect-ts` Effect driver.
   - Enable post-action state comparison (`compareState`) so an action that succeeds with the wrong resulting state fails immediately.
2. **Deterministic fiber-race replay in Effect:**
   - Translate a TLA+ counterexample trace into a deterministic Effect test using `Deferred` barriers to pause two fibers at the exact `await` seam (for example, between a read and a stale save).
   - Verify the unguarded code reproduces the counterexample (losing the erase or outbox marker), and the guarded code preserves the invariant on the exact same schedule.
   - Note scope in `README.md`: an in-memory store replay proves the protocol logic; the deployed store still needs a runtime check for its real atomicity.
3. **Runtime trace conformance (`everystate`):**
   - Emit structured state-transition logs from tests or staging runs and feed them to `everystate` against the `.tla` model to verify observed execution histories stay inside the modeled state space.

## 6. Guard flips and `proof-pack.py mutation`

For each invariant other than `TypeOK`:
1. In the spec test runner, assert the guard line occurs in the `.tla` file **exactly once** (`guard_occurrences === 1`), replace it with the unguarded expression, and run the checker against that invariant alone. Require `violated_invariant === expected_invariant` and `trace_len >= 1`.
2. Prove the real-code twin test catches the matching code bug with `proof-pack.py mutation`:

```sh
proof-pack.py mutation \
  --file src/intake.ts \
  --find "if (existing.erasedAt) return existing;" \
  --replace "/* guard removed */" \
  --label sticky-erase-twin \
  -- pnpm test test/intake-race.test.ts
```

`proof-pack.py mutation` plants the broken line, requires the twin test to fail for real, restores the exact bytes (advancing mtime so builds refresh), and requires the twin test to pass again. Then stamp the packet with base-branch spec lock verification:

```sh
proof-pack.py verify --markdown --check-spec-lock origin/main --spec-report spec-report.json
```
