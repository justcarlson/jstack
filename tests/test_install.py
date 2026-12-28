"""Tests for scripts/install.py."""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "install.py"
SKILLS = ROOT / "skills"

spec = importlib.util.spec_from_file_location("jstack_install", SCRIPT)
install = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = install
spec.loader.exec_module(install)

ALL = sorted(p.name for p in SKILLS.iterdir() if (p / "SKILL.md").is_file())
PR_WORKFLOW = sorted({"babysit-pr", "council", "file-pr", "full-send", "leaving-pr-comments", "pr", "prove",
                      "sol-loop", "swarm", "t3-launch-worktrees"})


def run(home: Path, *args: str, env: dict[str, str] | None = None) -> int:
    return install.run(["--home", str(home), *args], environ=env or {})


@pytest.fixture(autouse=True)
def no_real_claude(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep every test away from the real `claude` CLI."""
    empty = tmp_path / "empty-path"
    empty.mkdir()
    (empty / "python3").symlink_to(sys.executable)
    monkeypatch.setenv("PATH", str(empty))
    monkeypatch.delenv("JSTACK_CLAUDE_BIN", raising=False)


@pytest.fixture
def home(tmp_path: Path) -> Path:
    h = tmp_path / "home"
    (h / ".codex").mkdir(parents=True)
    return h


def sh_env() -> dict[str, str]:
    """Environment for install.sh: the stub python3 first, then the system tools it needs."""
    return {**os.environ, "PATH": os.environ["PATH"] + os.pathsep + "/usr/bin" + os.pathsep + "/bin"}


def bundle_of(home: Path) -> Path:
    return home / ".local" / "share" / "jstack" / "rendered" / "plugin"


def entries(folder: Path) -> list[str]:
    return sorted(p.name for p in folder.iterdir()) if folder.exists() else []


def test_resolve_is_transitive():
    assert install.resolve(["full-stop"]) == sorted([*PR_WORKFLOW, "full-stop"])
    assert install.resolve(["file-pr"]) == PR_WORKFLOW
    assert install.resolve(["babysit-pr"]) == PR_WORKFLOW
    assert install.resolve(["council"]) == PR_WORKFLOW
    assert install.resolve(["modernize"]) == ["leaving-pr-comments", "modernize"]
    assert install.resolve(["hindsight-setup"]) == sorted([*PR_WORKFLOW, "hindsight", "hindsight-setup", "principles"])
    assert install.resolve(["full-stop"], with_deps=False) == ["full-stop"]
    epic = install.resolve(["epic"])
    assert {"full-send", "prove", "council", "hindsight", "t3-launch-worktrees", "pr"} <= set(epic)


def test_shift_left_resolves_all_routes():
    routes = {"principles", "hindsight", "model-protocol", "distill", "no-prose", "ci-retro", "prove"}
    assert {"shift-left", *routes} <= set(install.resolve(["shift-left"]))


def test_resolve_rejects_unknown():
    with pytest.raises(SystemExit):
        install.resolve(["nope"])


def test_symlink_install_all(home: Path):
    assert run(home, "--client", "codex") == 0
    target = home / ".codex" / "skills"
    assert entries(target) == ALL
    for name in ALL:
        link = target / name
        assert link.is_symlink()
        assert link.resolve() == (SKILLS / name).resolve()
    # Idempotent.
    assert run(home, "--client", "codex") == 0
    assert run(home, "--client", "codex", "--check") == 0


def test_copy_mode_writes_marker(home: Path):
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "council") == 0
    entry = home / ".codex" / "skills" / "council"
    assert entry.is_dir() and not entry.is_symlink()
    assert (entry / "SKILL.md").read_bytes() == (SKILLS / "council" / "SKILL.md").read_bytes()
    marker = json.loads((entry / install.MARKER).read_text())
    assert (marker["source"], marker["skill"], marker["version"]) == (str(ROOT.resolve()), "council", install.version())
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "council", "--check") == 0
    # Switching modes replaces the owned copy with a link.
    assert run(home, "--client", "codex", "--only", "council", "--check") == 1
    assert run(home, "--client", "codex", "--only", "council") == 0
    assert entry.is_symlink()


def test_only_adds_deps(home: Path, capsys):
    assert run(home, "--client", "codex", "--only", "full-send") == 0
    assert entries(home / ".codex" / "skills") == PR_WORKFLOW
    assert "adding dependencies" in capsys.readouterr().out


def test_check_reports_stale_copy(home: Path, capsys):
    run(home, "--client", "codex", "--mode", "copy", "--only", "pr")
    marker = home / ".codex" / "skills" / "pr" / install.MARKER
    data = json.loads(marker.read_text()) | {"version": "0.0.0"}
    marker.write_text(json.dumps(data))
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr", "--check") == 1
    assert "pr: stale" in capsys.readouterr().out
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr") == 0
    assert json.loads(marker.read_text())["version"] == install.version()


def test_conflict_is_skipped_not_overwritten(home: Path, tmp_path: Path):
    target = home / ".codex" / "skills"
    target.mkdir(parents=True)
    mine = target / "council"
    mine.mkdir()
    (mine / "SKILL.md").write_text("my own council\n")
    elsewhere = tmp_path / "other-tstack" / "pr"
    elsewhere.mkdir(parents=True)
    (target / "pr").symlink_to(elsewhere)
    assert run(home, "--client", "codex", "--only", "council,pr") == 1
    assert (mine / "SKILL.md").read_text() == "my own council\n"
    assert (target / "pr").resolve() == elsewhere.resolve()


def test_uninstall_keeps_user_folders_and_synced(home: Path, tmp_path: Path):
    target = home / ".codex" / "skills"
    run(home, "--client", "codex")
    run(home, "--client", "codex", "--mode", "copy", "--only", "council", "--no-deps")
    for rel, content in (("synced/keep.md", "keep\n"), ("my-skill/SKILL.md", "mine\n"), ("bad-marker/" + install.MARKER, "{not json")):
        (target / rel).parent.mkdir(parents=True, exist_ok=True)
        (target / rel).write_text(content)
    (other := tmp_path / "elsewhere" / "skill").mkdir(parents=True)
    (target / "linked-elsewhere").symlink_to(other)
    _seed_copy(target / "foreign-copy", "foreign-copy", source=tmp_path / "fork")
    assert run(home, "--client", "codex", "--uninstall") == 0
    assert entries(target) == sorted(["synced", "my-skill", "linked-elsewhere", "foreign-copy", "bad-marker"])
    assert (target / "synced" / "keep.md").read_text() == "keep\n"


def test_uninstall_never_touches_synced_even_if_it_looks_owned(home: Path):
    target = home / ".codex" / "skills"
    target.mkdir(parents=True)
    (target / "synced").symlink_to(SKILLS / "pr")
    assert not install.owns_link(target / "synced")
    assert run(home, "--client", "codex", "--uninstall") == 0
    assert (target / "synced").is_symlink()


def test_all_detects_clients(tmp_path: Path):
    h = tmp_path / "h"
    (h / ".codex").mkdir(parents=True)
    (h / ".config" / "opencode").mkdir(parents=True)
    assert run(h, "--only", "pr") == 0
    assert (h / ".codex" / "skills" / "pr").is_symlink() and (h / ".config" / "opencode" / "skills" / "pr").is_symlink()
    assert not (h / ".claude").exists() and not (h / ".gemini").exists()


@pytest.mark.parametrize("flags", [(), ("--reconcile",)])
def test_t3_profile_plugin_dirs_dedupe_linked_config(home: Path, flags):
    plugins = home / ".gemini" / "config" / "plugins"
    plugins.mkdir(parents=True)
    profiles = home / ".t3" / "userdata" / "providers" / "antigravity"
    config = profiles / "real" / "config"
    legacy = config / "plugins" / "jstack"
    legacy.parent.mkdir(parents=True)
    legacy.symlink_to(bundle_of(home))
    (profiles / "linked").mkdir()
    (profiles / "linked" / "config").symlink_to(plugins.parent)
    assert install.plugin_dirs(home) == [plugins, legacy.parent]
    assert run(home, "--client", "antigravity", *flags) == 0
    assert (plugins / "jstack").resolve() == bundle_of(home).resolve()
    assert not legacy.is_symlink()
    assert json.loads((config / "plugins.json").read_text()) == {"entries": [{"path": str(plugins)}]}
    assert run(home, "--client", "antigravity", "--check") == 0


def test_install_sh_wraps_python(tmp_path: Path):
    h = tmp_path / "h"
    (h / ".codex").mkdir(parents=True)
    assert os.access(ROOT / "install.sh", os.X_OK)
    assert os.access(SCRIPT, os.X_OK)
    proc = subprocess.run([str(ROOT / "install.sh"), "--home", str(h), "--client", "codex", "--only", "pr"], capture_output=True, text=True, check=False, env=sh_env())
    assert proc.returncode == 0, proc.stderr
    assert (h / ".codex" / "skills" / "pr").is_symlink()


def test_owns_link_guards_root_symlink_copied_rename_relative_source_and_symlink_marker(home: Path, tmp_path: Path):
    target = home / ".codex" / "skills"
    target.mkdir(parents=True)
    # Symlink to skills/ root itself must not be owned.
    root_link = target / "my-jstack-root"
    root_link.symlink_to(SKILLS.resolve())
    assert not install.owns_link(root_link)
    # Copied installed folder renamed by user must not be owned.
    run(home, "--client", "codex", "--mode", "copy", "--only", "council")
    renamed = target / "my-council"
    (target / "council").rename(renamed)
    assert not install.owns_link(renamed)
    (target / "rel-skill").mkdir()
    (target / "rel-skill" / install.MARKER).write_text(json.dumps({"source": ".", "skill": "rel-skill"}))
    assert not install.owns_link(target / "rel-skill")
    (sym_dir := target / "sym-skill").mkdir()
    (real_marker := tmp_path / "real.json").write_text(json.dumps({"source": str(ROOT.resolve()), "skill": "sym-skill"}))
    (sym_dir / install.MARKER).symlink_to(real_marker)
    assert not install.owns_link(sym_dir)
    # Uninstall leaves all four untouched.
    assert run(home, "--client", "codex", "--uninstall") == 0
    assert entries(target) == sorted(["my-jstack-root", "my-council", "rel-skill", "sym-skill"])


def _seed_copy(entry: Path, name: str, text: str = "old\n", *, source: Path = ROOT, digest: str | None = None) -> None:
    entry.mkdir(parents=True, exist_ok=True)
    (entry / "SKILL.md").write_text(text)
    mark = {"source": str(source.resolve()), "skill": name, "version": "0.0.0", "digest": install.tree_digest(entry) if digest is None else digest}
    (entry / install.MARKER).write_text(json.dumps(mark))


def test_retired_skill_cleanup(home: Path, tmp_path: Path, capsys):
    target = home / ".codex" / "skills"
    retired = target / "oc-sandbox"
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr", "--no-deps") == 0
    _seed_copy(retired, "oc-sandbox")
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr", "--no-deps", "--check") == 1
    assert "oc-sandbox: retired" in capsys.readouterr().out and retired.is_dir()
    assert run(home, "--client", "codex", "--reconcile") == 0 and not retired.exists()
    _seed_copy(retired, "oc-sandbox")
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr", "--no-deps") == 0 and not retired.exists()
    retired.symlink_to((SKILLS / "oc-sandbox").resolve())
    assert run(home, "--client", "codex", "--reconcile") == 0 and not retired.is_symlink()
    _seed_copy(retired, "oc-sandbox", "edited\n", digest="0" * 64)
    assert run(home, "--client", "codex", "--reconcile") == 1 and (retired / "SKILL.md").read_text() == "edited\n"
    assert "modified locally" in capsys.readouterr().err
    install.remove(retired)
    (foreign := tmp_path / "other" / "oc-sandbox").mkdir(parents=True)
    retired.symlink_to(foreign)
    assert run(home, "--client", "codex", "--reconcile") == 0 and retired.resolve() == foreign.resolve()
    retired.unlink()
    retired.mkdir()
    (retired / "SKILL.md").write_text("mine\n")
    assert run(home, "--client", "codex", "--reconcile") == 0 and (retired / "SKILL.md").read_text() == "mine\n"
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr", "--no-deps", "--check") == 0


def test_copy_mode_tracks_digest_and_skips_pycache(home: Path, capsys):
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr") == 0
    entry = home / ".codex" / "skills" / "pr"
    marker = entry / install.MARKER
    data = json.loads(marker.read_text())
    assert len(data["digest"]) == 64
    assert not list(entry.rglob("__pycache__"))
    # Locally edited copy reports modified and is never silently overwritten or uninstalled.
    (entry / "SKILL.md").write_text("my local edit\n")
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr", "--check") == 1
    assert "pr: modified" in capsys.readouterr().out
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr") == 1
    assert run(home, "--client", "codex", "--only", "pr", "--uninstall") == 1
    assert (entry / "SKILL.md").read_text() == "my local edit\n"
    # An unmodified older upstream copy (on-disk digest matches recorded digest, differs from source) is stale and refreshes.
    (entry / "SKILL.md").write_text("older upstream version\n")
    data["digest"] = install.tree_digest(entry)
    marker.write_text(json.dumps(data))
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr", "--check") == 1
    assert "pr: stale" in capsys.readouterr().out
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr") == 0
    assert run(home, "--client", "codex", "--mode", "copy", "--only", "pr", "--check") == 0
    assert (entry / "SKILL.md").read_bytes() == (SKILLS / "pr" / "SKILL.md").read_bytes()


# Plugin bundle, Claude Code and Antigravity ------------------------------------


@pytest.fixture
def plugin_home(tmp_path: Path) -> Path:
    h = tmp_path / "ph"
    (h / ".claude").mkdir(parents=True)
    (h / ".gemini").mkdir(parents=True)
    return h


def fake_claude(tmp_path: Path, fail: bool = False) -> str:
    """Stub `claude` that records plugin state in $HOME/.claude/plugins/installed_plugins.json."""
    script = tmp_path / "claude"
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "a = sys.argv[1:]\n"
        f"if {fail!r}: sys.exit(3)\n"
        "f = os.path.join(os.environ['HOME'], '.claude', 'plugins', 'installed_plugins.json')\n"
        "os.makedirs(os.path.dirname(f), exist_ok=True)\n"
        "d = json.load(open(f)) if os.path.exists(f) else {'plugins': {}}\n"
        "b = os.path.join(os.path.dirname(f), 'bundle')\n"
        "if a[:3] == ['plugin', 'marketplace', 'add']: open(b, 'w').write(a[3])\n"
        "if a[:2] == ['plugin', 'install']:\n"
        "    c = os.path.join(os.path.dirname(f), 'cache', '1.0.0'); os.makedirs(c, exist_ok=True)\n"
        "    open(os.path.join(c, '.jstack-install.json'), 'w').write(open(os.path.join(open(b).read(), '.jstack-install.json')).read())\n"
        "    d['plugins'][a[2]] = [{'scope': 'user', 'installPath': c}]\n"
        "if a[:2] == ['plugin', 'uninstall']: d['plugins'].pop(a[2], None)\n"
        "json.dump(d, open(f, 'w'))\n"
        "open(os.path.join(os.path.dirname(f), 'calls.log'), 'a').write(' '.join(a) + '\\n')\n"
    )
    script.chmod(0o755)
    return str(script)


def test_bundle_has_skills_manifests_hooks_and_rules(plugin_home: Path, tmp_path: Path):
    assert run(plugin_home, "--claude-bin", fake_claude(tmp_path)) == 0
    bundle = bundle_of(plugin_home)
    assert sorted(p.name for p in (bundle / "skills").iterdir()) == ALL
    for rel in ("plugin.json", "hooks.json", ".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", "hooks/hooks.json", "hooks/pre-tool-guard.py", "hooks/stop-proof-guard.py", "rules/AGENTS.md"):
        assert (bundle / rel).is_file(), rel
    assert not (bundle / "skills" / "epic").is_symlink()
    assert json.loads((bundle / install.MARKER).read_text())["bundle"] is True


def test_claude_registers_through_cli_and_updates_on_change(plugin_home: Path, tmp_path: Path):
    claude = fake_claude(tmp_path)
    assert run(plugin_home, "--client", "claude", "--claude-bin", claude) == 0
    log = plugin_home / ".claude" / "plugins" / "calls.log"
    calls = log.read_text().splitlines()
    assert calls[0].startswith("plugin marketplace add ")
    assert calls[1] == "plugin install jstack@jstack"
    assert run(plugin_home, "--client", "claude", "--check", "--claude-bin", claude) == 0
    assert not (plugin_home / ".claude" / "skills").exists()


def test_claude_same_version_digest_drift_reinstalls(plugin_home: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    claude = fake_claude(tmp_path)
    assert run(plugin_home, "--client", "claude", "--claude-bin", claude) == 0
    (plugin_home / ".claude" / "plugins" / "cache" / "1.0.0" / install.MARKER).write_text('{"inputs": "old"}')
    assert run(plugin_home, "--client", "claude", "--check", "--claude-bin", claude) == 1
    assert "plugin jstack@jstack: stale" in capsys.readouterr().out
    assert run(plugin_home, "--client", "claude", "--claude-bin", claude) == 0
    assert run(plugin_home, "--client", "claude", "--check", "--claude-bin", claude) == 0


def test_claude_missing_cli_reports_manual_commands(plugin_home: Path, capsys: pytest.CaptureFixture[str]):
    assert run(plugin_home, "--client", "claude") == 1
    assert "claude plugin install jstack@jstack" in capsys.readouterr().err


def test_install_prunes_legacy_skill_links_but_keeps_foreign_ones(plugin_home: Path, capsys: pytest.CaptureFixture[str]):
    legacy = plugin_home / ".gemini" / "config" / "skills"
    legacy.mkdir(parents=True)
    (legacy / "pr").symlink_to(SKILLS / "pr")
    (legacy / "council").mkdir()
    (legacy / "council" / "SKILL.md").write_text("mine\n")
    assert run(plugin_home, "--client", "antigravity") == 1
    assert not (legacy / "pr").exists() and not (legacy / "pr").is_symlink()
    assert (legacy / "council" / "SKILL.md").read_text() == "mine\n"
    assert "shadows the plugin skill" in capsys.readouterr().err


def test_check_names_duplicate_and_conflict_paths(plugin_home: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    claude = fake_claude(tmp_path)
    assert run(plugin_home, "--claude-bin", claude) == 0
    dup = plugin_home / ".gemini" / "config" / "skills" / "pr"
    dup.parent.mkdir(parents=True)
    dup.symlink_to(SKILLS / "pr")
    other = plugin_home / ".claude" / "skills" / "council"
    other.mkdir(parents=True)
    capsys.readouterr()
    assert run(plugin_home, "--check", "--claude-bin", claude) == 1
    out = capsys.readouterr().out
    assert f"{dup}: duplicate" in out
    assert f"{other}: conflict" in out


def test_check_flags_conflicting_plugin_entry_and_stale_bundle(plugin_home: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    claude = fake_claude(tmp_path)
    foreign = plugin_home / ".gemini" / "config" / "plugins" / "jstack"
    foreign.mkdir(parents=True)
    assert run(plugin_home, "--client", "antigravity") == 1
    assert foreign.is_dir() and not foreign.is_symlink()
    capsys.readouterr()
    assert run(plugin_home, "--client", "antigravity", "--check") == 1
    assert f"{foreign}: conflict" in capsys.readouterr().out
    foreign.rmdir()
    assert run(plugin_home, "--client", "antigravity", "--claude-bin", claude) == 0
    (bundle_of(plugin_home) / "rules" / "AGENTS.md").write_text("tampered\n")
    assert run(plugin_home, "--client", "antigravity", "--check") == 1
    assert "plugin: stale" in capsys.readouterr().out
    assert run(plugin_home, "--client", "antigravity") == 0
    assert run(plugin_home, "--client", "antigravity", "--check") == 0


def test_bundle_renders_rig_slots(plugin_home: Path, tmp_path: Path):
    rig = tmp_path / "rig.json"
    roles = {"swarm_orchestrator": {"provider": "p", "model": "a"}, "worker_cheap": {"provider": "p", "model": "b", "max_concurrent": 8}, "design": {"provider": "p", "model": "d"}}
    rig.write_text(json.dumps({"schema": install.RIG_SCHEMA, "media_uploader": "lab-uploader", "roles": roles}))
    stock = install.tree_digest(SKILLS)
    assert run(plugin_home, "--client", "antigravity", "--rig", str(rig)) == 0
    assert install.tree_digest(SKILLS) == stock
    for name, slot in (("prove", "rig"), ("hill-climb", "swarm-roles"), ("swarm", "swarm-roles"), ("epic", "roles")):
        rendered = (bundle_of(plugin_home) / "skills" / name / "SKILL.md").read_text()
        expected = ("Media uploader: `lab-uploader`",) if slot == "rig" else ("Role swarm_orchestrator: `p/a`", "Role swarm_worker: `p/b` (max 8)", "Role design: `p/d`")
        assert f"jstack:slot:{slot}" in rendered and all(line in rendered for line in expected), name


def test_uninstall_removes_plugin_links_claude_and_bundle(plugin_home: Path, tmp_path: Path):
    claude = fake_claude(tmp_path)
    assert run(plugin_home, "--claude-bin", claude) == 0
    link = plugin_home / ".gemini" / "config" / "plugins" / "jstack"
    assert link.is_symlink() and link.resolve() == bundle_of(plugin_home).resolve() and (link / "skills" / "epic" / "SKILL.md").is_file()
    assert run(plugin_home, "--client", "claude", "--uninstall", "--claude-bin", claude) == 0 and (link / "plugin.json").is_file()
    assert run(plugin_home, "--uninstall", "--claude-bin", claude) == 0
    assert not link.is_symlink() and not bundle_of(plugin_home).exists() and not install.claude_registered(plugin_home)


