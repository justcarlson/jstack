# Bounded protocol checks

Run `pnpm run spec` at the repository root. The runner starts one `tla-ts@0.0.33` process per configuration, with one search worker, a 15-second deadline and final liveness checking. It writes `spec-report.json`. Then run the base-branch and report checks.

```sh
node bin/jstack.mjs gate spec lock --base origin/main
node bin/jstack.mjs gate spec check-report spec-report.json --base origin/main --strict-liveness
pnpm exec vitest run -t 'twin '
```

Each row has a safety configuration, a `Live.cfg` temporal property, a `Weak.cfg` counterexample and one in-memory flip of the unique `IF Atomic THEN` guard. `Atomic` denotes the production safeguard named below. A weak run must violate exactly the named invariant with a nonempty trace. The flip changes only that guard under the safety configuration. An incomplete queue, missing floor, timeout or checker error cannot count as success. CI uses the base branch's checker when it exists.

## Bounds and action map

All models allow stuttering and at most one process interruption. Liveness assumes weak fairness of the enabled next step, finite work and eventual success of retries. Terminal states intentionally have no enabled action. A host outage, infinite stream of new commits, unavailable human approval or permanently red CI is outside these liveness claims.

| Model and distinct-state floor | Production actions and bounds | Weaker assumption, harm and backstop |
| --- | --- | --- |
| Install · 12 | `scripts/install.mts` takes one writer lock domain (`Acquire`). `src/skills.mts` copies one new generation (`Stage`), copies bin and plugin files (BundleRuntime), writes its marker (`Seal`) and switches generation 1 to 2 (`Publish`). `Crash` discards uncommitted work. | Unlinking first exposes a missing plugin. `AlwaysInstalled` requires the prior or next release. `pointer` replaces one link by rename. |
| Climb · 21 | `processRun` in `climb.mts` accepts up to two unit-cost rungs following evaluation. `Decide` stages the pair, `publish` switches `.current` in `Commit`, and `holdout` completes `Audit` after each keep. `Crash` abandons staging. One inconclusive retry can discard the pair without charging a rung. | An early ledger write can consume an uncharged rung. `RecoverableRung` requires both visible files to agree. The command lock spans both reads. |
| PrWait · 13 | `classify` in `pr-wait.mts` reduces one required check (`Green`) and one gating review (`Reviewed`). `watch` persists one pending batch (`Poll`). `deliver` writes stdout (`Emit`) before committing the new snapshot (`Save`). `Crash` leaves a pending batch for the next lock holder to recover before delivery. | Saving before stdout silently loses readiness. `NoSilentAck` requires both gates and delivery. Delivery is at least once, so a crash after stdout can repeat a line. |
| ProofPack · 1446 | One L1+ packet, two heads, one active run and one concurrent replay. `baseline` writes once. `execution` admits `Start` and `Replay` with independent reader tickets. `Finish` persists the original head and distinguishes zero work, executed tests and a justified empty run. Each head allows one zero-work result before a retry. `Plant` and `Restore` reserve exclusive mutation access. `Move` changes the input generation (HEAD or tracked tree). One `Block` can be resolved by `Attach`. `Verify` drains readers and requires fresh evidence with tests or the explicit exception. `Crash` drops reader tickets or discards a scratch mutation. | Trusting any prior success lets a stale step verify a new head. `FreshEvidence` also requires a restored tree and resolved blockers. The implementation uses verification, execution admission, reader, label and packet locks. |
| Epic · 90 | `epic-state.mts` checkpoints `Prove` and `Review`, invalidates approval on one `Push`, then ship persists one intent before sending. LostAck, Push and FullStop can intervene before reconciliation. A confirmed effect survives later revocation. | Reusing proof after a push passes an unverified task. `ReadyBeforeMerge` compares the exact proof head and approval. The twin also exercises intersecting path claims. |
| Wave · 497 | `update` in `wave.mts` admits up to three attempts for two seats and two budget units. `quota` reserves one per `Admit`. `Tick` reopens pace, `Trip` fences new work, `Close` charges a reservation, Expire holds the charge until Reconcile, `Crash` leaves active work outstanding and `Gate` compares a pending ticket with the current nonce. A solo admission excludes other seats. | Reusing a reserved unit admits excess spend. `BoundedAdmission` checks committed plus reserved units and seat accounting. The implementation compares exact micro-cents under the ledger lock. |
| FactoryCore · 3925 | Six work items share one repository. The Lander admits up to three at once, retries after one lease expiry and bisects a failing batch. | Skipping the lease check in `Admit` lets a second batch start while the first is verifying. Both `FactoryCore.Weak.cfg` and the flip under `FactoryCore.Safe.cfg` violate `SingleWriter`. |

### FactoryCore bounds

`FactoryCore.tla` specifies the protocol. It has no runtime twin in this checkout. Intake and rollout follow item order so the search can explore competing admissions, both orders of each split and expiry during verification. A human can take over an agent claim until enqueue. Each builder belongs to one of four families. Blinded review requires disjoint families.

The Lander tries every queue prefix. Items 1–4 exercise the cap, item 5 is `core_solo` and item 6 stops for Tier 2 approval. One push can invalidate item 1's proof. Each fresh batch may report zero tests once. Landing requires a positive count, the current head and a test ticket from the current lease. A failed batch splits into two halves that retry separately before new admissions. `BisectDepth` bounds each branch to two splits for three items. The logarithmic bound covers branch depth for batch sizes 1–3. Total test runs can be higher.

Under weak fairness, `FactoryCore.Live.cfg` requires the whole intake to settle. Item 2 must be ejected alone and clean peers must land. Tier 1 item 3 then either verifies on a healthy post-canary or restores its preimage and exits as ejected. A stalled split or a discarded clean half fails this property.

## Store assumptions and twins

The commands share a local filesystem with exclusive file creation, same-filesystem atomic rename, coherent directory reads and process liveness checks. `src/lock.mts` creates a nonce ticket with `wx` in a private staging directory and publishes the nonempty directory by rename to serialize reapers. It hard-links that complete ticket to the public lock path with exclusive creation semantics. A reaper checks local PID liveness before reclaiming a ticket and gives corrupt records a two-second grace period. State writes synchronize the new file and containing directory. The models cover process interruption at protocol boundaries. They abstract away disk corruption, power-loss ordering inside recursive copies, clock skew, provider semantics and the numerical quality of a statistical evaluator. They do not establish unbounded correctness.

The executable twins use `.mts` sources directly so mutations cannot accidentally run an unchanged bundle. `tests/protocols.test.mts` covers wave, epic and climb. `tests/install.test.mts` interrupts publication at the rename boundary. `tests/pr-wait.test.mts` resumes a saved notification. `tests/prove-and-rig.test.mts` changes the Git head between recording and verification. The other integration tests run the actual distributed files.

For each twin, run `jstack gate mutate` with its source file, one exact guard replacement and `-- pnpm exec vitest run -t "twin NAME"`. Inspect the failed assertion in the planted log and the passing restoration before accepting the proof. The packet records both log hashes. No model result substitutes for the behavior check.
