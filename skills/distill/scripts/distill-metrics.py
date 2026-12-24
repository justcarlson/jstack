#!/usr/bin/env python3
"""Measure source LOC, branches, file count, and AI-slop signals for `distill`.

Stdlib only. Compares the whole target scope before and after a simplification
pass so splitting branches into many tiny helper files cannot disguise zero real
branch reduction.

Commands:
  baseline   snapshot current metrics and hotspots to .distill/baseline.json
  report     print current metrics and top branch/LOC hotspots
  compare    compare current tree against baseline; flags shell-game splits
  self-test  run black-box checks in a temporary repository

Exit codes: 0 ok, 1 check failed (--fail-on-shell-game), 2 usage or config error.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import re
import subprocess
import sys
import tempfile
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

SCHEMA = "jstack.distill/1"
DEFAULT_BASELINE = Path(".distill/baseline.json")
TINY_FILE_LOC = 25

TEST_PATH = re.compile(
    r"(^|/)(tests?|__tests__|spec)/|(^|/)test_[^/]*$|[._-](test|spec)\.[A-Za-z0-9]+$"
)
SKIP_DIRS = frozenset(
    {
        ".git",
        "node_modules",
        "vendor",
        ".proof",
        ".distill",
        ".climb",
        "dist",
        "build",
        "__pycache__",
        ".venv",
        "target",
        "coverage",
        ".next",
        "patches",
    }
)

TS_JS_EXTS = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"})
C_LIKE_EXTS = frozenset({".java", ".kt", ".swift", ".c", ".cc", ".cpp", ".h", ".cs"})
EXT_FAMILY = {
    **dict.fromkeys(TS_JS_EXTS, "ts"),
    **dict.fromkeys(C_LIKE_EXTS, "clike"),
    ".py": "py",
    ".go": "go",
    ".rs": "rs",
    ".sh": "sh",
    ".bash": "sh",
}
SOURCE_SUFFIXES = frozenset(EXT_FAMILY) | {".rb", ".lua"}

# Suppression comments, checked on raw text because they live in comments.
SUPPRESSION_RE = re.compile(
    r"@ts-(?:ignore|expect-error|nocheck)\b|"
    r"(?:eslint|oxlint)-disable(?:-next-line|-line)?\b|"
    r"biome-ignore\b|"
    r"#\s*(?:type:\s*ignore|noqa)\b|"
    r"#!?\s*\[\s*allow\(\s*clippy::"
)
@dataclass(frozen=True)
class Syntax:
    """How one language family spells comments, strings, branches, and type escapes."""

    branch: re.Pattern[str]
    slop: re.Pattern[str]
    line_comment: str = "//"
    block_comment: tuple[str, str] | None = ("/*", "*/")
    quotes: tuple[str, ...] = ('"', "'", "`")
    multiline_quotes: str = "`"
    regex_literals: bool = False


def hash_syntax(branch: re.Pattern[str], slop: re.Pattern[str], quotes: tuple[str, ...] = ('"', "'")) -> Syntax:
    return Syntax(branch, slop, line_comment="#", block_comment=None, quotes=quotes, multiline_quotes="")


C_BRANCH = re.compile(r"\b(?:if|for|while|case|catch)\b|&&|\|\|")
C_SLOP = re.compile(r"\bcatch\s*\([^)]*\)\s*\{\s*\}")
FAMILIES: dict[str, Syntax] = {
    "ts": Syntax(
        re.compile(r"\b(?:if|for|while|case|catch)\b|&&|\|\||\?\?|(?<=\s)\?(?=\s)"),
        re.compile(r"\bas\s+unknown\s+as\b|\bas\s+any\b|:\s*any\b|\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}"),
        regex_literals=True,
    ),
    "py": hash_syntax(
        re.compile(r"\b(?:if|elif|for|while|except|case|and|or)\b"),
        re.compile(r"(?m)^\s*except\s*:|:\s*Any\b"),
        quotes=('"""', "'''", '"', "'"),
    ),
    "go": Syntax(re.compile(r"\b(?:if|for|case)\b|&&|\|\|"), re.compile(r"\binterface\{\s*\}")),
    "rs": Syntax(re.compile(r"\b(?:if|for|while|loop)\b|&&|\|\||=>"), re.compile(r"\.unwrap\(\)")),
    "sh": hash_syntax(re.compile(r"\b(?:if|elif|for|while)\b|&&|\|\|"), re.compile(r"(?!x)x")),
    "clike": Syntax(C_BRANCH, C_SLOP),
}
# Ruby counts like the C family but comments and quotes like a hash language.
RUBY = hash_syntax(C_BRANCH, C_SLOP)


