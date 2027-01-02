# jstack 4.0.0

Six engineering skills and a public Omarchy VM kit for Claude Code, Codex,
Antigravity, OpenCode and T3 Code. Two standalone Node executables handle
proof, wave admission, delivery and client policy.

## Install

**`npx skills add` installs judgment skills only.** It omits `bin/jstack.mjs`
and `bin/jstack-guard.mjs`. For executable workflows use the full Claude or
Codex plugin, or keep a checkout and run `./install.sh`. Node 24.22+ is the
only runtime dependency for the two bundles. No package install is needed.

```sh
git clone https://github.com/justcarlson/jstack
cd jstack
./install.sh
node bin/jstack.mjs doctor
./install.sh --check
```

If the CLI is missing or doctor reports `full_install: false`, restore the
full plugin first. The installer leaves PATH unchanged. In the skills,
`jstack` means `node <absolute-plugin-root>/bin/jstack.mjs`. Run it from the
target checkout. Keep the clone for linked or copied skills. For example,
to verify a change in another repo from a POSIX shell:

```sh
cli="$PWD/bin/jstack.mjs"
cd "$target"
node "$cli" gate proof init --task "exercise installed command" --level L2
node "$cli" gate proof run --level L1 --label tests --require-tests -- node --test --test-reporter=tap
node "$cli" gate proof run --level L2 --label smoke -- ./tool --version
node "$cli" gate proof verify --markdown
```

The installer detects clients or accepts `--client claude|antigravity|codex|opencode`.
Claude and Antigravity load a staged plugin. Antigravity registers it in
distinct T3 profiles. Codex and OpenCode get skill links or `--mode copy`.
Enable [client hooks](docs/runtime.md#client-hooks) separately for those links.
Use `--only code-review` for a selection with dependencies, `--reconcile` for owned
entries and `--uninstall` to remove managed installs. Foreign entries and
modified copies are preserved. See the [installer API](docs/installer.md).

For marketplace installs use the client's commands.

```text
# Claude Code
/plugin marketplace add justcarlson/jstack
/plugin install jstack@jstack

# Codex
codex plugin marketplace add justcarlson/jstack
codex plugin add jstack@jstack
```

## The 3+3 stack

| Stage | Skill | Decision |
| --- | --- | --- |
| Decide | [`design-principles`](skills/design-principles/SKILL.md) | What can we remove while preserving the contract? |
| Decide | [`project-goals`](skills/project-goals/SKILL.md) | What evidence proves each subsystem on this commit? |
| Decide | [`empirical-research`](skills/empirical-research/SKILL.md) | Which observation would disprove the proposed cause? |
| Ship | [`code-review`](skills/code-review/SKILL.md) | Can independent reviewers demonstrate a blocking defect? |
| Ship | [`perf-analysis`](skills/perf-analysis/SKILL.md) | Does the measured improvement survive paired runs? |
| Evolve | [`create-skill`](skills/create-skill/SKILL.md) | Does removing the instruction hurt blinded outcomes? |

The separate [`omarchy-dev`](skills/omarchy-dev/SKILL.md) kit runs a disposable desktop VM.
For v4, update curated skill lists and selective installs to these names. A full
install retires owned v3 skill links and unmodified copies. Rig overlays apply
to `project-goals` and `code-review`.

## Wave authority

With no factory settings, `jstack wave` uses local leases and the locked quota
ledger. Set `FACTORY_CORE_URL` and `FACTORY_CORE_PUSH_TOKEN` on the coordinator
to delegate claims and explicit stops to factory-core. Its bearer deployment
requires a separate `FACTORY_CORE_READ_TOKEN` for status. Keep tokens out of
arguments and worker environments.

```sh
jstack wave status
jstack wave admit --task-id "$item" --coordinator-id "$actor" --ttl-seconds 900
jstack wave status --task-id "$item"
jstack wave close --lease-id "$item" --coordinator-id "$actor" --reason cannot_reproduce
```

Use a formalized work item. A claim is a factory lease, never a local worker
ticket. Close only to stop work for `expected_behavior`, `cannot_reproduce`,
`too_risky` or `remediated`. Successful work proceeds through blinded review and the factory-core
Lander. Errors never fall back to a local claim. See [wave modes](docs/runtime.md#wave-modes).

## Runtime and development

Run `node bin/jstack.mjs --help` for commands. Read the [runtime guide](docs/runtime.md)
for gates, grants, receipts, evaluation and client setup. [Enforcement](ENFORCEMENT.md)
maps [always-on rules](rules/AGENTS.md) to real boundaries. Keep private tools
and model bindings in a local rig using [the example](rig.example.json).
Do not publish generated overlays, evidence containing secrets or raw history.

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run build
pnpm run build:check
pnpm exec vitest run --maxWorkers=2
node scripts/validate-skills.mjs
node scripts/test-budget.mjs
node bin/jstack.mjs gate debt
pnpm run spec
pnpm run smoke
```

The build checks embedded notices, import closure, launcher sizes and stale
files. Review [protocol checks](spec/README.md), [offline evals](evals/README.md)
and [CI](.github/workflows/ci.yml) before submitting changes.

jstack is an independent [MIT distribution](LICENSE). See [provenance](UPSTREAM.md),
[community notices and credits](NOTICE.md).
It is unrelated to Upstash JStack and OpenJDK jstack.
