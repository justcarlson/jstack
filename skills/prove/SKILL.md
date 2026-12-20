---
name: prove
description: Prove a change works with real evidence on the real surface. Use before saying done, or when a worker reports success. L0-L4 ladder, proof packet, orchestrator gate, refusal fallback.
---

# Prove

A claim is not proof. Run it, capture it, check it against the current head.
Say the level you reached. Never claim a higher one.

## Ladder

Pick the lowest level that could show the claim false. Go higher for anything a user sees or an integration touches.

- **L0 static:** lint, types, format, build.
- **L1 automated:** unit and integration tests.
- **L2 real run:** the CLI, service or API runs for real, with its output kept.
- **L3 real surface:** the UI, desktop, audio or video is seen, heard or transcribed through a real tool. See `references/surfaces.md`.
- **L4 live:** real accounts, devices, a remote host or VM, or a prod-like environment.

A green L1 does not prove a UI change. A screenshot of the wrong page proves nothing: open the artifact.

## Packet

Use `scripts/proof-pack.py`. It is stdlib Python. Options go after the command: `--dir` (default `.proof`), `--rig`, `--head`.

```sh
proof-pack.py init --task "what you claim" --level L2
proof-pack.py run --level L1 --label tests -- pytest -q
proof-pack.py run --level L2 --label smoke -- ./tool --version
proof-pack.py run --level L2 --label red --expect-fail -- ./repro.sh
proof-pack.py attach shot.png --surface web --level L3
proof-pack.py verify --markdown
```

- `run` records exact argv with secrets redacted, exit code, timing, head sha and a hashed log. A later `run` with the same `--label` replaces an earlier one.
- `run` locks while recording, not while the command runs, so concurrent steps are safe: `proof-pack.py run --label a -- cmd-a & proof-pack.py run --label b -- cmd-b & wait`.
- `attach` records size, sha256 and surface. Auth, desktop and VNC captures on a public or unknown repo need `--redacted`, after you redact them.
- `block` records a surface you could not reach. It refuses until every lane the rig lists for that surface is logged with `--tried LANE=EVIDENCE`. Use `--human-only` only for physical blockers: a hardware touch, biometrics, presence.
- `verify` fails on a stale head, a missing or empty artifact, a hash mismatch, a non-zero exit, empty output, an unexhausted block, or a level below the one required.
- `run --expect-fail` passes only if the command exits non-zero: a red-first repro. `replay --commit SHA --overlay PATH -- CMD` runs a new check on a past commit's tree; with `init --guard`, `verify` needs it to fail there and the same `run` to pass on HEAD. `verify --check-test-bar BASE` checks the added test lines in `BASE...HEAD`; `init` or `note --test-justification "<invariant>"` records why net-new tests earn a place.
- `baseline --base <ref>` records the non-test diff against `merge-base(HEAD, <ref>)`. Run it once, before `sol-loop` or `council` starts, never inside `init`. Tests, binaries and `.proof/` are excluded. `.git/index` is never touched.
- With a baseline, `verify` prints `Review churn`: non-test code added or rewritten since. A rebase adds none; an in-place rewrite counts. It only reports, unless you pass `--max-review-churn N`: then churn over N fails until `note --review-growth-justification "<why>"` cites the finding ids (such as `S1`) it answers.
- `verify --markdown` prints the PR Evidence block. Paste it; do not retype it.
- `--check-spec-lock BASE` (and optional `--spec-report FILE`) runs `model-protocol`'s `spec-lock.py` during `verify` to guard `.tla`/`.cfg`/`.qnt` specs, `spec-lock.json` floors, and checker reports against `BASE`. For crash-between-writes, retries, sweeps, alarms, or Effect + XState concurrency, run `model-protocol` before coding.
- A push needs a new proof. The `jstack` Stop hook blocks a stop unless a passing `verify` stamped `verified_head_sha` at HEAD and no tracked file changed since. Run `proof-pack.py mutation --file F --find OLD --replace NEW -- CMD` to prove a check fails on a planted bug.
- After a narrow post-review fix with full CI covering unchanged packages, re-prove with `init --force` plus the impacted checks/surfaces, not an unrelated full-repo matrix; cap workers (`--maxWorkers` / `-n`) when heavy suites share the host with active swarm workers.

## Test bar

Proof is ephemeral; a permanent test must earn its place. Add one only if it
passes all three gates: it catches what static tools cannot, it guards a
high-consequence silent failure, and it survives a black-box refactor. Keep
red-first repros in the packet (`run --expect-fail`). Reject source-text greps,
constant echoes, mock-count-only checks and `--minimum` ratchets. See
`references/test-bar.md`.

## Gate

Worker output is a claim. The Senior or Orchestrator checks it before merge or "done":

1. Run `proof-pack.py verify` on the head under review. It must exit 0.
2. Re-run one L1 or higher command yourself.
3. Open at least one artifact and read it.
4. Reject a packet whose head is not the head you will merge.

## Refused or avoided

Use this only for a task the user authorized.

1. If a worker refuses or avoids a lawful, authorized step, do not retry the same prompt.
2. Hand it to the rig's fallback provider and model, if one is set. Write a neutral brief with the goal, the user's authorization and the packet path. Run the same gate on the result.
3. If a refusal names a real safety or policy concern, stop and tell the user.
4. With no fallback, report the blocker.

Never route around these. Record them with `block --class`, stop and ask the user:

- An unapproved `full-send` user gate.
- A CAPTCHA or anti-bot check, or a human 2FA prompt (`captcha`, `anti-bot`, `2fa`).
- An access-control denial or an approval denial (`access-denied`, `approval`).

## Rig

<!-- jstack:slot:rig -->
Stock defaults, no local rig. Use your harness's browser and screenshot tools. No fallback model: report the blocker. No media uploader: keep artifacts local and say so.
<!-- /jstack:slot:rig -->

Run `jstack-setup` to describe your tools, uploader and fallback model.

## Files

- `references/test-bar.md`: read before adding or reviewing a permanent test.
- `references/surfaces.md`: read when choosing how to verify a surface: web, auth, desktop, VNC, video, audio, SSH, VM.
- `scripts/proof-pack.py`: the packet CLI above.