def language_family(path: Path) -> str:
    if family := EXT_FAMILY.get(path.suffix.lower()):
        return family
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return "clike"
    shebang = lines[0] if lines else ""
    if "python" in shebang:
        return "py"
    return "sh" if "sh" in shebang else "clike"


REGEX_PREV_CHARS = frozenset("(,=:![&|?{};~+-*%^<>")
REGEX_PREV_WORDS = frozenset(
    {"return", "case", "throw", "in", "of", "typeof", "void", "delete", "yield", "await", "new", "else", "do"}
)


def _can_start_regex(out: list[str]) -> bool:
    """True when a '/' at the current position can start a JS/TS regex literal."""
    j = len(out) - 1
    while j >= 0 and out[j] in " \t\r\n":
        j -= 1
    if j < 0:
        return True
    ch = out[j]
    if ch in REGEX_PREV_CHARS:
        return True
    if ch.isalnum() or ch in "_$":
        end = j + 1
        while j >= 0 and (out[j].isalnum() or out[j] in "_$"):
            j -= 1
        return "".join(out[j + 1 : end]) in REGEX_PREV_WORDS
    return False


def _skip_regex(text: str, i: int, out: list[str]) -> int:
    """Blank a JS/TS regex body that starts at i, after the opening slash; return the index after it."""
    in_class = False
    while i < len(text):
        c = text[i]
        if c == "\n":
            out.append("\n")
            return i + 1
        if c == "\\" and text[i + 1 : i + 2] not in ("", "\n"):
            out.append("  ")
            i += 2
            continue
        if c == "/" and not in_class:
            out.append("/")
            return i + 1
        in_class = (in_class or c == "[") and c != "]"
        out.append(" ")
        i += 1
    return i


def _skip_string(text: str, i: int, quote: str, multiline: bool, out: list[str]) -> int:
    """Blank a string body that starts at i, after the opening quote; return the index after it."""
    while i < len(text):
        c = text[i]
        if c == "\\" and i + 1 < len(text):
            if text[i + 1] == "\n":
                out.append("\n")
            i += 2
            continue
        if text.startswith(quote, i):
            out.append(quote if len(quote) == 1 else " " * len(quote))
            return i + len(quote)
        if c == "\n" and not multiline:
            out.append("\n")
            return i + 1
        out.append("\n" if c == "\n" else " ")
        i += 1
    return i


