#!/usr/bin/env python3
"""Sub-second structural guardrails. Pure stdlib, no compile step.

Commands:
  file-size       warn above --soft and fail above --hard non-test lines; a
                  downward-only exceptions file may hold a file at a ceiling
  folder-shape    warn or fail on wide folders; warn on `foo.ext` + `foo_*.ext` families
  private-strings fail on tailnet hosts, CGNAT addresses and personal home paths
  all             run the three checks in one pass
  self-test       hermetic check of every rule above

Exit codes: 0 ok (warnings allowed unless --strict), 1 a check failed, 2 usage error.
Output names `path:line: kind`, never the matched text.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import ipaddress
import re
import sys
import tempfile
from pathlib import Path

SOFT, HARD = 800, 1500
BREADTH_WARN, BREADTH_ERROR = 40, 60
MAX_SCAN_BYTES = 1_000_000
SKIP_DIRS = frozenset({".git", ".proof", "__pycache__", "node_modules", ".venv", "venv", "dist", "build", "target", ".pytest_cache"})
TEST_DIRS = frozenset({"tests", "__tests__", "spec"})
SOURCE_EXTS = frozenset(
    {".py", ".rs", ".go", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".java", ".kt", ".swift", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rb", ".php", ".sh", ".lua", ".zig", ".ex", ".exs"}
)
HOME_PATH = re.compile(r"/(?:Users|home)/([A-Za-z0-9._-]+)(?![A-Za-z0-9._-])")
SAFE_USERS = frozenset({"user", "username", "you", "me", "example", "runner", "ubuntu", "shared", "name", "yourname"})
TAILNET = re.compile(r"[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net\b", re.IGNORECASE)
IPV4 = re.compile(r"(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d]|\.\d)")
CGNAT = ipaddress.ip_network(".".join(("100", "64", "0", "0")) + "/10")  # RFC 6598 shared space, built so this file stays clean


def is_test(rel: Path) -> bool:
    name = rel.name
    if any(part in TEST_DIRS for part in rel.parts[:-1]):
        return True
    return name.startswith("test_") or ".test." in name or ".spec." in name


def walk(root: Path):
    """Yield (absolute, relative) for every file outside skipped folders, in sorted order."""
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root)
        if any(part in SKIP_DIRS for part in rel.parts) or not path.is_file() or path.is_symlink():
            continue
        yield path, rel


def read_text(path: Path) -> str | None:
    """File text, or None for binary, oversized or unreadable files."""
    try:
        if path.stat().st_size > MAX_SCAN_BYTES:
            return None
        data = path.read_bytes()
    except OSError:
        return None
    if b"\0" in data[:8192]:
        return None
    return data.decode("utf-8", errors="replace")


def rust_non_test_lines(text: str) -> list[str]:
    """Lines outside `#[cfg(test)] mod ... { ... }` blocks."""
    out: list[str] = []
    pending = False
    depth = 0
    for line in text.splitlines():
        stripped = line.strip()
        if depth:
            depth += line.count("{") - line.count("}")
            depth = max(depth, 0)
            continue
        if pending:
            if stripped.startswith("#[") or not stripped:
                continue
            pending = False
            if re.match(r"(?:pub(?:\([^)]*\))?\s+)?mod\s", stripped):
                depth = max(line.count("{") - line.count("}"), 0)
                continue
        if stripped.startswith("#[cfg(test)]"):
            pending = True
            continue
        out.append(line)
    return out


def count_loc(path: Path, text: str) -> int:
    lines = rust_non_test_lines(text) if path.suffix == ".rs" else text.splitlines()
    return sum(1 for line in lines if line.strip())


def measure(root: Path) -> dict[str, int]:
    sizes: dict[str, int] = {}
    for path, rel in walk(root):
        if path.suffix not in SOURCE_EXTS or is_test(rel):
            continue
        text = read_text(path)
        if text is not None:
            sizes[rel.as_posix()] = count_loc(path, text)
    return sizes


def load_exceptions(path: Path | None) -> dict[str, int]:
    out: dict[str, int] = {}
    if path is None or not path.is_file():
        return out
    for n, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        name, _, limit = line.rpartition(" ")
        if not name.strip() or not limit.isdigit():
            raise ValueError(f"{path.name}:{n}: expected `path limit`")
        out[name.strip()] = int(limit)
    return out


def write_exceptions(path: Path, entries: dict[str, int]) -> None:
    header = "# path limit. Ceilings only move down: run file-size --update-exceptions after a cut.\n"
    path.write_text(header + "".join(f"{name} {limit}\n" for name, limit in sorted(entries.items())), encoding="utf-8")


def cmd_file_size(args: argparse.Namespace) -> int:
    root = args.root.resolve()
    sizes = measure(root)
    if args.update_exceptions:
        return update_exceptions(sizes, args)
    try:
        exceptions = load_exceptions(args.exceptions)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    failed = False
    for name, loc in sorted(sizes.items()):
        limit = exceptions.get(name)
        if limit is not None and loc > limit:
            print(f"error: {name}: {loc} lines is over its exception ceiling {limit}; cut it, never raise the ceiling")
            failed = True
        elif limit is None and loc > args.hard:
            print(f"error: {name}: {loc} lines is over the hard cap {args.hard}; split it")
            failed = True
        elif loc > args.soft:
            print(f"warn: {name}: {loc} lines is over the soft cap {args.soft}")
            failed = failed or args.strict
    if not failed:
        print(f"ok: file-size ({len(sizes)} files)")
    return 1 if failed else 0


def update_exceptions(sizes: dict[str, int], args: argparse.Namespace) -> int:
    path: Path = args.update_exceptions
    try:
        old = load_exceptions(path)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    new: dict[str, int] = {}
    refused = False
    for name, limit in old.items():
        loc = sizes.get(name)
        if loc is None or loc <= args.hard:
            continue  # file gone or back under the cap: prune
        if loc > limit:
            print(f"error: {name}: grew to {loc}, over its ceiling {limit}; refusing to raise it")
            refused = True
        new[name] = min(limit, loc)
    for name, loc in sorted(sizes.items()):
        if loc > args.hard and name not in old:
            print(f"error: {name}: {loc} lines is over the hard cap {args.hard} and has no exception; refusing to add one")
            refused = True
    if refused:
        return 1
    if new != old:
        write_exceptions(path, new)
        print(f"ok: updated {path.name}: {len(new)} exception(s), {len(old) - len(new)} pruned")
    else:
        print(f"ok: {path.name} unchanged")
    return 0


def prefix_families(names: list[str]) -> list[str]:
    """`foo` prefixes with `foo.ext` + 2 `foo_*.ext`, or 3 `foo_*.ext`, per extension."""
    found: list[str] = []
    by_ext: dict[str, list[str]] = {}
    for name in names:
        stem, dot, ext = name.rpartition(".")
        if dot and stem and f".{ext}" in SOURCE_EXTS and not name.startswith(("test_", "_")):
            by_ext.setdefault(ext, []).append(stem)
    for ext, stems in sorted(by_ext.items()):
        members: dict[str, list[str]] = {}
        for stem in stems:
            prefix, sep, rest = stem.partition("_")
            if sep and prefix and rest:
                members.setdefault(prefix, []).append(stem)
        for prefix, group in sorted(members.items()):
            if len(group) >= 3 or (prefix in stems and len(group) >= 2):
                found.append(f"{prefix}.{ext} family ({len(group)} x {prefix}_*.{ext})")
    return found


def cmd_folder_shape(args: argparse.Namespace) -> int:
    root = args.root.resolve()
    folders: dict[Path, list[str]] = {}
    for _path, rel in walk(root):
        folders.setdefault(rel.parent, []).append(rel.name)
    failed = False
    for folder, names in sorted(folders.items()):
        label = folder.as_posix() if folder.parts else "."
        if len(names) > args.breadth_error:
            print(f"error: {label}/: {len(names)} files is over {args.breadth_error}; group them into subfolders")
            failed = True
        elif len(names) > args.breadth_warn:
            print(f"warn: {label}/: {len(names)} files is over {args.breadth_warn}")
            failed = failed or args.strict
        for family in prefix_families(names):
            print(f"warn: {label}/: {family}; move them into {label.rstrip('/')}/<prefix>/")
            failed = failed or args.strict
    if not failed:
        print(f"ok: folder-shape ({len(folders)} folders)")
    return 1 if failed else 0


def private_kinds(line: str) -> list[str]:
    kinds = []
    if TAILNET.search(line) and not re.search(r"(?<![\w.-])example\.ts\.net\b|<[^>]+>\.ts\.net", line, re.IGNORECASE):
        kinds.append("tailnet hostname")
    for match in IPV4.finditer(line):
        try:
            if ipaddress.ip_address(match.group(1)) in CGNAT:
                kinds.append("CGNAT address")
                break
        except ValueError:
            continue
    for match in HOME_PATH.finditer(line):
        if match.group(1).lower() not in SAFE_USERS:
            kinds.append("home path")
            break
    return kinds


def cmd_private_strings(args: argparse.Namespace) -> int:
    root = args.root.resolve()
    hits = 0
    for path, rel in walk(root):
        text = read_text(path)
        if text is None:
            continue
        for n, line in enumerate(text.splitlines(), 1):
            for kind in private_kinds(line):
                print(f"error: {rel.as_posix()}:{n}: {kind}")
                hits += 1
    if not hits:
        print("ok: private-strings")
    return 1 if hits else 0


def cmd_all(args: argparse.Namespace) -> int:
    codes = [cmd_file_size(args), cmd_folder_shape(args), cmd_private_strings(args)]
    return 2 if 2 in codes else int(any(codes))


def build(root: Path, files: dict[str, str]) -> None:
    for name, body in files.items():
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body, encoding="utf-8")


def run(*argv: str) -> tuple[int, str]:
    out = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        code = main(list(argv))
    return code, out.getvalue()


TAIL = "host" + ".ts" + ".net"  # assembled so this file stays clean


def lines(n: int) -> str:
    return "x = 1\n" * n


def check_file_size(base: Path, expect) -> None:
    # file-size: soft warn, hard fail, tests skipped, Rust cfg(test) excluded
    root = base / "size"
    rust = "fn a() {}\n" * 10 + "#[cfg(test)]\nmod tests {\n" + "    fn t() {}\n" * 2000 + "}\nfn b() {}\n"
    build(root, {"soft.py": lines(801), "ok.py": lines(800), "big.py": lines(1501), "tests/t.py": lines(2000), "test_x.py": lines(2000), "a.test.ts": lines(2000), "lib.rs": rust, "node_modules/x.py": lines(2000)})
    code, out = run("file-size", "--root", str(root))
    expect("file-size hard fails", code == 1 and "big.py" in out)
    expect("file-size soft warns", "warn: soft.py" in out and "warn: ok.py" not in out)
    expect("file-size skips tests and skip dirs", not any(s in out for s in ("tests/", "test_x", "node_modules", "a.test.ts")))
    expect("rust cfg(test) excluded", "lib.rs" not in out)
    (root / "big.py").unlink()
    code, _ = run("file-size", "--root", str(root))
    expect("file-size soft passes", code == 0)
    code, _ = run("file-size", "--root", str(root), "--strict")
    expect("file-size strict fails soft", code == 1)


def check_ratchet(base: Path, expect) -> None:
    # exceptions: allowed up to the ceiling, ratchet down only
    root = base / "ratchet"
    exc = base / "exceptions.txt"
    build(root, {"big.py": lines(1600), "gone.py": lines(1)})
    exc.write_text("# comment\nbig.py 1600\ngone.py 1700\n", encoding="utf-8")
    expect("exception allows ceiling", run("file-size", "--root", str(root), "--exceptions", str(exc))[0] == 0)
    build(root, {"big.py": lines(1550)})
    expect("exception shrink passes", run("file-size", "--root", str(root), "--exceptions", str(exc))[0] == 0)
    code, _ = run("file-size", "--root", str(root), "--update-exceptions", str(exc))
    text = exc.read_text(encoding="utf-8")
    expect("ratchet lowers and prunes", code == 0 and "big.py 1550" in text and "gone.py" not in text)
    build(root, {"big.py": lines(1560)})
    before = exc.read_text(encoding="utf-8")
    expect("grown file fails check", run("file-size", "--root", str(root), "--exceptions", str(exc))[0] == 1)
    code, out = run("file-size", "--root", str(root), "--update-exceptions", str(exc))
    expect("ratchet refuses growth", code == 1 and exc.read_text(encoding="utf-8") == before and "refusing" in out)
    build(root, {"big.py": lines(1400), "new.py": lines(1501)})
    code, out = run("file-size", "--root", str(root), "--update-exceptions", str(exc))
    expect("ratchet refuses new exception", code == 1 and "new.py" in out and exc.read_text(encoding="utf-8") == before)
    (root / "new.py").unlink()
    code, _ = run("file-size", "--root", str(root), "--update-exceptions", str(exc))
    expect("ratchet prunes under hard", code == 0 and "big.py" not in exc.read_text(encoding="utf-8"))


def check_folder_shape(base: Path, expect) -> None:
    # folder-shape
    root = base / "shape"
    build(root, {f"wide/f{i}.txt": "" for i in range(61)} | {f"mid/f{i}.txt": "" for i in range(41)})
    build(root, {"fam/foo.py": "", "fam/foo_a.py": "", "fam/foo_b.py": "", "tri/bar_a.py": "", "tri/bar_b.py": "", "tri/bar_c.py": "", "two/baz_a.py": "", "two/baz_b.py": "", "skip/test_a.py": "", "skip/test_b.py": "", "skip/test_c.py": ""})
    code, out = run("folder-shape", "--root", str(root))
    expect("breadth error", code == 1 and "error: wide/" in out)
    expect("breadth warn", "warn: mid/" in out)
    expect("family with base", "fam/: foo.py family" in out)
    expect("family of three", "tri/: bar.py family" in out)
    expect("two siblings are fine", "two/" not in out and "skip/" not in out)


def check_private_strings(base: Path, expect) -> None:
    # private-strings: fixtures are assembled so this file stays clean
    root = base / "private"
    tail = TAIL
    cgnat = ".".join(["100", "100", "1", "2"])
    outside = ".".join(["100", "128", "0", "1"])
    mac = "/" + "Users" + "/" + "alice" + "/x"
    linux = "/" + "home" + "/" + "bob" + "/x"
    build(root, {"a.md": f"see {tail}\n", "b.md": f"ip {cgnat}\n", "c.md": f"path {mac}\n", "d.md": f"path {linux}\n", "clean.md": f"ip {outside} /home/<user>/x /Users/example/y example.ts.net\n"})
    (root / "bin.dat").write_bytes(b"\0" + tail.encode())
    code, out = run("private-strings", "--root", str(root))
    expect("private catches all kinds", code == 1 and all(f"{n}:1:" in out for n in ("a.md", "b.md", "c.md", "d.md")))
    expect("private ignores clean and binary", "clean.md" not in out and "bin.dat" not in out)
    expect("private never echoes", "alice" not in out and "bob" not in out and tail not in out and cgnat not in out)
    for n in ("a.md", "b.md", "c.md", "d.md"):
        (root / n).unlink()
    expect("private passes clean tree", run("private-strings", "--root", str(root))[0] == 0)


def check_all(base: Path, expect) -> None:
    # all
    root = base / "all"
    build(root, {"ok.py": lines(3)})
    expect("all passes clean tree", run("all", "--root", str(root))[0] == 0)
    build(root, {"big.py": lines(1501), "n.md": f"see {TAIL}\n"})
    code, out = run("all", "--root", str(root))
    expect("all fails on any check", code == 1 and "big.py" in out and "n.md" in out)


def self_test() -> list[str]:
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    with tempfile.TemporaryDirectory() as tmp:
        for check in (check_file_size, check_ratchet, check_folder_shape, check_private_strings, check_all):
            check(Path(tmp), expect)
    return failed


def cmd_self_test(_args: argparse.Namespace) -> int:
    failed = self_test()
    for name in failed:
        print(f"FAIL: {name}", file=sys.stderr)
    if failed:
        return 1
    print("ok: file-size, ratchet, folder-shape, private-strings and all")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="guardrails.py", description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)

    def common(p: argparse.ArgumentParser, *, size: bool, shape: bool) -> None:
        p.add_argument("--root", type=Path, default=Path("."))
        p.add_argument("--strict", action="store_true", help="treat warnings as failures")
        if size:
            p.add_argument("--soft", type=int, default=SOFT)
            p.add_argument("--hard", type=int, default=HARD)
            p.add_argument("--exceptions", type=Path, help="`path limit` per line")
            p.add_argument("--update-exceptions", type=Path, metavar="FILE", help="lower or prune ceilings; refuses growth")
        if shape:
            p.add_argument("--breadth-warn", type=int, default=BREADTH_WARN)
            p.add_argument("--breadth-error", type=int, default=BREADTH_ERROR)

    for name, func, size, shape in (
        ("file-size", cmd_file_size, True, False),
        ("folder-shape", cmd_folder_shape, False, True),
        ("private-strings", cmd_private_strings, False, False),
        ("all", cmd_all, True, True),
    ):
        p = sub.add_parser(name)
        common(p, size=size, shape=shape)
        p.set_defaults(func=func)
    sub.add_parser("self-test").set_defaults(func=cmd_self_test)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
