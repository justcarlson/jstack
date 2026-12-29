# Standalone runtime

Use Node 24.22 or newer. Run `node bin/jstack.mjs --help` for the command list. The installed bundle contains both executables. The ten stable launchers resolve these files relative to their own location. A skills-only install lacks both. Run doctor from the full plugin or checkout.

```sh
node bin/jstack.mjs doctor --json
node bin/jstack.mjs gate debt --root .
node bin/jstack.mjs --json gate test-budget --check-debt
node bin/jstack.mjs gate proof run --require-tests -- node --test
node bin/jstack.mjs wave profiles
```

A leading `--json` returns a `jstack.receipt/1` with capability, action, success and exit code. Without it, each command keeps its own output. Set `JSTACK_CAPTAIN=1` to wrap the receipt for submission or `JSTACK_EVENTS_FILE` to append a JSONEachRow event locally. Events omit arguments, output and paths. No endpoint is required. The metered snapshot provider reads the existing `jstack.rig/1` endpoint and owner-only token. Host plugin discovery reports optional executables in the bundle.

## Client hooks

- Claude Code loads PreToolUse, PostCompact and Stop from `hooks/hooks.json`. Codex 0.180.0 uses the same file through the Codex plugin manifest. Trust the plugin hooks in the client. Both resolve `CLAUDE_PLUGIN_ROOT` inside the plugin cache.
- Antigravity uses the root `hooks.json` with a flat Stop handler.
- OpenCode 2.6.7 users can register the file URL of `plugins/opencode/jstack-guard.ts` in the installed bundle as a V2 plugin. Keep it alongside the bundle so it can resolve the guard. It checks permission requests without charging a call, enforces execution before the tool runs and records compaction. Its named `policy` export is an optional static `tool.use` deny fragment. Only the runtime policy supports human override.

The guard reads one JSON object on stdin. A child cannot settle threads or merge PRs. Use `JSTACK_BASE_REF` for feature branches with a nonstandard base. An explicit human override uses `JSTACK_HUMAN_BREAK_GLASS=1`. To opt into local checks, invoke `bin/jstack-guard.mjs check-git-hook pre-commit` from an existing hook for staged whitespace and tracked debt, or `check-git-hook pre-push` with Git's ref updates on stdin. Installation leaves Git hooks untouched.

## Gates

- Put one row per suppression in a tracked [debt ledger](../debt.md). The UTC sunset is exclusive. Pass `--check-debt` to test-budget or proof verify to require it.
- Initialize a proof packet in the target checkout. Run steps there or pass an explicit `--cwd`. Each step records the full head and tracked tree digest. Refresh older packets with `init --force` and rerun the gates. Verification with `--check-spec-lock origin/main` requires a strict liveness report.
- Use `--require-tests` to read stdout or `--test-report FILE` for a freshly written report. Supported formats for `--report-format` include Vitest JSON, Node TAP, pytest JUnit XML, Go JSON and Cargo JSON events (`vitest`, `tap`, `pytest`, `go`, `cargo`). A wave gate can specify `require_tests` or `report_format`. Zero executed tests or missing completion records fail the gate.
- `gate mutate --file FILE --find TEXT --replace TEXT -- COMMAND` copies the checkout and installed dependencies into a temporary directory before running tests. For Python, Go and Rust, supply `--mutation-runner PROGRAM`. It receives phase, relative file and command arguments. Emit JSON with `phase`, `parsed: true`, positive `executed` and boolean `assertion_failed`. Only the planted phase should fail an assertion and exit 1. Baseline and restored phases must exit 0.
- `gate bench` accepts paired observations or JSON argument arrays via `--baseline-command` and `--candidate-command`. Each command prints JSON containing `value` and any capped metrics. Each round runs ABBA or BAAB after discarded warmup rounds. Set `--min-worthwhile-gain`, `--max-acceptable-loss` and optional `--max-p95-ms`, `--max-peak-rss` and `--max-bundle-bytes`. An inconclusive result at the pair cap cannot authorize a keep.

## Coordination and evaluation

Pass writer paths with `wave admit --path` or `--glob`. A match on `core_solo` in `.jstack/goals.json` requires exclusive writer admission. Repeating the same request with the same ticket path recovers the ticket after an interruption. Use `--state` and `--lease-file` or `--lease-dir` at the gate to validate the nonce against the ledger. Disjoint batches of up to four must also pass together.

`ship status`, `sync` and `merge` accept `--pr ID --driver PROGRAM --grant FILE`. The private owner grant pins `pr`, `head`, `tree`, `merge` and `full_stop`. The driver must enforce the expected head and tree atomically on submission and deduplicate the supplied key.

- `observe ID [KEY]` prints a [typed observation](../src/ship.mts) with checks, review, unresolved count, full-stop state and current PR state. For offline inspection use `--snapshot FILE`.
- Only an authorized merge can call `merge ID HEAD TREE KEY`. An intent is durable before submission. After a lost response, sync observes the same key. A retry needs an explicit `absent_key` confirmation, a current grant and fresh proof. A merged result must identify `merged_head`.

For offline comparisons, run `eval ab-prepare --cases FILE --out BLIND --key PRIVATE` with a JSON array of opaque case IDs. Keep the randomized arm key away from graders. Pass `--key PRIVATE --results FILE` to `eval ab-grade` or `eval ablate`. Each result contains only `id` and an outcome of `pass`, `fail`, `excluded` or `unsupported`. The report counts missing and excluded records separately and compares complete pairs.
