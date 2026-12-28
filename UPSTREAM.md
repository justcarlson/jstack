# Upstream Tracking

`jstack` tracks upstream MIT skill repositories by exact commit SHA and records every local patch cleanly so merged upstream fixes can be dropped without losing history.

## Pinned upstream commits

| Upstream | Commit | Date | Skills tracked |
| --- | --- | --- | --- |
| [t3dotgg/tstack](https://github.com/t3dotgg/tstack) | `11e37a74d0a6868c121cd0910ab2b3bd9873b92a` | 2026-11-11 | `babysit-pr`, `council`, `file-pr`, `full-send`, `full-stop`, `leaving-pr-comments`, `modernize`, `sol-loop`, `takeover` |
| [mattpocock/skills](https://github.com/mattpocock/skills) | `a496f5513d4a4cf889bc48e189e579f4b0bdf6aa` | 2026-10-27 | `pr` (`skills/engineering/pr`) |

## Local-only patches

| Patch | Carries | Drop when |
| --- | --- | --- |
| `09-t3-thread-settle.patch` | historical: T3 thread-settle rules in `babysit-pr`, `full-send`, `full-stop`; superseded by `15-no-self-settle.patch` | upstream adopts equivalent behavior |
| `10-proof-gate-and-fallback.patch` | `prove` proof gate and refusal fallback in `sol-loop`, `council`, `full-send` | upstream adopts equivalent behavior |
| `11-default-decline-feedback-and-trim-guidance.patch` | decline non-material review feedback | upstream adopts it |
| `12-test-bar-and-zero-ci.patch` | 0-CI `pr-wait` fix, local PR-body check in `file-pr`, test-bar gates in `full-send`, `sol-loop`, `council` | upstream adopts equivalent behavior |
| `13-layered-orchestration.patch` | Layer-2 worker boundary lines in `babysit-pr`, `full-send`, `council`, `sol-loop`, and `sol-loop` wording trims to fit the body cap | upstream adopts equivalent behavior |
| `14-review-scope-hygiene.patch` | stop-on-`APPROVE`, blocker/should-only reviewer briefs, `proof-pack.mjs baseline` and `check-pr-body.mjs` review-ledger gates in `sol-loop`, `council`, `file-pr`, `full-send`, `pr`, and `sol-loop` wording trims to fit the body cap | upstream adopts equivalent behavior |
| `15-no-self-settle.patch` | no-self-settle rule in `babysit-pr`, `full-send`, `full-stop` (an agent never settles or archives its own thread; `hooks/pre-tool-guard.mjs` enforces it); replaces the settle rules from patch 09 | upstream adopts equivalent behavior |
| `16-merge-authority-and-layer2-trim.patch` | `babysit-pr` merges only on explicit request and keeps non-merging callers; `sol-loop`, `council`, `full-send` defer Layer-2 and no-self-settle rules to `rules/AGENTS.md`; no Engram workstream references | upstream adopts equivalent behavior |
| `mattpocock-skills/01-pr-review-ledger-and-proof.patch` | on `mattpocock/skills` `pr`: `## Review ledger` section, proof-packet embedding, file list (`scripts/check-pr-body.mjs` and `templates/pr-body.yml` are local additions) | upstream adopts equivalent behavior |

## Sync policy

1. Keep `patches/*.patch` in sync with every divergence from pinned `t3dotgg/tstack`. Applied in numeric order to a clean `skills/` export of the pinned commit, they must `git apply` with no failure and reproduce the nine tstack skills byte for byte. Patches against `mattpocock/skills` live in `patches/mattpocock-skills/` and apply to the pinned `pr` skill.
2. When `t3dotgg/tstack` merges an upstream PR that a patch carries, drop the corresponding file from `patches/`, bump the pinned SHA above, and verify all skill tests and CI checks pass.
3. Preserve `Co-authored-by:` commit trailers and [NOTICE.md](NOTICE.md) rows for every redistributed community contribution.
4. Keep personal model rosters, fleet hostnames, and private URLs out of `skills/`; users put those in `AGENTS.md`, `CLAUDE.md`, or `~/.config/hindsight/sources.json`.
5. Local `jstack` patches with no upstream PR stay in `patches/` until upstream adopts equivalent behavior.
