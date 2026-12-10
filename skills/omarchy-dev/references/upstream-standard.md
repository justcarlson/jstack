# Upstream standard

What Omarchy's own repositories do. Pin what you cite to a commit.

- `omacom/omarchy` (default branch `quattro`): `AGENTS.md`; the guides in
  `agents/skills/` (`shell-dev.md`, `visual-verification.md`,
  `acceptance-tests.md`, `migrations.md` and others); `docs/testing.md`.
- `omacom/omarchy` `test/ci-vm` and `.github/workflows/test.yml`: every pull
  request boots the current stable image on a GitHub runner's `/dev/kvm`, in an
  Arch container with Arch's QEMU. It copies the checkout in, runs `./test/all`
  in the desktop session with `OMARCHY_PATH` at the checkout, and uploads the
  logs. No secrets, so fork pull requests run it too.
- `omacom/omarchy-iso` `test/vm-image/vm-boot`: boots the image straight into
  its kernel on a copy-on-write overlay, with a new SSH key and machine ID per
  boot. The image is never written.
- `omacom/omarchy-iso` `bin/omarchy-iso-test`: the installer acceptance suite.
  `--reuse-base --sync-omarchy ../omarchy` is its fast loop. It sends global
  keybindings through QMP, because in-guest `wtype` does not prove a
  compositor binding.
- Images: `https://nightly.omarchy.org/{stable,edge}/latest.json`. `stable`
  is the latest release and what upstream CI tests; `edge` is built each night
  from the development branch. Published files never change; only
  `latest.json` moves.
