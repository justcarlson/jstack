# Test bar

Proof and tests are different things. **Proof** is ephemeral: L2, L3 and L4
evidence in `.proof/` shows this change works on this head, then it is done.
A **test** is permanent: it lives in git, runs on every change, and costs
maintenance forever. Default to proof. Add a permanent test only when it
passes all three gates below.

A red-first repro is proof, not a test. Record it with
`proof-pack.mjs run --expect-fail -- <repro>` before the fix, keep the packet,
and add nothing to git unless the gates pass.

## The three gates

A permanent test must pass every gate.

1. **Beyond static tools.** Types, lint, build and schema validation would not
   catch the bug. If they would, the test is a second copy of them.
2. **High-consequence silent failure.** A break here fails quietly and costs
   something real. The classes:
   - auth, RBAC, CSP or privacy boundaries
   - secrets handling and redaction
   - data loss or corruption
   - firewall, rollback or deadman behavior
   - a wire or CLI contract other programs depend on
   - concurrency, ordering or locking
3. **Black-box refactor invariance.** It calls the public surface (CLI, API,
   function contract) and asserts behavior. A behavior-preserving refactor
   must not break it. If renaming a private helper fails it, it is a trophy.

## Shape

- Hermetic: no network, no clock, no shared state, no real home directory.
- Unit tests run in 1 s or less. Integration tests run in 10 s or less.
- Wired into the default check (`just check`, `npm test`, CI), so it runs.
  A test nobody runs guards nothing.
- Name the invariant in the test name or a one-line comment.

## Reject on sight

- Source-text greps: `readFileSync` or `read_text` on the repo's own code,
  docs or config, then asserting on the text. It checks wording, not behavior.
- Constant-echo: the test restates the value the code returns.
- Mock-call-count only: it asserts a mock was called, not what happened.
- One-off migration or wave trophies: a test written to prove one rollout
  finished, with no lasting invariant.
- `--minimum` count ratchets: a JUnit or test-count floor. It rewards adding
  tests and blocks deleting dead ones.

`proof-pack.mjs verify --check-test-bar <base-ref>` flags `--minimum` floors > 1,
repo-file greps in added test lines, and > 40 net test lines without
`--test-justification`; `scripts/test-budget.mjs` also bans `source_read`,
`minimum_floor`, and `mock_count_only` in `tests/`.

## Surface bifurcation

Pick the bar by what the code is.

- **Fast-moving GUI and metrology apps.** Layout and copy change weekly, so a
  mock-heavy unit test breaks on every refactor and proves little. Prefer
  zero-compile guardrails (types, lint, schema checks) and live surface tools:
  drive the real app (`web`, `native_gui`) and measure it with paired runs
  (`strobe`).
- **Stateful cores, protocols and runtimes.** A silent break here costs data or
  a wire contract. Use zero internal mocks and deterministic simulation
  (`tear`), a planted-bug mutation proof (`proof-pack.mjs mutation`) so the check
  is shown red on a real fault, and wire conformance cassettes that replay
  recorded protocol traffic.

See `surfaces.md` for the `tear`, `strobe` and `motel` recipes.

## Pruning

A suite that only grows is a cost. Delete a test that fails the gates. Before
deleting a safety test (Gate 2), preserve what it proves: mutate or seed the
fault it guards (break the code, flip the check) and confirm another test or
proof still fails. If nothing does, keep the test or move its repro into the
packet. Never prune on count or ratio alone.

## Justify

When a diff adds more than 40 net test lines, record why:

```sh
proof-pack.mjs init --task "..." --test-justification "rejects expired tokens: silent auth bypass"
```

Name the invariant and the gate. `verify --markdown` prints it for review.
