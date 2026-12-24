---
name: omarchy-dev
description: Develop and verify Omarchy changes in throwaway VMs from the nightly images, with upstream's test harness and CI. Use for any change that reaches an Omarchy desktop (Omarchy, plugins, themes, apps, automation) and its CI jobs.
---

# Omarchy dev

Run, test and verify every Omarchy change in a throwaway Omarchy VM, as upstream
CI does. Copy the Omarchy team's method; do not improvise.

## The upstream standard

The target repository's `AGENTS.md` and `agents/skills/` win over this skill.
[references/upstream-standard.md](references/upstream-standard.md) covers `omacom/omarchy` CI, `vm-boot`, `omarchy-iso-test`, the `stable` and `edge` images and the PR evidence rules.

## Contribute to Omarchy

1. Fork `omacom/omarchy`. In a work folder, never `/usr/share/omarchy`, clone
   it beside `omacom/omarchy-pkgs`. Branch from `quattro`.
2. Read `AGENTS.md` and the guide for the area you change.
3. Run the focused test first in a VM (`bash test/shell.d/<area>-test.sh`,
   `./test/cli`). Run the full suite when you touch shared code or want CI's
   verdict. PR CI runs `./test/all` on `stable`, in 4 VM shards. Match it from
   the work folder:

   ```sh
   omarchy-vm check --refresh
   omarchy/test/ci-vm "$(omarchy-vm path stable)" . out
   ```

   Read `out/run.log`. Before you blame your change, run it on unchanged
   `quattro`.
4. Visual changes (shell, configs, themes, package lists): follow
   `visual-verification.md` in a VM. Start the branch's shell with
   `OMARCHY_PATH=~/src/omarchy omarchy-launch-shell` inside an
   `omarchy-vm run --copy omarchy` command, capture with `grim`, read the
   capture. The PR body needs before and after captures (a recording for
   motion) under `## Screenshots`, or `No visible change: <reason>`.
5. Acceptance tests (`test/acceptance.d/`): `omarchy-iso`'s
   `bin/omarchy-iso-test`; the flags for each kind of change are in the
   reference. Add no `oligarchy-tests`: they are experimental.
6. Commit and open the pull request as `AGENTS.md` says. Upstream CI gives the
   verdict.

`omarchy dev link` and `omarchy-update-dev` run only in a VM.

## Everything else that reaches a desktop

Plugins, themes, apps, dotfiles and desktop automation:

1. Edit the source (a checkout or reviewed artifact), never live files.
2. Run the checks that need no desktop: linters, unit tests, `omarchy plugin validate <dir>`.
3. Run the change in a fresh VM with `omarchy-vm run`, on `stable` and `edge`.
   Read every screenshot: a file that exists proves nothing.
4. Fix and repeat; each run is a new machine. Before merge, CI passes on both
   channels.
5. Install on a real machine only through the component's own install path,
   after the VM pass. A VM does not prove hardware (audio, displays, sleep,
   USB).

## The VM tool

`scripts/omarchy-vm` wraps the image's own `vm-boot` in upstream's image layout (see its header for `OMARCHY_VM_OFFLINE`/`STRICT`/cache details and host deps):

```sh
omarchy-vm fetch [stable|edge]
omarchy-vm path [stable|edge]
omarchy-vm check [--refresh] [--no-kvm] [stable|edge]
omarchy-vm run [--channel edge] [--copy <path>]... [--pkg <name>]... --out <dir> -- <cmd>
omarchy-vm shell [stable|edge]   # interactive; prints ssh line and QMP socket
```

In `<cmd>`: copied paths land in `~/src/<basename>`, `~/out` copies back to `--out`, `grim ~/out/<name>.png` captures, and `hyprctl`/`omarchy-shell` reach the session (image password `omarchy`). Wait for three `omarchy-shell` answers in a row before capturing: it drops calls while plugins load.

## Recipes

**Shell plugin install or update.** Rehearse the reviewed commit before any
real install:

```sh
omarchy-vm run --copy "$checkout" --out "$out" -- bash -c '
  set -euo pipefail
  src=$HOME/src/$1 id=$2
  omarchy plugin validate "$src"
  omarchy plugin add "file://$src" --yes
  omarchy plugin enable "$id"
  sleep 3; omarchy-shell shell ping; grim ~/out/enabled.png' _ "$(basename "$checkout")" "$plugin_id"
```

**Themes.** `omarchy theme install <url>`, then capture.

**Apps.** Build on the host, copy the build in, run it, capture it. Drive
keybindings through QMP (`omarchy-vm shell` prints the socket), not `wtype`.

## CI

`templates/omarchy-vm.yml` adapts upstream's `test.yml` for any repository.
It runs on `ubuntu-26.04` (GitHub-hosted, KVM)
with `stable` and `edge` in a matrix, sizes the VM to the runner, runs QEMU in
an Arch container, holds no secrets, pins action SHAs and uploads `out/`.

To adopt it, copy `scripts/omarchy-vm` to `test/omarchy-vm`, the template to
`.github/workflows/omarchy-vm.yml`, and write a `test/all` that runs in the VM

## Rules

- Stock only: this skill and its files hold no host, account, path or personal
  setting; all they produce can go into a public repository or upstream pull
  request. A VM gets source, builds and fixtures: no dotfiles,
  credentials, tokens or SSH keys. Commits, pull request text, fixtures and CI
  name no personal host, path or account.
- Look at every capture before you attach it: it must show only the stock VM.
- Tests run only in a VM, never on a live desktop or a nested Hyprland. The
  host sends no input, activation or drawing for a test.
- A failed run is evidence: read `--out` before you rerun. Report a flaky pass
  as flaky; do not rerun until green.
- Report the channel, image version, exit status and the captures you read.