def strip_code(text: str, syntax: Syntax) -> str:
    """Blank comments, string bodies, and JS/TS regex bodies, keeping every newline."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        if text.startswith(syntax.line_comment, i):
            end = text.find("\n", i)
            i = n if end < 0 else end
            continue
        if syntax.block_comment and text.startswith(syntax.block_comment[0], i):
            end = text.find(syntax.block_comment[1], i + 2)
            stop = n if end < 0 else end + 2
            out.extend("\n" * text.count("\n", i + 2, stop))
            i = stop
            continue
        if syntax.regex_literals and text[i] == "/" and text[i + 1 : i + 2] not in ("", "\n") and _can_start_regex(out):
            out.append("/")
            i = _skip_regex(text, i + 1, out)
            continue
        quote = next((q for q in syntax.quotes if text.startswith(q, i)), "")
        if quote:
            out.append(quote if len(quote) == 1 else " " * len(quote))
            i = _skip_string(text, i + len(quote), quote, len(quote) == 3 or quote in syntax.multiline_quotes, out)
            continue
        out.append(text[i])
        i += 1
    return "".join(out)


@dataclass(frozen=True)
class FileMetrics:
    path: str
    lang: str
    loc: int
    branches: int
    slop_signals: int


def analyze_file(repo: Path, rel: str) -> FileMetrics:
    full = repo / rel
    raw = full.read_text(encoding="utf-8", errors="replace")
    lang = language_family(full)
    syntax = RUBY if full.suffix.lower() == ".rb" else FAMILIES[lang]
    cleaned = strip_code(raw, syntax)
    loc = sum(1 for line in cleaned.splitlines() if line.strip())
    branches = len(syntax.branch.findall(cleaned))
    slop = len(SUPPRESSION_RE.findall(raw)) + len(syntax.slop.findall(cleaned))
    return FileMetrics(path=rel, lang=lang, loc=loc, branches=branches, slop_signals=slop)


def is_code_file(repo: Path, rel: str) -> bool:
    full = repo / rel
    if not full.is_file():
        return False
    ext = full.suffix.lower()
    if ext:
        return ext in SOURCE_SUFFIXES
    try:
        with full.open("rb") as fh:
            return fh.read(2) == b"#!"
    except OSError:
        return False


def list_repo_files(repo: Path) -> list[str]:
    proc = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        cwd=repo,
        capture_output=True,
        check=False,
    )
    if proc.returncode == 0:
        names = [n for n in proc.stdout.decode("utf-8", "replace").split("\0") if n]
    else:
        names = [str(p.relative_to(repo)) for p in repo.rglob("*") if p.is_file()]
    return sorted(
        n
        for n in set(names)
        if not SKIP_DIRS.intersection(Path(n).parts) and (repo / n).is_file()
    )


def in_paths(rel: str, prefixes: list[str]) -> bool:
    if not prefixes:
        return True
    norm_rel = rel.replace("\\", "/")
    for raw in prefixes:
        p = raw.replace("\\", "/").strip("/")
        if not p or p == ".":
            return True
        if norm_rel == p or norm_rel.startswith(p + "/"):
            return True
    return False


def git_head(repo: Path) -> str | None:
    proc = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.stdout.strip() if proc.returncode == 0 and proc.stdout.strip() else None


COUNTS = ("source_loc", "branches", "files", "tiny_files", "slop_signals")
LABELS = ("Source LOC", "Branches", "Source files", f"Tiny files (<= {TINY_FILE_LOC} LOC)", "Type-escape / slop signals")


@dataclass(frozen=True)
class Snapshot:
    """Whole-scope metrics; the JSON form is `.distill/baseline.json`."""

    head: str | None
    paths: list[str]
    include_tests: bool
    files: int
    tiny_files: int
    source_loc: int
    branches: int
    slop_signals: int
    hotspots: list[FileMetrics] = field(default_factory=list)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Snapshot:
        counts = {key: int(data[key]) for key in COUNTS}
        return cls(data.get("head"), list(data.get("paths", [])), bool(data.get("include_tests", False)), **counts)

    def to_dict(self) -> dict[str, object]:
        return {"schema": SCHEMA, **asdict(self)}

    def count(self, key: str) -> int:
        return int(getattr(self, key))


def measure(repo: Path, paths: list[str], include_tests: bool = False, top: int = 10) -> Snapshot:
    metrics = [
        analyze_file(repo, rel)
        for rel in list_repo_files(repo)
        if in_paths(rel, paths) and (include_tests or not TEST_PATH.search(rel)) and is_code_file(repo, rel)
    ]
    return Snapshot(
        head=git_head(repo),
        paths=list(paths),
        include_tests=include_tests,
        files=len(metrics),
        tiny_files=sum(1 for m in metrics if 0 < m.loc <= TINY_FILE_LOC),
        source_loc=sum(m.loc for m in metrics),
        branches=sum(m.branches for m in metrics),
        slop_signals=sum(m.slop_signals for m in metrics),
        hotspots=sorted(metrics, key=lambda m: (m.branches, m.loc, m.path), reverse=True)[:top],
    )


def ratio_str(before: int, after: int) -> str:
    if before == 0 and after == 0:
        return "0%"
    if before == 0:
        return f"+{after}"
    pct = ((after - before) / before) * 100.0
    if after > 0 and before > after:
        return f"{pct:+.1f}% ({before / after:.2f}x smaller)"
    return f"{pct:+.1f}%"


@dataclass(frozen=True)
class Comparison:
    before: Snapshot
    after: Snapshot

    @property
    def warnings(self) -> list[str]:
        b, a = self.before, self.after
        warns: list[str] = []
        if a.branches > b.branches:
            warns.append(f"branches grew ({b.branches} -> {a.branches}, files {b.files} -> {a.files}); cut branches instead of adding indirection")
        else:
            branch_drop = (b.branches - a.branches) / b.branches if b.branches > 0 else 0.0
            if (a.files > b.files or a.tiny_files - b.tiny_files >= 3) and branch_drop < 0.15:
                warns.append(
                    f"shell-game risk: files {b.files} -> {a.files} (tiny files {b.tiny_files} -> {a.tiny_files}) "
                    f"while branches fell only {branch_drop * 100:.1f}% ({b.branches} -> {a.branches})"
                )
        if a.slop_signals > b.slop_signals:
            warns.append(
                f"slop_signals grew ({b.slop_signals} -> {a.slop_signals}); fix types and errors instead of adding casts, suppressions, or empty catches"
            )
        return warns

    def rows(self) -> dict[str, dict[str, object]]:
        rows: dict[str, dict[str, object]] = {}
        for key in COUNTS:
            before, after = self.before.count(key), self.after.count(key)
            rows[key] = {"before": before, "after": after, "delta": after - before, "change": ratio_str(before, after)}
        return rows

    def to_dict(self) -> dict[str, object]:
        warnings = self.warnings
        return {
            "schema": SCHEMA,
            "before_head": self.before.head,
            "after_head": self.after.head,
            "paths": self.after.paths,
            "metrics": self.rows(),
            "warnings": warnings,
            "shell_game_detected": bool(warnings),
        }

    def markdown(self) -> str:
        scope = ", ".join(self.after.paths) or "."
        lines = [f"### Distill metrics (`{scope}`)", "", "| Metric | Before | After | Delta | Change |", "| --- | ---: | ---: | ---: | --- |"]
        for label, row in zip(LABELS, self.rows().values(), strict=True):
            lines.append(f"| {label} | {row['before']} | {row['after']} | {row['delta']:+d} | {row['change']} |")
        if self.warnings:
            lines.append("")
            lines.extend(f"- **Warning:** {w}" for w in self.warnings)
        return "\n".join(lines)


def format_report(data: Snapshot) -> str:
    lines = [
        f"scope: {', '.join(data.paths) or '.'} (head {data.head or 'none'})",
        f"files: {data.files} (tiny <= {TINY_FILE_LOC} LOC: {data.tiny_files})",
        f"source_loc: {data.source_loc}  branches: {data.branches}  slop_signals: {data.slop_signals}",
    ]
    if data.hotspots:
        lines += ["", "top hotspots (branches, loc, slop):"]
        lines.extend(f"  {h.branches:>4} br | {h.loc:>5} loc | {h.slop_signals:>2} slop | {h.path}" for h in data.hotspots)
    return "\n".join(lines)


def resolve_repo(path: Path) -> Path | None:
    repo = path.resolve()
    if repo.is_dir():
        return repo
    print(f"error: {path} is not a folder", file=sys.stderr)
    return None


def cmd_baseline(args: argparse.Namespace) -> int:
    if not (repo := resolve_repo(args.repo)):
        return 2
    data = measure(repo, args.paths or [], include_tests=args.include_tests, top=args.top)
    out = args.out if args.out.is_absolute() else repo / args.out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data.to_dict(), indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"wrote {out}")
    print(format_report(data))
    return 0


def cmd_report(args: argparse.Namespace) -> int:
    if not (repo := resolve_repo(args.repo)):
        return 2
    data = measure(repo, args.paths or [], include_tests=args.include_tests, top=args.top)
    print(json.dumps(data.to_dict(), indent=2, sort_keys=True) if args.json else format_report(data))
    return 0


def load_baseline(path: Path) -> Snapshot | str:
    """The baseline snapshot, or an error message."""
    if not path.is_file():
        return f"baseline {path} does not exist; run `baseline` first"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return f"cannot read baseline: {exc}"
    if not isinstance(data, dict) or data.get("schema") != SCHEMA:
        return f"baseline schema must be {SCHEMA}"
    return Snapshot.from_dict(data)


def cmd_compare(args: argparse.Namespace) -> int:
    if not (repo := resolve_repo(args.repo)):
        return 2
    before = load_baseline(args.baseline if args.baseline.is_absolute() else repo / args.baseline)
    if isinstance(before, str):
        print(f"error: {before}", file=sys.stderr)
        return 2
    paths = args.paths if args.paths is not None else before.paths
    include_tests = args.include_tests if args.include_tests is not None else before.include_tests
    diff = Comparison(before, measure(repo, paths, include_tests=include_tests, top=10))
    print(json.dumps(diff.to_dict(), indent=2, sort_keys=True) if args.json else diff.markdown())
    return 1 if args.fail_on_shell_game and diff.warnings else 0


def cmd_self_test(_args: argparse.Namespace) -> int:
    """Black-box check of baseline, report, compare, comment stripping, and shell-game detection."""
    checks = 0
    with tempfile.TemporaryDirectory(prefix="distill-test-") as tmp:
        repo = Path(tmp) / "repo"
        (repo / "src").mkdir(parents=True)
        (repo / "tests").mkdir(parents=True)

        # 1. Complex TS file with comments containing fake keywords + slop signals + excluded test file.
        (repo / "src" / "handler.ts").write_text(
            "// if for while && || inside comment must not count\n"
            "/* if (x) { catch {} } */\n"
            "// @ts-ignore\n"
            "export function handle(input: any, flagA?: boolean, flagB?: boolean) {\n"
            "  const msg = 'if for && || inside string';\n"
            "  const x = input as unknown as { ok?: boolean };\n"
            "  if (flagA && !flagB) {\n"
            "    if (x?.ok) {\n"
            "      return x.ok ? msg : 'no';\n"
            "    }\n"
            "  } else if (flagB) {\n"
            "    for (let i = 0; i < 3; i++) {\n"
            "      if (i > 1 || flagA) return 'loop';\n"
            "    }\n"
            "  }\n"
            "  try {\n"
            "    return x.ok ?? 'fallback';\n"
            "  } catch (e) {}\n"
            "}\n",
            encoding="utf-8",
        )
        (repo / "tests" / "handler.test.ts").write_text(
            "if (true) { if (false) {} }\n", encoding="utf-8"
        )

        # Baseline excludes tests by default and strips comments/strings.
        base_file = repo / ".distill" / "baseline.json"
        with contextlib.redirect_stdout(io.StringIO()):
            rc = main(["baseline", "--repo", str(repo), "--paths", "src"])
        assert rc == 0 and base_file.is_file()
        base = json.loads(base_file.read_text(encoding="utf-8"))
        assert base["files"] == 1
        assert base["source_loc"] == 16, base
        # Branches: if, &&, if, ternary ?, else if (if), for, if, ||, ??, catch = 10
        assert base["branches"] == 10, base
        # Slop: @ts-ignore, : any, as unknown as, empty catch = 4
        assert base["slop_signals"] == 4, base
        checks += 1

        # 2. Shell-game test: split the exact same branches across 4 tiny helper files.
        (repo / "src" / "handler.ts").write_text(
            "import { a } from './a';\nimport { b } from './b';\nimport { c } from './c';\n"
            "export function handle(x: unknown, flagA?: boolean, flagB?: boolean) {\n"
            "  return a(x, flagA, flagB) || b(flagA, flagB) || c(x);\n"
            "}\n",
            encoding="utf-8",
        )
        (repo / "src" / "a.ts").write_text(
            "export function a(x: any, flagA?: boolean, flagB?: boolean) {\n"
            "  if (flagA && !flagB) { if (x?.ok) return x.ok ? 'ok' : 'no'; }\n"
            "  return '';\n}\n",
            encoding="utf-8",
        )
        (repo / "src" / "b.ts").write_text(
            "export function b(flagA?: boolean, flagB?: boolean) {\n"
            "  if (flagB) { for (let i = 0; i < 3; i++) { if (i > 1 || flagA) return 'loop'; } }\n"
            "  return '';\n}\n",
            encoding="utf-8",
        )
        (repo / "src" / "c.ts").write_text(
            "export function c(x: any) {\n  try { return x.ok ?? 'fallback'; } catch (e) {}\n}\n",
            encoding="utf-8",
        )
        with contextlib.redirect_stdout(io.StringIO()):
            rc_shell = main(["compare", "--repo", str(repo), "--fail-on-shell-game", "--json"])
        assert rc_shell == 1, "expected shell-game split to fail"
        checks += 1

        # 3. Real distillation: collapse into 1 file with discriminated union, zero slop, >2x fewer branches.
        for name in ("a.ts", "b.ts", "c.ts"):
            (repo / "src" / name).unlink()
        (repo / "src" / "handler.ts").write_text(
            "type Mode = { _tag: 'A'; ok: boolean } | { _tag: 'B' } | { _tag: 'Fallback'; ok?: boolean };\n"
            "export function handle(mode: Mode): string {\n"
            "  switch (mode._tag) {\n"
            "    case 'A': return mode.ok ? 'ok' : 'no';\n"
            "    case 'B': return 'loop';\n"
            "    case 'Fallback': return mode.ok ? 'ok' : 'fallback';\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )
        with contextlib.redirect_stdout(io.StringIO()):
            rc_clean = main(["compare", "--repo", str(repo), "--fail-on-shell-game", "--markdown"])
        assert rc_clean == 0, "expected distilled code to pass"
        after = measure(repo, ["src"])
        assert after.files == 1
        assert after.source_loc < base["source_loc"]
        assert after.branches < base["branches"]
        assert after.slop_signals == 0
        checks += 1

        # 3b. Adding slop signals fails --fail-on-shell-game even when branches dropped.
        (repo / "src" / "handler.ts").write_text(
            "// @ts-ignore\n// @ts-expect-error\n"
            "export function handle(mode: any): any {\n"
            "  try { return (mode as unknown as { ok: string }).ok; } catch (e) {} // eslint-disable-next-line\n"
            "  return '';\n}\n",
            encoding="utf-8",
        )
        with contextlib.redirect_stdout(io.StringIO()):
            rc_slop = main(["compare", "--repo", str(repo), "--fail-on-shell-game", "--json"])
        assert rc_slop == 1, "expected slop growth to fail --fail-on-shell-game"
        checks += 1

        # 4. Python comment & docstring stripping + branch/slop detection.
        py_file = repo / "src" / "worker.py"
        py_file.write_text(
            '"""if elif for while and or in docstring"""\n'
            "# if x and y:\n"
            "def run(x: Any) -> int:\n"
            "    if x and True:\n"
            "        return 1\n"
            "    elif x or False:\n"
            "        return 2\n"
            "    try:\n"
            "        return 3\n"
            "    except:  # noqa\n"
            "        return 0\n",
            encoding="utf-8",
        )
        py_m = analyze_file(repo, "src/worker.py")
        # Branches: if, and, elif, or, except = 5
        assert py_m.branches == 5, py_m
        # Slop: : Any, bare except:, noqa suppression = 3
        assert py_m.slop_signals == 3, py_m
        checks += 1

        # 5. Apostrophe and backtick inside JS/TS regex literals do not swallow lines.
        rx_file = repo / "src" / "regex.ts"
        rx_file.write_text(
            "const re1 = /can't/;\n"
            "const re2 = /[`]/;\n"
            "const re3 = /(```|~~~)/;\n"
            "export function f(s: string) {\n"
            "  if (re1.test(s) && re2.test(s)) return 1;\n"
            "  if (re3.test(s)) return 2;\n"
            "  return 0;\n"
            "}\n",
            encoding="utf-8",
        )
        rx_m = analyze_file(repo, "src/regex.ts")
        assert rx_m.loc == 8 and rx_m.branches == 3, rx_m
        checks += 1

    print(f"ok: distill-metrics self-test passed ({checks} checks)")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="distill-metrics.py",
        description="Measure source LOC, branches, files, and AI-slop signals.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    b = sub.add_parser("baseline", help="snapshot baseline metrics to JSON")
    b.add_argument("--repo", type=Path, default=Path("."))
    b.add_argument("--paths", nargs="*", help="relative file or folder prefixes to scope")
    b.add_argument("--include-tests", action="store_true")
    b.add_argument("--top", type=int, default=10)
    b.add_argument("--out", type=Path, default=DEFAULT_BASELINE)
    b.set_defaults(func=cmd_baseline)

    r = sub.add_parser("report", help="print current metrics and top hotspots")
    r.add_argument("--repo", type=Path, default=Path("."))
    r.add_argument("--paths", nargs="*", help="relative file or folder prefixes to scope")
    r.add_argument("--include-tests", action="store_true")
    r.add_argument("--top", type=int, default=10)
    r.add_argument("--json", action="store_true")
    r.set_defaults(func=cmd_report)

    c = sub.add_parser("compare", help="compare current tree against baseline")
    c.add_argument("--repo", type=Path, default=Path("."))
    c.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE)
    c.add_argument("--paths", nargs="*", default=None)
    c.add_argument("--include-tests", action="store_true", default=None)
    c.add_argument("--markdown", action="store_true")
    c.add_argument("--json", action="store_true")
    c.add_argument("--fail-on-shell-game", action="store_true")
    c.set_defaults(func=cmd_compare)

    t = sub.add_parser("self-test", help="run black-box self-tests")
    t.set_defaults(func=cmd_self_test)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
