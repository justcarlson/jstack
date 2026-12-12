"""omarchy-vm against a local fake of nightly.omarchy.org and upstream's test.yml."""

from __future__ import annotations

import functools
import hashlib
import http.server
import json
import os
import subprocess
import threading
from pathlib import Path

import pytest

VM = Path(__file__).resolve().parent.parent / "skills" / "omarchy-dev" / "scripts" / "omarchy-vm"
FILES = {"vmlinuz": b"k", "initrd": b"i", "cmdline": b"c", "vm-boot": b"#!/bin/sh\n"}
sha = lambda data: hashlib.sha256(data).hexdigest()  # noqa: E731


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args) -> None:
        pass


@pytest.fixture
def env(tmp_path: Path):
    """Yields (publish, vm, stable cache, site root); `vm(*args, **env)` runs the script."""
    root, bin_dir = tmp_path / "site", tmp_path / "bin"
    root.mkdir()
    bin_dir.mkdir()
    for tool in ("qemu-system-x86_64", "qemu-img"):
        (bin_dir / tool).write_text("#!/bin/sh\n")
        (bin_dir / tool).chmod(0o755)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(root)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}"
    (root / "test.yml").write_text('run: curl "$SITE/stable/latest.json"\n')

    def publish(version: str, disk_sha: str | None = None) -> None:
        folder = root / "stable" / version
        (folder / "unpacked").mkdir(parents=True, exist_ok=True)
        (folder / "base.qcow2").write_bytes(f"disk {version}".encode())
        for name, data in FILES.items():
            (folder / "unpacked" / name).write_bytes(data)
        (folder / "unpacked" / "SHA256SUMS").write_text("".join(f"{sha(d)}  {n}\n" for n, d in FILES.items()))
        vm = {"url": f"{url}/stable/{version}/base.qcow2", "unpacked": f"{url}/stable/{version}/unpacked/",
              "sha256": disk_sha or sha(f"disk {version}".encode()), "unpacked_files": [*FILES, "SHA256SUMS"]}
        (root / "stable" / "latest.json").write_text(json.dumps({"version": version, "omarchy_version": version, "vm": vm}))

    base = {k: v for k, v in os.environ.items() if not k.startswith("OMARCHY_")}
    base.update(PATH=f"{bin_dir}{os.pathsep}{os.environ['PATH']}", OMARCHY_VM_CACHE=str(tmp_path / "cache"),
                OMARCHY_VM_SITE=url, OMARCHY_UPSTREAM_TEST_YML=f"{url}/test.yml")

    def vm(*args: str, **extra: str) -> subprocess.CompletedProcess:
        return subprocess.run([str(VM), *args], env={**base, **extra}, capture_output=True, text=True, check=False)

    yield publish, vm, tmp_path / "cache" / "stable", root
    server.shutdown()


def test_fetch_verifies_links_current_and_prunes(env):
    publish, vm, stable, _ = env
    publish("1.0", disk_sha="0" * 64)
    assert vm("fetch").returncode == 1 and not (stable / "current").exists()
    publish("1.0")
    assert vm("fetch").returncode == 0
    (stable / "partial").mkdir()
    publish("1.1")
    assert vm("fetch").returncode == 0
    assert sorted(p.name for p in stable.iterdir()) == ["1.1", "current"]
    assert os.readlink(stable / "current") == "1.1"


def test_path_fetches_newer_image_and_survives_outage(env):
    publish, vm, stable, _ = env
    publish("1.0")
    assert vm("path").stdout.strip() == str(stable / "1.0")
    publish("1.1")
    assert vm("path").stdout.strip() == str(stable / "1.1") and not (stable / "1.0").exists()
    down = {"OMARCHY_VM_SITE": "http://127.0.0.1:1"}
    warned = vm("path", **down)
    assert warned.returncode == 0 and "warning" in warned.stderr and warned.stdout.strip() == str(stable / "1.1")
    assert vm("path", OMARCHY_VM_STRICT="1", **down).returncode != 0
    assert vm("path", OMARCHY_VM_OFFLINE="1", **down).stderr == ""


def test_check_passes_fails_and_refreshes(env):
    publish, vm, stable, _ = env
    publish("1.0")
    assert vm("check", "--no-kvm").returncode == 1  # nothing cached yet
    assert vm("check", "--no-kvm", "--refresh").returncode == 0 and vm("check", "--no-kvm").returncode == 0
    (stable / "old").mkdir()
    assert "unpruned" in vm("check", "--no-kvm").stderr
    assert vm("check", "--no-kvm", "--refresh").returncode == 0 and not (stable / "old").exists()
    publish("1.1")
    stale = vm("check", "--no-kvm")
    assert stale.returncode == 1 and "1.1" in stale.stderr
    assert vm("check", "--no-kvm", "--refresh").returncode == 0 and os.readlink(stable / "current") == "1.1"


def test_check_fails_when_upstream_ci_changes_channel(env):
    publish, vm, _, root = env
    publish("1.0")
    (root / "test.yml").write_text('run: curl "$SITE/edge/latest.json"\n')
    switched = vm("check", "--no-kvm", "--refresh")
    assert switched.returncode == 1 and "/edge/latest.json" in switched.stderr
    (root / "test.yml").write_text("name: nothing here\n")
    assert vm("check", "--no-kvm").returncode == 1
