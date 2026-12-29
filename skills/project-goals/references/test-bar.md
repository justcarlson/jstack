# Test bar

Prefer temporary proof in `.proof/`. Keep a permanent test only when all three hold.

1. The compiler, lint, build, schema and runtime invariants cannot catch the failure earlier.
2. It prevents a costly silent regression in auth, permissions, privacy, secrets,
   data integrity, firewall, rollback, deadman behavior, a consumed CLI or wire
   contract, concurrency, ordering or locking.
3. It fails on a real fault through the public surface and survives a valid refactor.

Name the invariant. Run hermetically by default without network, wall clock,
shared state or real home. Target one second per unit and ten per integration.
Reject repo source, docs and config greps, constant echoes, mock counts alone,
empty or disabled tests, one-off rollout checks and minimum-count floors.

For volatile interfaces prefer static checks, real use and paired measurements.
For protocols run deterministic simulation, recorded wire conformance and
seeded faults without mocking internals. See [surfaces](surfaces.md).
Before deleting a safety test, seed its fault and prove another check still
fails. Keep coverage if the fault survives. Never prune by ratio alone.

Run `jstack gate test-budget` and `jstack gate proof verify --check-test-bar BASE`.
For more than 40 net test lines use `jstack gate proof note --test-justification
"INVARIANT and why static checks miss it"`. Explain each new test in the PR.
