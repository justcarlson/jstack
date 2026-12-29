# jstack

Agent skills for shipping real pull requests in Claude Code, Codex, Antigravity, OpenCode and T3 Code.

jstack is an independent companion and patched distribution of Theo Browne's [t3dotgg/tstack](https://github.com/t3dotgg/tstack). It carries tstack's core workflow with community fixes applied, plus a PR body standard and companion skills.

Not affiliated with Upstash JStack or OpenJDK `jstack`.

Current release: v2.6.0.

## Quick install

With the [skills CLI](https://github.com/vercel-labs/skills), for every client it finds:

```sh
npx skills add justcarlson/jstack -g
```

For Antigravity, run `./install.sh --client antigravity` from a clone. This also migrates old T3 Code profile links so Antigravity can read skills outside the profile.

From a clone, one installer sets up every client it detects:

```sh
git clone https://github.com/justcarlson/jstack
cd jstack
./install.sh                         # every client it detects
./install.sh --client codex --only full-send
./install.sh --check                 # exit 0 only with no conflicts or duplicates
./install.sh --uninstall             # remove only what jstack installed
```

The installer stages one rendered bundle (skills with your rig filled in, manifests, guard hooks and rules) under `~/.local/share/jstack/rendered/plugin`. Claude Code and Antigravity load that bundle as a native plugin. The installer keeps skill links for Codex and OpenCode. Enable their [guard adapters](docs/runtime.md#client-hooks) separately.

| Client | How it loads jstack | Detected by |
| --- | --- | --- |
| `claude` | Native plugin `jstack@jstack`, registered with the `claude` CLI against the bundle | `~/.claude` |
| `antigravity` | `~/.gemini/config/plugins/jstack` links to the bundle. Each distinct T3 profile registers `~/.gemini/config/plugins` in `<profile>/config/plugins.json`. | `~/.gemini` or T3's `~/.t3/userdata/providers/antigravity` |
| `codex` | Skill links in `$CODEX_HOME/skills` (default `~/.codex/skills`) | `$CODEX_HOME` or `~/.codex` |
| `opencode` | Skill links in `$XDG_CONFIG_HOME/opencode/skills` (default `~/.config/opencode/skills`) | `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode` |

Installing the plugin removes the old per-skill links jstack made in `~/.claude/skills` and `~/.gemini/config/skills`, so no skill loads twice. A skill folder jstack did not make is left alone and `--check` names it as a conflict. `--only`, `--no-deps` and `--mode copy` apply to Codex and OpenCode: `--only` adds the sibling skills a skill calls, so `--only full-send` also installs `prove`, `sol-loop`, `file-pr`, `babysit-pr`, `leaving-pr-comments` and `pr`. The installer needs Node 24.22+ and puts nothing on your `$PATH`.

As a plugin:

```text
# Claude Code 2.1.275 or later
/plugin install jstack --marketplace justcarlson/jstack

# Older Claude Code
/plugin marketplace add justcarlson/jstack
/plugin install jstack@jstack

# Codex
codex plugin marketplace add justcarlson/jstack
codex plugin add jstack@jstack
```

## Guard hooks

Run `node bin/jstack.mjs doctor --json` to inspect the [standalone commands](docs/runtime.md). The guard runs in a separate Node process. It denies malformed requests, ambiguous privileged calls and failed worker reservations.

- `hooks/pre-tool-guard.mjs` runs before every tool call, including calls wrapped in `mcp_t3-code_tool_call`, `call_mcp_tool`, `call` and `execute`, and shell tools. It blocks ruleset and branch-protection edits, `gh auth token` and `--show-token`, pushes to `main` or `master`, Git verification bypasses, child merges and thread settlement, and Antigravity's native `schedule` tool (use T3 `schedule_task` or `watch_pull_request`). Merge an authorized PR in a repo you own with `gh pr merge --squash` once `ci-ok`, `proof-pack.mjs verify`, `check-pr-body.mjs`, clean Codex Review when active, and cross-family `sol-loop` on high-risk diffs pass. Reading or writing a file that only mentions a blocked command is fine.
- `hooks/stop-proof-guard.mjs` blocks a stop on a feature branch when the packet lacks a verified stamp for the current head or the tracked tree has changed since verification. Run `proof-pack.mjs verify` again. A feature branch ahead of its base also needs a packet. Use `proof-pack.mjs note --status partial` or `--status blocked` for an unfinished handoff. Default branches, non-Git directories and repeated Stop hooks are exempt.

For T3 delegates and subagents, the plugin denies the next tool after 300 allowed calls. Claude Code also stops tools after the third `PostCompact` event. Each child thread has its own counter under `$XDG_CACHE_HOME/jstack/worker-guard` (default `~/.cache/jstack/worker-guard`). The cache stores only event markers under a hashed thread ID. For clients without hooks, use the [swarm check](skills/swarm/references/orchestrator.md#wave-admission-leases-and-deterministic-gate-wavepy) with reported totals.

`council` and `sol-loop` record reviews in the PR body `## Review ledger`. `hindsight` reads the ClickHouse `agent.*` tables. The living plan and issues hold epic state.

## Skills

Main holds intent and taste. In `epic`, `swarm` and `hill-climb`, one `swarm_orchestrator` (fallback `lead`) runs Two-Lane swarms via `wave.mjs`: Lane A read-only scour/refutation and Lane B `<=4` isolated worktree writers (0 metered), verified by deterministic gates and a separate merge model.

### Layer 0: Main (intent and taste)

| Skill | Use it to |
| --- | --- |
| `epic` | Route epics, multi-repo work, 3+ parallel threads or multiple waves through one Orchestrator without polling |
| `swarm` | Run parallel tracks with `swarm` or approve the split first with `swarm plan` |

`epic` wakes only on `plan_ready`, `taste_pick`, `needs_user`, `done` and `blocked`; `swarm` wakes only on `plan_ready`, `needs_user`, `done` and `blocked`.

### Layer 1: Orchestrator (multi-wave execution)

The Orchestrators are not separate skills. They read `epic`'s and `swarm`'s references:

| Reference | Covers |
| --- | --- |
| `skills/epic/references/orchestrator.md` | Stages 1–6: discovery, living plan, issues, worktree waves, sequential merge, live proof and handoff |
| `skills/epic/references/taste-loop.md` | Multi-model Taste Showcase for UI, UX and feel work |
| `skills/epic/references/full-auto.md` | `epic full auto`: council self-approval, hill-climb loop, strict autonomy gates |
| `skills/swarm/references/orchestrator.md` | Worker effort and concurrency for lossless audits, parallel implementation, adversarial refutation and best-of-N attempts |

| Skill | Use it to |
| --- | --- |
| `t3-launch-worktrees` | Launch T3 Code threads in the right checkout |
| `hill-climb` | Optimize a locked metric across four Pareto-Island lanes with a sealed holdout and anti-Goodhart gates |

### Layer 2: Workers and quality gates

The core tstack workflow, patched. [UPSTREAM.md](UPSTREAM.md) pins the upstream commit and lists each patch in `patches/`. Each skill works alone too: a standalone `full send` stays direct.

| Skill | Use it to |
| --- | --- |
| `full-send` | Take work from its current state to a merged PR without check-ins |
| `full-stop` | Do the `full-send` workflow, then stop with the PR ready for you to merge |
| `council` | Get three models to review a change or plan, with scores |
| `sol-loop` | Loop a reviewer model over your diff until it approves |
| `babysit-pr` | Watch a PR through review and CI |
| `file-pr` | File a short, focused pull request |
| `pr` | Write PR bodies as Summary, Evidence and Merge Danger, with a visual; ships a CI lint |
| `prove` | Prove a change works with an L0-L4 evidence ladder and a mechanical proof packet |
| `model-protocol` | Model stateful protocols with TLA+ (`tla-ts`) or Quint (`quint-connect-ts`), anti-verification-theater rules, twin mutation proofs, and a base-branch spec lock |
| `leaving-pr-comments` | Mark agent-written GitHub comments as agent-written |
| `modernize` | Bring an old PR up to date, idea first and branch second |
| `distill` | Question big-picture abstractions, cut branches and LOC by 2-4x, tighten types with discriminated unions, and wire AI linting rules |
| `principles` | Name the engineering principle a design or change follows or breaks, from short cards with a check for each |
| `shift-left` | Turn a correction or late bug into the earliest check that prevents the same mistake |
| `no-prose` | Turn agent-facing rules into hooks, lints or tests proven on a past commit, and prune the prose left over |
| `takeover` | Finish another agent's PR, branch or thread, keeping its credit |
| `omarchy-dev` | Test Omarchy changes in throwaway Omarchy VMs, the way upstream does |

### Ops, setup and utilities

| Skill | Use it to |
| --- | --- |
| `jstack-setup` | Describe your local tools and fallback model once, and render them into deployed skills |
| `hindsight` | Find agent mistakes that repeat across sessions and fix each at its source |
| `hindsight-setup` | Choose which agent logs `hindsight` reads |
| `ci-retro` | Make CI faster from its own run history |
| `bug` | Take an upstream bug from first error to a merged fix |
| `t3-ids` | Identify and resolve T3 Code thread, project, environment, run, scheduled-task, link and MCP/Executor IDs across hosts |

## Make them yours

The skills name no models, hosts or private paths. Put those in your own instructions:

- Put your model roster in `AGENTS.md` or `CLAUDE.md`, for example the three `council` members and the `sol-loop` reviewer. The skills use the models you name there.
- Run `hindsight-setup` once. It writes `~/.config/hindsight/sources.json`, which tells `hindsight` which harness logs and stores to read.
- Run `jstack-setup` once. It writes `~/.config/jstack/rig.json` (mode 0600, names only, never committed), and `./install.sh --reconcile` renders it into deployed skills such as `prove`. [rig.example.json](rig.example.json) shows the shape. Without a rig, installs stay stock.

Paste this into your agent to do it all:

```text
Install jstack from github.com/justcarlson/jstack with ./install.sh.
Run the jstack-setup skill: inventory my tools, show the table, ask once, write ~/.config/jstack/rig.json.
Run ./install.sh --reconcile, then ./install.sh --check and jstack-rig.mjs check until both pass.
Then run hindsight-setup. Keep secrets and private hostnames out of any repo.
```

## Development

Edit the Effect TypeScript entry points (`.mts`) and shared modules in `src/`. Run `pnpm run build` and commit the regenerated executables alongside the source. Rolldown embeds runtime dependencies into each command. The three existing names `pr-wait`, `ci-timings` and `hindsight-discover` remain directly executable. Installed skills, hooks and the [installer API](docs/installer.md) need only Node 24.22+ and the tools used by each command. Development uses the pinned pnpm toolchain. See the [protocol checks](spec/README.md) for model bounds and mutation tests.

```sh
pnpm install --frozen-lockfile
pnpm run build:check
pnpm run check
pnpm run spec
pnpm run smoke
node scripts/validate-skills.mjs        # frontmatter, links, manifests, size budget
node scripts/check-privacy.mjs --all    # secret files and private markers in tree and history
node scripts/test-budget.mjs            # test lines, test:source ratio and banned test patterns
node scripts/ci-benchmark.mjs --repos . # CI and test scorecard
node evals/run_epic_evals.mjs --self-test  # offline epic behavior evals
node evals/run_hill_climb_evals.mjs --self-test  # offline check of the 8 hill-climb behavior evals
node skills/hill-climb/scripts/climb.mjs self-test  # black-box check of the climb engine
node skills/distill/scripts/distill-metrics.mjs self-test  # black-box check of distill metrics
node skills/model-protocol/scripts/spec-lock.mjs self-test  # base-branch spec lock and report checks
pnpm test
```

The [epic behavioral evals](evals/README.md) grade the `epic` layers by tool-call trajectory. CI runs only their offline self-test.

`size-budget.json` caps each skill at 250 bytes of description and 6,144 bytes of body. Skills already over a cap keep their current size as a ceiling that can only go down. `caps.total_description_bytes` ratchets the sum of all descriptions the same way, since every client loads them. After you shrink one, run `node scripts/validate-skills.mjs --write-budget`. `test-budget.json` caps test lines, the test:source ratio and banned test patterns the same way: delete tests, then run `node scripts/test-budget.mjs --write`. `prove`'s `references/test-bar.md` says which tests earn a place.

CI runs these checks with gitleaks, shellcheck, actionlint, tsrs, oxlint, oxfmt and the skills CLI. One `ci-ok` job gates the merge. A weekly job checks links.

## Related public skill repos

- [justcarlson/agent-box](https://github.com/justcarlson/agent-box): disposable Linux desktops for browser and GUI agents
- [justcarlson/mcp-gateway-spec](https://github.com/justcarlson/mcp-gateway-spec): a specification and conformance checker for MCP gateways
- [justcarlson/taildoc](https://github.com/justcarlson/taildoc): private document publishing over Tailscale

## Credits and license

MIT. See [LICENSE](LICENSE). Upstream licenses, community patch authors and other credits are in [NOTICE.md](NOTICE.md). Upstream sync policy is in [UPSTREAM.md](UPSTREAM.md).
