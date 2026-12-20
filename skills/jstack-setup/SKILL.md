---
name: jstack-setup
description: Describe your local rig once (tools, uploader, fallback model). Use for "jstack setup", "/jstack-setup", or after adding a browser, desktop, VM or model tool. Renders it into deployed skills.
---

# jstack setup

Save your local tools in `~/.config/jstack/rig.json`. The installer renders them into the deployed skills that have a rig slot, such as `prove`. The public repo stays stock.
Ask short questions. Write nothing until the user confirms.

## Steps

1. **Inventory.** Run `scripts/jstack-rig.py discover --human` from this skill. It is read-only: it looks up program names, config folders and loopback ports, and runs `gh auth status` for its exit code. Also note whether T3 Code or other MCP tools are visible in this session.
2. **Show the table.** Give lane, tools found and gaps. Lanes: `web`, `auth`, `native_gui`, `vnc`, `video`, `audio`, `vm`, `ssh`, `secrets`. A gap is not a failure; it means that surface falls back to stock behavior.
3. **Ask once, together:**
   - Which found tools to keep or drop per lane? Any tool to add?
   - A media uploader command, if you have one?
   - A fallback `provider/model` (or `@alias`) for tasks a worker refuses or avoids? Optional.
   - Any local endpoint to record (OpenCode, Ollama, llama-server)?
   - Model aliases and roles, optional: define reusable `aliases` once (`NAME=PROVIDER/MODEL[#VARIANT]`, e.g. `flash`, `strong`, `lead`) and bind `roles` to `@alias` or `provider/model` (`lead`, `worker_cheap`, `worker_strong`, `review`, `council` [scalar or 2–4 member list], `design`, `fallback`, `swarm_orchestrator`, `swarm_worker`). Ask only for aliases or roles the user names.
   - Reference clones, optional: read-only local checkouts of upstream repos the agent should grep instead of trusting memory. Each is `name=path`.
4. **Write the rig.** Run `scripts/jstack-rig.py write --from-discover` with the answers: `--lane NAME=tool,tool`, `--uploader CMD`, `--fallback PROVIDER/MODEL|@ALIAS`, `--endpoint NAME=URL`, `--alias NAME=PROVIDER/MODEL[#VARIANT]`, `--role ROLE=@ALIAS[#VARIANT]` (or `ROLE=PROVIDER/MODEL[#VARIANT]`; comma-separated list allowed for `council`), `--reference NAME=PATH` (empty value clears any of `--alias`, `--role`, `--reference`; extra keys `providers`, `variant`, `max_concurrent` go in `--input` JSON). Add `--dry-run` first to show the result. The file is written atomically with mode 0600. It holds names only. The script rejects dangling alias refs, mixed alias/inline keys, and any value that looks like a token, password or credential URL, and it never echoes the value. Move such a value into your secret manager.
5. **Render.** From the jstack checkout, run `./install.sh --reconcile`. It re-renders deployed skills from the rig and repairs only entries jstack installed. If nothing is installed yet, run `./install.sh` first. Offer `./install.sh --install-hook` so `git pull` re-renders on its own; add it only if the user says yes.
6. **Verify.** Run `scripts/jstack-rig.py check` and `./install.sh --check`; `scripts/jstack-rig.py self-test` checks the tool itself. Both must exit 0. A `drift` line means the rig or a skill changed since the last render: run `--reconcile` again.
7. **Chain.** Offer `hindsight-setup` next, if the user has not set up their log sources.
8. **Close.** Tell the user which lanes are live, which are stock, and to re-run `jstack-setup` after adding a tool.

## Rules

- Setup reads program names, folder names and loopback ports only. It does not open transcripts, key files or credential stores.
- Never put a secret in the rig. Keep tokens in your secret manager.
- Do not overwrite a rig that is invalid JSON. Show the error and ask.
- The overlay per skill is capped at 1,024 bytes. Lanes, uploader and fallback render into `prove`; core roles and references render into `epic`; swarm roles (`swarm_orchestrator`, `swarm_worker`, plus optional `worker_strong`, `review`, `fallback`) render into `swarm` and `hill-climb`; review roles (`review`, `council`, `lead`, `worker_strong`) render into `sol-loop` and `council`. `check` warns when a reference path is not a directory. If a render is refused for size, shorten the lane or role lists.
- Do not edit `AGENTS.md` or `CLAUDE.md` unless the user says yes.
- Do not copy rig values into a repository, a PR or a public message. `rig.example.json` shows the shape with placeholders.
