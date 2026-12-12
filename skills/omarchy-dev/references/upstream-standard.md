# Upstream standard

What Omarchy's own repositories do. Pin what you cite to a commit.

- `omacom/omarchy` (default branch `quattro`): `AGENTS.md`; the guides in
  `agents/skills/` (`shell-dev.md`, `visual-verification.md`,
  `acceptance-tests.md`, `migrations.md` and others); `docs/testing.md`.
- `omacom/omarchy` `test/ci-vm` and `.github/workflows/test.yml`: every pull
  request boots the `stable` image (`nightly.omarchy.org/stable/latest.json`)
  on `/dev/kvm`, in a container with a prebuilt QEMU. It copies the checkout in
  beside a checkout of `omacom/omarchy-pkgs`, and runs `./test/all` in the
  desktop session with `OMARCHY_PATH` at the checkout. The suite is sharded
  across 4 VMs: `noncomp-1`, `noncomp-2`, `comp` and `exclusive`. It uploads
  the logs. No secrets, so fork pull requests run it too.
- `omacom/omarchy` `.github/workflows/visual-evidence.yml`: a pull request that
  changes the shell, configs, themes or package lists needs before and after
  screenshots (a short recording for motion) under `## Screenshots` in its
  body, or the line `No visible change: <reason>`.
- `omacom/omarchy-iso` `test/vm-image/vm-boot`: boots the image straight into
  its kernel on a copy-on-write overlay, with a new SSH key and machine ID per
  boot. The image is never written.
- `omacom/omarchy-iso` `bin/omarchy-iso-test`: the installer acceptance suite
  that runs `test/acceptance.d/` from `omacom/omarchy`. It sends global
  keybindings through QMP, because in-guest `wtype` does not prove a
  compositor binding. Pick the loop by what changed:
  - Test-only change: `--reuse-base --sync-omarchy ../omarchy`.
  - Change to `bin/`, `config/` or `shell/`: `--sync-all ../omarchy`.
  - Change to manifests, the installer or defaults: build a fresh ISO with
    `bin/omarchy-iso-make`, and do not pass `--reuse-base`.
  - Add no new `oligarchy-tests`: they are experimental.
- Images: `https://nightly.omarchy.org/{stable,edge}/latest.json`. `stable`
  is the latest release and what upstream CI tests; `edge` is built each night
  from the development branch. Published files never change; only
  `latest.json` moves.

## Test order

1. The focused test for the area, in a VM: `bash test/shell.d/<area>-test.sh`,
   or `./test/cli`.
2. The full `./test/all` (or `test/ci-vm`) when you touch shared code, and
   before you open the pull request, to match CI.

## Keeping the VM image compliant

`omarchy-vm` does this without a manual step:

- `fetch` verifies every sha256, points `current` at the new version, then
  deletes every other version folder of the channel, stale or partial.
- `run`, `path` and `shell` compare the cached image with `latest.json` and
  fetch a newer one before they use it. Set `OMARCHY_VM_OFFLINE=1` to skip the
  comparison. If the site is unreachable they warn and use the cached image;
  `OMARCHY_VM_STRICT=1` makes that an error.
- `omarchy-vm check [--refresh] [--no-kvm] [stable|edge]` exits 0 only when
  `/dev/kvm` and the QEMU, ssh, jq and curl tools are present, upstream's
  `test.yml` still fetches `stable/latest.json`, and the cached image matches
  the site and its checksums with no other version folder. `--refresh` runs
  `fetch` first when the cache is missing, stale, corrupt or unpruned. If
  upstream's workflow changes channel, `check` fails: update this skill.
