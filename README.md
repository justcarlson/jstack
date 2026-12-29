# jstack 3.0.0

Six engineering skills and a public Omarchy VM kit for Claude Code, Codex,
Antigravity, OpenCode and T3 Code. Two standalone Node executables handle
proof, orchestration, delivery and client policy.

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
node "$cli" gate proof run --level L2 --label smoke -- ./tool --version
node "$cli" gate proof verify --markdown
```

The installer detects clients or accepts `--client claude|antigravity|codex|opencode`.
Claude and Antigravity load a staged plugin. Antigravity registers it in
distinct T3 profiles. Codex and OpenCode get skill links or `--mode copy`.
Enable [client hooks](docs/runtime.md#client-hooks) separately for those links.
Use `--only ship` for a selection with dependencies, `--reconcile` for owned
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

## Choose a skill

| Skill | When to use it |
| --- | --- |
| [`principles`](skills/principles/SKILL.md) | Decide what to build, reuse, model or remove with 14 short cards. |
| [`project-goals`](skills/project-goals/SKILL.md) | Rank outcomes, choose evidence levels, set budgets and prove the actual target. |
| [`investigate`](skills/investigate/SKILL.md) | Test assumptions, reproduce upstream bugs and check duplicates. |
| [`ship`](skills/ship/SKILL.md) | Draft, review, open or monitor PRs and deliver within the grant. Full stop always bars merge. Council is explicit-only. |
| [`orchestrate`](skills/orchestrate/SKILL.md) | Plan epics, run approved waves, dispatch worktrees and optimize against a locked charter. `ship epic` routes here first. |
| [`evolve`](skills/evolve/SKILL.md) | Prevent repeats, simplify, measure CI or configure consented sources and rigs. |
| [`omarchy-dev`](skills/omarchy-dev/SKILL.md) | Run the separate `omarchy-vm` shell kit in a disposable desktop VM. |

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
[community notices](NOTICE.md) and [PR credits](skills/ship/CREDITS.md).
It is unrelated to Upstash JStack and OpenJDK jstack.
